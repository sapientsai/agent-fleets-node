/**
 * `update.json`: which version of this program runs, and which one is on its way. The launcher goes by it, and
 * the program writes no more there than that an update waits. Keys that this version doesn't know are left out when it is read, since
 * the file may be from a newer one.
 */
import { join } from "node:path"

import { type Either, Left, Option, Right } from "functype"

import { jsonIn, type Places, readOwn, replaceOwn } from "./files"
import { type Coming, type Last as StateLast, stateIn, type Trial } from "./launcher"

export type Last = Omit<StateLast, "why"> & { readonly why: Option<string> }
export type Pointer = {
  /** The version that runs while there is no trial. */
  readonly current: string
  readonly previous: Option<string>
  /** Unpacked, and waiting for the switch. */
  readonly pending: Option<Coming>
  /** It was switched to, and has not shown yet that it works. */
  readonly trial: Option<Trial>
  /** How the last update ended. */
  readonly last: Option<Last>
}

export const pointerIn = (v: unknown): Either<Error, Pointer> => {
  const state = stateIn(v)
  if ("why" in state) return Left(new Error(state.why))
  const { current, previous, pending, trial, last } = state
  return Right({
    ...{ current, previous: Option(previous) },
    pending: Option(pending).map(({ version, id }) => ({ version, id })),
    trial: Option(trial).map(({ version, id, startedAt, crashes }) => ({ version, id, startedAt, crashes })),
    last: Option(last).map(({ version, id, outcome, why, at }) => ({ version, id, outcome, why: Option(why), at })),
  })
}
export const pointerPath = (places: Places): string => join(places.state, "update.json")
export const loadPointer = (places: Places): Either<Error, Pointer> =>
  readOwn(pointerPath(places), false)
    .flatMap(jsonIn)
    .flatMap(pointerIn)
    .mapLeft((e) => new Error(`update.json can't be used: ${e.message}`))
/** Asks the launcher for the switch, which it makes when this program has ended. Nothing else in the file changes. */
export const askForSwitch = (places: Places, coming: Coming): Either<Error, void> =>
  readOwn(pointerPath(places), false)
    .flatMap(jsonIn)
    .flatMap((v) => pointerIn(v).map(() => ({ ...(v as object), pending: coming })))
    .flatMap((state) => replaceOwn(pointerPath(places), state))
    .mapLeft((e) => new Error(`update.json can't be written: ${e.message}`))
