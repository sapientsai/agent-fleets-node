/** Where the node keeps what it knows, and how it reads and writes that so nobody else on the machine can change it. */
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"

import { codeOf } from "fleet-collector"
import { type Either, Left, None, Option, Right, Try } from "functype"

export type Places = {
  /** `node.json`, `policy.json` and `local.json`. */
  readonly config: string
  /** `audit.jsonl`, `claims/`, `outbox.json`, `status.json` and `update.json`. */
  readonly state: string
  /** `history.db`, `inventory.db` and `sessions.db`. */
  readonly data: string
  /** The launcher, and `versions/` with a folder for each version of this program. */
  readonly code: string
}
export const placesIn = (home: string): Places => ({
  config: join(home, ".config", "fleet-node"),
  state: join(home, ".local", "state", "fleet-node"),
  data: join(home, ".local", "share", "fleet-node"),
  code: join(home, ".local", "lib", "fleet-node"),
})

const MOST_BYTES = 256 * 1024
export const OTHERS_WRITE = 0o022
const OTHERS_AT_ALL = 0o077

export const isAnothers = (s: Stats): boolean => Option(process.getuid?.()).exists((uid) => s.uid !== uid)
/** Why a file or folder can't be trusted, if it can't. */
const faultOf = (s: Stats, what: string, isSecret: boolean): Option<string> =>
  Option(
    isAnothers(s)
      ? `another user owns ${what}`
      : (s.mode & OTHERS_WRITE) !== 0
        ? `others can write to ${what}`
        : isSecret && (s.mode & OTHERS_AT_ALL) !== 0
          ? `others can read ${what}`
          : undefined,
  )
const NOT_THERE = "it is not there"
/** The system's own message has the path in it, so only its code is told. */
export const because = (e: Error): Error => new Error(codeOf(e) === "ENOENT" ? NOT_THERE : codeOf(e))

/** Left with what is wrong, if anything is. */
export const passes = (fault: Option<string>): Either<Error, void> =>
  fault.fold<Either<Error, void>>(
    () => Right(undefined),
    (why) => Left(new Error(why)),
  )
/** The file is closed again, whatever comes of its use. */
export const withFile = <T>(path: string, flags: string | number, use: (fd: number) => T, mode?: number): T => {
  const fd = openSync(path, flags, mode)
  try {
    return use(fd)
  } finally {
    closeSync(fd)
  }
}

const readOpen = (fd: number, dir: string, isSecret: boolean): Either<Error, string> => {
  const s = fstatSync(fd)
  if (!s.isFile()) return Left(new Error("it is not a file"))
  if (s.size > MOST_BYTES) return Left(new Error(`it is over ${MOST_BYTES / 1024} KB`))
  return passes(faultOf(s, "it", isSecret).orElse(() => faultOf(statSync(dir), "its folder", false))).map(() =>
    readFileSync(fd, "utf8"),
  )
}
/** A file that only this user can change, or None when it is not there. With `isSecret`, one that only this user can read, too. */
export const readOwnIfThere = (path: string, isSecret: boolean): Either<Error, Option<string>> =>
  // Without O_NONBLOCK, opening a pipe that somebody put there would wait for ever.
  Try(() =>
    withFile(path, constants.O_RDONLY | constants.O_NONBLOCK, (fd) => readOpen(fd, dirname(path), isSecret)),
  ).fold<Either<Error, Option<string>>>(
    (e) => (codeOf(e) === "ENOENT" ? Right(None()) : Left(because(e))),
    (read) => read.map((text) => Option(text)),
  )
export const readOwn = (path: string, isSecret: boolean): Either<Error, string> =>
  readOwnIfThere(path, isSecret).flatMap((read) => read.toEither(new Error(NOT_THERE)))

/** The parser's own message repeats the text, so it is not told. */
export const jsonIn = (text: string): Either<Error, unknown> =>
  Try(() => JSON.parse(text) as unknown).toEither(() => new Error("it is not JSON"))
/** What a file of this program holds, or why it can't be used. */
export const loadOwn = <T>(
  path: string,
  isSecret: boolean,
  parse: (v: unknown) => Either<Error, T>,
): Either<Error, T> =>
  readOwn(path, isSecret)
    .flatMap(jsonIn)
    .flatMap(parse)
    .mapLeft((e) => new Error(`${basename(path)} can't be used: ${e.message}`))

export const makeOwnDir = (dir: string): void => void mkdirSync(dir, { recursive: true, mode: 0o700 })
export const versionsDir = (places: Places): string => join(places.code, "versions")
/** A file that was just made or renamed is only sure to be there after a crash once its folder is on the disk too. */
export const settleDir = (dir: string): void => withFile(dir, "r", fsyncSync)
const textOf = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
/**
 * Swapped in whole, and on the disk before that, so neither a reader nor a crash meets half of it. `isKept` is false for what nobody
 * needs after a crash: a sync every 10 seconds wears out a flash card.
 */
export const replaceText = (path: string, text: string, isKept = true): Either<Error, void> =>
  Try(() => {
    makeOwnDir(dirname(path))
    const draft = `${path}.${process.pid}.tmp`
    // One left by a crash could have other rights, and writing over it would keep them.
    rmSync(draft, { force: true })
    try {
      writeFileSync(draft, text, { mode: 0o600, flag: "wx", flush: isKept })
      renameSync(draft, path)
      if (isKept) settleDir(dirname(path))
    } catch (e) {
      rmSync(draft, { force: true })
      throw e
    }
  }).toEither(because)
export const replaceOwn = (path: string, value: unknown, isKept = true): Either<Error, void> =>
  replaceText(path, textOf(value), isKept)
/** False when something of that name is there, which is then left as it is. */
export const createOnce = (path: string, text: string, isFlushed: boolean): Either<Error, boolean> =>
  // By itself, because a folder that can't be made for a file of its name also fails with EEXIST.
  Try(() => makeOwnDir(dirname(path)))
    .toEither(because)
    .flatMap(() =>
      Try(() => writeFileSync(path, text, { mode: 0o600, flag: "wx", flush: isFlushed })).fold<Either<Error, boolean>>(
        (e) => (codeOf(e) === "EEXIST" ? Right(false) : Left(because(e))),
        () => Right(true),
      ),
    )
export const createOwn = (path: string, value: unknown): Either<Error, boolean> => createOnce(path, textOf(value), true)
