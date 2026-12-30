/** Looks for git clones, only in the folders that `repoDirs` of `local.json` names, and stops before it is a burden to anybody. */
import { lstatSync, type Stats } from "node:fs"
import { lstat, opendir } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

import { List, None, Option, Ref, Try } from "functype"

import { type Clone, cloneIn, isAbsent, type LookAt } from "./clone"
import { because } from "./files"
import { isShownPath } from "./find"

const MOST_DEPTH = 4
export type CloneLimits = { readonly folders: number; readonly clones: number; readonly ms: number }
export const CLONE_LIMITS: CloneLimits = { folders: 20_000, clones: 1000, ms: 20_000 }

/** One look, also one that could not finish. */
export type CloneLook = {
  readonly at: number
  readonly found: ReadonlyArray<Clone>
  /** Why it could not finish, or why a named folder could not be read. Then nothing can be said of a clone that it did not find. */
  readonly why: Option<string>
  /** Folders further down that could not be read. Nothing can be said of what is in them. */
  readonly unread: ReadonlyArray<string>
}
export const isIn = (dir: string, path: string): boolean =>
  path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`)

const ownUid = (): number => Option(process.getuid?.()).getOrElse(() => -1)
const namedFault = (s: Stats, uid: number): Option<string> =>
  Option(
    s.isSymbolicLink()
      ? "it is a link, so name the real folder"
      : !s.isDirectory()
        ? "it is not a folder"
        : s.uid !== uid
          ? "another user owns it"
          : undefined,
  )
/** Why no clone is looked for in a folder that `repoDirs` names, if that is so. */
export const repoDirFault = (dir: string): Option<string> =>
  Try(() => lstatSync(dir)).fold(
    (e) => Option(because(e).message),
    (s) => namedFault(s, ownUid()),
  )

/** The names of its folders that are looked in. One buffer at a time, so that a folder with very many files holds nothing up. */
async function* foldersIn(dir: string, goesOn: () => boolean): AsyncGenerator<string, void, void> {
  for await (const entry of await opendir(dir, { bufferSize: 128 })) {
    if (!goesOn()) return
    // A link is no folder here, wherever it leads.
    if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules") yield entry.name
  }
}

type Looking = {
  /** None when something else began meanwhile, or the node stops. Then it is done again later, from the start. */
  readonly look: Promise<Option<CloneLook>>
  /** Once nothing of it goes on. A disk that doesn't answer can hold that up for ever, and the look not. */
  readonly over: Promise<void>
}
export const lookForClones = (
  at: number,
  dirs: ReadonlyArray<string>,
  mayGoOn: () => boolean,
  stop: AbortSignal,
  {
    limits = CLONE_LIMITS,
    uid = ownUid(),
    lookAt = lstat,
  }: { readonly limits?: CloneLimits; readonly uid?: number; readonly lookAt?: LookAt } = {},
): Looking => {
  const found = Ref(List<Clone>([]))
  const unread = Ref(List<string>([]))
  const folders = Ref(0)
  /** Why the whole look ends early. */
  const cut = Ref(None<string>())
  const badDir = Ref(None<string>())
  const isPutOff = Ref(false)
  const goesOn = (): boolean => {
    if (stop.aborted || !mayGoOn()) isPutOff.set(true)
    return !isPutOff.get() && cut.get().isNone()
  }
  const cutFor = (why: string): void => void cut.set(cut.get().orElse(() => Option(why)))
  const cantRead = (dir: string, depth: number, e: Error): void => {
    if (depth === 0) badDir.set(badDir.get().orElse(() => Option(`${dir}: ${because(e).message}`)))
    // One that went away meanwhile is just not there.
    else if (!isAbsent(e)) unread.set(unread.get().add(dir))
  }
  const keep = (clone: Clone): void => {
    if (found.get().size >= limits.clones) cutFor(`there are over ${limits.clones} clones`)
    else found.set(found.get().add(clone))
  }
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (!goesOn()) return
    if (folders.get() >= limits.folders) return cutFor(`there are over ${limits.folders} folders`)
    folders.set(folders.get() + 1)
    const git = await Try.fromPromise(lookAt(join(dir, ".git")))
    await git.foldAsync(
      (e) => (isAbsent(e) ? visitThoseIn(dir, depth) : Promise.resolve(cantRead(dir, depth, e))),
      async (s) => (await cloneIn(dir, s, uid, lookAt)).forEach(keep),
    )
  }
  const visitThoseIn = async (dir: string, depth: number): Promise<void> => {
    if (depth === MOST_DEPTH) return
    const names = await Try.fromPromise(Array.fromAsync(foldersIn(dir, goesOn)))
    await names.foldAsync(
      (e) => Promise.resolve(cantRead(dir, depth, e)),
      (all) =>
        all
          .map((name) => join(dir, name))
          .filter(isShownPath)
          .reduce<Promise<void>>(async (before, next) => {
            await before
            await visit(next, depth + 1)
          }, Promise.resolve()),
    )
  }
  const visitNamed = async (dir: string): Promise<void> => {
    if (!goesOn()) return
    const fault = await lookAt(dir).then(
      (s) => namedFault(s, uid),
      (e: unknown) => Option(because(e as Error).message),
    )
    await fault.foldAsync(
      () => visit(dir, 0),
      (why) => Promise.resolve(void badDir.set(badDir.get().orElse(() => Option(`${dir}: ${why}`)))),
    )
  }
  const over = dirs.reduce<Promise<void>>(async (before, dir) => {
    await before
    await visitNamed(dir)
  }, Promise.resolve())
  const take = async (): Promise<Option<CloneLook>> => {
    const done = new AbortController()
    const late = wait(limits.ms, undefined, { signal: AbortSignal.any([stop, done.signal]) }).then(
      () => cutFor(`it took over ${limits.ms / 1000} seconds`),
      () => undefined,
    )
    await Promise.race([over, late])
    done.abort()
    if (isPutOff.get() || stop.aborted) return None()
    // A clone in two of the named folders is one.
    const all = found.get().toArray()
    return Option({
      ...{ at, unread: unread.get().toArray(), why: cut.get().orElse(() => badDir.get()) },
      found: all.filter((c, i) => all.findIndex((d) => d.path === c.path) === i),
    })
  }
  return { look: take(), over }
}
