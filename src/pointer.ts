/**
 * `update.json`: which version of this program runs, and which one is on its way. The launcher goes by it. Here it is only read.
 * Keys that this version doesn't know are left out, since the file may be from a newer one.
 */
import { join } from "node:path"

import { type Either, Left, None, Option, Right } from "functype"

import { idIn } from "./contract"
import { jsonIn, type Places, readOwn } from "./files"

/** An update that is under way: the version, and the order that asked for it. */
export type Coming = { readonly version: string; readonly id: string }
export type Trial = Coming & { readonly startedAt: number; readonly crashes: number }
export type Last = Coming & {
  readonly outcome: "done" | "rolled back"
  readonly why: Option<string>
  readonly at: number
}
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

type Fields = Readonly<Record<string, unknown>>
const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v)
const isWhole = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0
const NUMBER = "(?:0|[1-9]\\d{0,14})"
const PART = `(?:${NUMBER}|\\d*[a-z-][0-9a-z-]*)`
const VERSION = new RegExp(`^${NUMBER}(?:\\.${NUMBER}){2}(?:-${PART}(?:\\.${PART})*)?$`)
/** It names a folder, so it may hold nothing that leads out of one, and no capitals, which some disks take for small letters. */
const isVersion = (v: unknown): v is string => typeof v === "string" && v.length <= 64 && VERSION.test(v)

/** Right(None) for null. Left when it is neither null nor what it should be. */
const orNull = <T extends object | string>(v: unknown, read: (v: unknown) => Option<T>): Either<Error, Option<T>> =>
  v === null
    ? Right(None<T>())
    : read(v).fold<Either<Error, Option<T>>>(
        () => Left(new Error("it is not a version 1 update.json")),
        (t) => Right(Option(t)),
      )
const versionIn = (v: unknown): Option<string> => Option(isVersion(v) ? v : undefined)
const comingIn = (v: unknown): Option<Coming> =>
  idIn(v).flatMap((id) => versionIn((v as Fields).version).map((version) => ({ version, id })))
const trialIn = (v: unknown): Option<Trial> =>
  comingIn(v).flatMap((coming) => {
    const { startedAt, crashes } = v as Fields
    return Option(isWhole(startedAt) && isWhole(crashes) ? { ...coming, startedAt, crashes } : undefined)
  })
const lastIn = (v: unknown): Option<Last> =>
  comingIn(v).flatMap((coming) => {
    const { outcome, why, at } = v as Fields
    const isGood = (outcome === "done" || outcome === "rolled back") && isWhole(at)
    if (!isGood || (why !== null && typeof why !== "string")) return None<Last>()
    return Option<Last>({ ...coming, outcome, at, why: Option(why) })
  })

export const pointerIn = (v: unknown): Either<Error, Pointer> => {
  if (!isObject(v) || v.updateVersion !== 1 || !isVersion(v.current))
    return Left(new Error("it is not a version 1 update.json"))
  const { current } = v
  return orNull(v.previous, versionIn).flatMap((previous) =>
    orNull(v.pending, comingIn).flatMap((pending) =>
      orNull(v.trial, trialIn).flatMap((trial) =>
        orNull(v.last, lastIn).map((last) => ({ current, previous, pending, trial, last })),
      ),
    ),
  )
}
export const pointerPath = (places: Places): string => join(places.state, "update.json")
export const loadPointer = (places: Places): Either<Error, Pointer> =>
  readOwn(pointerPath(places), false)
    .flatMap(jsonIn)
    .flatMap(pointerIn)
    .mapLeft((e) => new Error(`update.json can't be used: ${e.message}`))
