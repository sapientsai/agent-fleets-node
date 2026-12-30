/**
 * Reads what a git clone says of itself. It runs no `git`: the clone's own config can name programs that `git` would run, and nobody
 * is there to see it. Only the few files below are read, and none of the work itself.
 */
import { constants, type Stats } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"
import { join, resolve } from "node:path"

import { codeOf } from "fleet-collector"
import { type Either, Left, List, None, Option, Ref, Right, Try, type Wire } from "functype"

import { because } from "./files"

export type Clone = Wire<{
  /** The full path of its folder. */
  readonly path: string
  /** Null when no branch is checked out, or when that can't be read. Each null below can mean that too. */
  readonly branch: string | null
  /** With no name and no password in it. */
  readonly remote: string | null
  readonly head: string | null
  /** Whether the commit of the branch is that of its remote, as the last fetch left it. */
  readonly upstream: "same" | "differs" | "none" | null
  readonly movedAt: number | null
  readonly stash: boolean | null
  readonly worktree: boolean
}>
/** As `lstat` of `node:fs/promises`. A test gives its own. */
export type LookAt = (path: string) => Promise<Stats>
/** What a file says, None when it is not there, or why it can't be read. */
export type Read<T = string> = Either<Error, Option<T>>

const MOST_BYTES = 1024 * 1024
const LOG_END = 16 * 1024
const MOST_ADDRESS = 2048
/** Without O_NONBLOCK, opening a pipe would wait for ever. */
const FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const NO_GOOD = new Error("it is no good")

export const isAbsent = (e: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(codeOf(e as Error))
export const readWith = async <T>(
  path: string,
  use: (file: FileHandle, size: number) => Promise<Read<T>>,
  flags = FLAGS,
): Promise<Read<T>> => {
  const readOpen = async (file: FileHandle): Promise<Read<T>> => {
    try {
      const s = await file.stat()
      // A ref of which only the empty folder is left is in `packed-refs`.
      if (s.isDirectory()) return Right(None())
      return s.isFile() ? await use(file, s.size) : Left(new Error("it is not a file"))
    } finally {
      await file.close()
    }
  }
  return (await Try.fromPromise(open(path, flags).then(readOpen))).fold<Read<T>>(
    (e) => (isAbsent(e) ? Right(None()) : Left(because(e))),
    (read) => read,
  )
}
const bytesOf = async (file: FileHandle, from: number, length: number): Promise<Read> => {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, from)
  return Right(Option(buffer.toString("utf8", 0, bytesRead)))
}
const textOf = (path: string): Promise<Read> =>
  readWith(path, (file, size) =>
    size > MOST_BYTES ? Promise.resolve(Left(new Error("it is over 1 MB"))) : bytesOf(file, 0, size),
  )
const endOf = (path: string): Promise<Read> =>
  readWith(path, (file, size) => bytesOf(file, Math.max(0, size - LOG_END), Math.min(size, LOG_END)))

/** By git's own rules for a name, so that none of them leads out of the clone. */
const isRef = (name: string): boolean =>
  /^refs\/[^\s~^:?*[\\\p{Cc}]+$/u.test(name) && name.length <= 1024 && !/\.\.|\/\.|\/\/|\/$|\.lock(?:\/|$)/.test(name)

type Setting = { readonly section: string; readonly key: string; readonly value: string }
const HEADER = /^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/
const SETTING = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*=(.*)$/
const PIECE = /"((?:[^"\\]|\\.)*)"|\\(.)|([#;])|[^"\\#;]+/g
const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", b: "\b" }
const plainOf = (text: string): string => text.replace(/\\(.)/g, (_, c: string) => ESCAPES[c] ?? c)
const valueOf = (text: string): string => {
  const pieces = Array.from(text.matchAll(PIECE))
  const comment = pieces.findIndex((p) => Option(p[3]).isSome())
  return pieces
    .slice(0, comment === -1 ? undefined : comment)
    .map((p) => plainOf(Option(p[1]).getOrElse(() => p[0])))
    .join("")
    .trim()
}
/** The name of a section is not case-sensitive, and what is in quotes after it is. */
const sectionOf = (name: string, quoted: Option<string>): string =>
  quoted.fold(
    () => name.toLowerCase(),
    (q) => `${name.toLowerCase()}.${plainOf(q)}`,
  )
/** Other files that it names with `include` are not read. */
export const settingsIn = (text: string): ReadonlyArray<Setting> => {
  const section = Ref("")
  return text
    .replace(/(^|[^\\])((?:\\\\)*)\\\r?\n/g, "$1$2")
    .split(/\r?\n/)
    .flatMap((line) => {
      const header = HEADER.exec(line)
      if (header !== null) section.set(sectionOf(String(header[1]), Option(header[2])))
      const found = SETTING.exec(header === null ? line : line.slice(header[0].length))
      return found === null
        ? []
        : [{ section: section.get(), key: String(found[1]).toLowerCase(), value: valueOf(String(found[2])) }]
    })
}
const valuesOf = (settings: ReadonlyArray<Setting>, section: string, key: string): List<string> =>
  List(settings.filter((s) => s.section === section && s.key === key).map((s) => s.value))

/**
 * Where a clone comes from, with nothing in it that lets somebody in: no name, no password, and nothing after a question mark. None
 * when it can't be told what is one.
 */
export const plainAddress = (address: string): Option<string> => {
  if (address === "" || address.length > MOST_ADDRESS) return None()
  // A folder on this machine has no name or password.
  if (/^\.{0,2}\//.test(address)) return Option(address)
  // It is for a helper program, and only that knows how to read it.
  if (/^[A-Za-z0-9+.-]+::/.test(address)) return None()
  const [scheme = ""] = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(address) ?? []
  const rest = address.slice(scheme.length)
  const end = rest.search(/[/?#]/)
  const host = end === -1 ? rest : rest.slice(0, end)
  const plain = `${host.slice(host.lastIndexOf("@") + 1)}${rest.slice(host.length)}`
  // One that is left is of a password with a sign in it that ends the host, and then nobody can tell where that begins.
  if (plain.includes("@")) return None()
  const [kept = ""] = plain.split(/[?#]/)
  return Option(kept === "" ? undefined : `${scheme}${kept}`)
}
const remoteIn = (settings: ReadonlyArray<Setting>): Option<string> =>
  valuesOf(settings, "remote.origin", "url")
    .headOption()
    .orElse(() => Option(settings.find((s) => s.section.startsWith("remote.") && s.key === "url")?.value))
    .flatMap(plainAddress)

/** Where a fetch puts that ref of the remote. */
const placeOf = (rule: string, ref: string): Option<string> => {
  const [from = "", to = ""] = rule.replace(/^\+/, "").split(":")
  const star = from.indexOf("*")
  if (star === -1) return Option(from === ref ? to : undefined)
  const [before, after] = [from.slice(0, star), from.slice(star + 1)]
  const isOf = ref.length >= before.length + after.length && ref.startsWith(before) && ref.endsWith(after)
  // By a function, or a `$` in the name would be read as more than that.
  return Option(isOf ? to.replace("*", () => ref.slice(before.length, ref.length - after.length)) : undefined)
}
/** The ref that stands here for the branch at the remote. For one that follows a branch of the same clone the remote is a dot, and no remote has that name. */
const followedBy = (settings: ReadonlyArray<Setting>, branch: string): Option<string> =>
  valuesOf(settings, `branch.${branch}`, "remote")
    .lastOption()
    .flatMap((remote) =>
      valuesOf(settings, `branch.${branch}`, "merge")
        .headOption()
        .flatMap((merge) =>
          valuesOf(settings, `remote.${remote}`, "fetch")
            .flatMap((rule) => placeOf(rule, merge).toList())
            .headOption(),
        ),
    )
    .filter(isRef)

type Refs = (name: string) => Promise<Read>
/** A ref in a file of its own comes before the same one in `packed-refs`. */
const refsIn =
  (common: string, packed: Read): Refs =>
  async (name) =>
    (await textOf(join(common, name))).flatMap((read) =>
      read
        .map((text) => text.trim())
        .fold<Read>(
          () =>
            packed.map((all) =>
              all.flatMap((text) => {
                const line = Option(text.split("\n").find((l) => l.endsWith(` ${name}`)))
                return line.map((l) => l.slice(0, l.indexOf(" "))).filter((commit) => COMMIT.test(commit))
              }),
            ),
          (commit) => (COMMIT.test(commit) ? Right(Option(commit)) : Left(NO_GOOD)),
        ),
    )

type Head = { readonly ref: Option<string>; readonly commit: Option<string> }
const headIn = (text: string): Either<Error, Head> => {
  const said = text.trim()
  if (COMMIT.test(said)) return Right({ ref: None(), commit: Option(said) })
  const ref = said.replace(/^ref:\s*/, "")
  return ref !== said && isRef(ref) ? Right({ ref: Option(ref), commit: None() }) : Left(NO_GOOD)
}
/** One that is not there says nothing, and that is no fault. */
type Config = Either<Error, ReadonlyArray<Setting>>
const BRANCHES = "refs/heads/"
const upstreamOf = async (
  branch: string,
  commit: Option<string>,
  config: Config,
  refs: Refs,
): Promise<Clone["upstream"]> => {
  const followed = config.map((settings) => followedBy(settings, branch))
  return followed.foldAsync<Clone["upstream"]>(
    () => Promise.resolve(null),
    (ref) =>
      ref.foldAsync<Clone["upstream"]>(
        () => Promise.resolve("none" as const),
        async (name) =>
          (await refs(name)).fold<Clone["upstream"]>(
            () => null,
            (there) =>
              there.fold<Clone["upstream"]>(
                () => "none",
                (at) => (commit.contains(at) ? "same" : "differs"),
              ),
          ),
      ),
  )
}
/** The last line of the log of `HEAD` has the time of the last change before its tab. Its name and address are not kept. */
const movedIn = (text: string): Option<number> => {
  const [line = ""] = text.trimEnd().split("\n").slice(-1)
  const [before = ""] = line.split("\t")
  return Option(/^[0-9a-f]{40,64} [0-9a-f]{40,64} .*> (\d{1,12}) [+-]\d{4}$/.exec(before)?.[1]).map(
    (s) => Number(s) * 1000,
  )
}

const NOTHING = { branch: null, remote: null, head: null, upstream: null, movedAt: null, stash: null }
/** `own` has what belongs to this folder, and `common` what a worktree shares with its clone. */
const aboutIn = async (own: string, common: string): Promise<typeof NOTHING | Omit<Clone, "path" | "worktree">> => {
  const [head, config, packed, log] = [
    await textOf(join(own, "HEAD")),
    (await textOf(join(common, "config"))).map((read) => read.map(settingsIn).getOrElse(() => [])),
    await textOf(join(common, "packed-refs")),
    await endOf(join(own, "logs", "HEAD")),
  ]
  const refs = refsIn(common, packed)
  const now = head.toOption().flatMap((read) => read.flatMap((text) => headIn(text).toOption()))
  const ref = now.flatMap((h) => h.ref)
  const looked = await ref.foldAsync<Read>(() => Promise.resolve(Right(now.flatMap((h) => h.commit))), refs)
  const branch = ref.filter((r) => r.startsWith(BRANCHES)).map((r) => r.slice(BRANCHES.length))
  return {
    branch: branch.orNull(),
    remote: config.toOption().flatMap(remoteIn).orNull(),
    head: looked
      .toOption()
      .flatMap((commit) => commit)
      .orNull(),
    upstream: await looked.toOption().foldAsync<Clone["upstream"]>(
      () => Promise.resolve(null),
      (commit) =>
        branch.foldAsync<Clone["upstream"]>(
          () => Promise.resolve(now.map(() => "none" as const).orNull()),
          (name) => upstreamOf(name, commit, config, refs),
        ),
    ),
    movedAt: log
      .toOption()
      .flatMap((read) => read.flatMap(movedIn))
      .orNull(),
    // With no `HEAD` that can be read, it may be kept in a form that isn't known here, and then its refs are not where they are looked for.
    stash: (await refs("refs/stash"))
      .toOption()
      .filter(() => now.isSome())
      .map((there) => there.isSome())
      .orNull(),
  }
}
const isOwnFolder = async (dir: string, uid: number, lookAt: LookAt): Promise<boolean> =>
  lookAt(dir).then(
    (s) => s.isDirectory() && s.uid === uid,
    () => false,
  )
/** Where git puts what belongs to a worktree. Any other folder that a `.git` file names has all of it in it. */
const COMMON = /^(.+)\/worktrees\/[^/]+$/
/** The clone in this folder, whose `.git` was looked at. None when another user owns it. */
export const cloneIn = async (path: string, git: Stats, uid: number, lookAt: LookAt): Promise<Option<Clone>> => {
  if (git.uid !== uid || !(await isOwnFolder(path, uid, lookAt))) return None()
  const dotGit = join(path, ".git")
  if (git.isDirectory()) return Option({ path, ...(await aboutIn(dotGit, dotGit)), worktree: false })
  const worktree = git.isFile()
  const named = worktree ? await textOf(dotGit) : Right<Error, Option<string>>(None())
  const own = named
    .toOption()
    .flatMap((read) => read.flatMap((text) => Option(/^gitdir: ([^\0\n\r]+)\s*$/.exec(text)?.[1])))
    .map((dir) => resolve(path, dir))
  const about = await own.foldAsync<typeof NOTHING | Omit<Clone, "path" | "worktree">>(
    () => Promise.resolve(NOTHING),
    async (dir) => {
      const common = COMMON.exec(dir)?.[1] ?? dir
      const isOurs = (await isOwnFolder(dir, uid, lookAt)) && (await isOwnFolder(common, uid, lookAt))
      return isOurs ? aboutIn(dir, common) : NOTHING
    },
  )
  return Option({ path, ...about, worktree })
}
