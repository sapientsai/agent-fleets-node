/** What the looks at the agent programs share: when to end, whose a folder is, and how to go through it with no long wait. */
import type { Dirent } from "node:fs"
import { lstat, opendir } from "node:fs/promises"
import { setTimeout as wait } from "node:timers/promises"

import { None, Option, Ref, Try } from "functype"

import { isAbsent, type LookAt } from "./clone"
import { because } from "./files"

export type Looking<T> = {
  /** None when something else began meanwhile, or the node stops. Then it is done again later, from the start. */
  readonly look: Promise<Option<T>>
  /** Once nothing of it goes on. A disk that doesn't answer can hold that up for ever, and the look not. */
  readonly over: Promise<void>
}
export type Watch = {
  readonly goesOn: () => boolean
  /** Keeps the first reason why the look is not whole. What comes after its end is told nowhere. */
  readonly say: (why: string) => void
  readonly why: () => Option<string>
  readonly isLate: () => boolean
  /** Gives what `give` has at the end of the work, or when the time is up. */
  readonly until: <T>(over: Promise<void>, give: () => T) => Looking<T>
}
export const watch = (ms: number, mayGoOn: () => boolean, stop: AbortSignal): Watch => {
  const whyNot = Ref(None<string>())
  const isLate = Ref(false)
  const isPutOff = Ref(false)
  const say = (why: string): void => {
    if (!isLate.get()) whyNot.set(whyNot.get().orElse(() => Option(why)))
  }
  const until = <T>(over: Promise<void>, give: () => T): Looking<T> => {
    const take = async (): Promise<Option<T>> => {
      const done = new AbortController()
      const late = wait(ms, undefined, { signal: AbortSignal.any([stop, done.signal]) }).then(
        () => {
          say(`it took over ${ms / 1000} seconds`)
          isLate.set(true)
        },
        () => undefined,
      )
      await Promise.race([over, late])
      done.abort()
      return isPutOff.get() || stop.aborted ? None() : Option(give())
    }
    return { look: take(), over }
  }
  const goesOn = (): boolean => {
    if (stop.aborted || !mayGoOn()) isPutOff.set(true)
    return !isPutOff.get() && !isLate.get()
  }
  return { goesOn, say, until, why: () => whyNot.get(), isLate: () => isLate.get() }
}

export const ownUid = (): number => Option(process.getuid?.()).getOrElse(() => -1)
export const inTurn = <T>(all: ReadonlyArray<T>, use: (one: T) => Promise<unknown>): Promise<void> =>
  all.reduce<Promise<void>>(async (before, one) => {
    await before
    await use(one)
  }, Promise.resolve())
/** Why nothing is looked at in the folder of a program, if that is so. One that is not there is no fault. */
export const folderFault = async (dir: string, uid: number, lookAt: LookAt): Promise<Option<string>> =>
  // Not only `lookAt`, which follows a link: the folder itself must not be one.
  (await Try.fromPromise(Promise.all([lstat(dir), lookAt(dir)]))).fold(
    (e) => (isAbsent(e) ? None<string>() : Option(because(e).message)),
    ([own, s]) =>
      Option(
        own.isSymbolicLink()
          ? "it is a link"
          : !s.isDirectory()
            ? "it is not a folder"
            : s.uid !== uid
              ? "another user owns it"
              : undefined,
      ),
  )
/** One buffer at a time, so that a folder with very many files holds nothing up. */
export async function* entriesOf(dir: string, goesOn: () => boolean): AsyncGenerator<Dirent, void, void> {
  for await (const entry of await opendir(dir, { bufferSize: 128 })) {
    if (!goesOn()) return
    yield entry
  }
}
