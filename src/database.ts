/**
 * Opens a SQLite file of this node. Each is a convenience, and never worth a sync or an order, so nothing here throws but what says
 * so. One that is broken is thrown away and made again, because what is in it can be lost.
 */
import { existsSync, lstatSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"

import { type Either, Left, Option, Right, Try } from "functype"

import { because, createOnce, isAnothers, makeOwnDir, OTHERS_WRITE, passes, type Places } from "./files"
import { oneFolderFault } from "./folders"

export type DbFile<T> = {
  readonly name: "history.db" | "inventory.db" | "sessions.db"
  /** SQLite's `user_version`, which `make` sets. */
  readonly version: number
  /** Makes the tables, in one transaction. */
  readonly make: (db: DatabaseSync) => void
  /** None when a part of it is missing. Both may throw what SQLite throws. */
  readonly use: (db: DatabaseSync) => Option<T>
}
/** Why it can't be used, and whether the file is one to throw away. */
type Fault = { readonly why: string; readonly isBad: boolean }

const MOST_BYTES = 64 * 1024 * 1024
/** SQLite waits here for another process, and this program with it. */
const WAIT_MS = 1000
/** SQLite's own numbers for a table that isn't there, a file that is broken and one that is no database. */
const BAD_CODES = [1, 11, 26]
const NO_SQLITE = "this Node has no SQLite"
const NEWER = "a newer version wrote it"

export const dbPath = (places: Places, name: DbFile<unknown>["name"]): string => join(places.data, name)
const filesOf = (path: string): ReadonlyArray<string> => [path, `${path}-wal`, `${path}-shm`]
const fault = (why: string, isBad = false): Fault => ({ why, isBad })
/** What SQLite says can have the path in it, or a part of the file, so only its number is told. */
const faultFrom = (e: Error): Fault => {
  const code = "errcode" in e && typeof e.errcode === "number" ? e.errcode & 255 : 0
  return code === 0 ? fault(because(e).message) : fault(`SQLite error ${code}`, BAD_CODES.includes(code))
}
export const whyOf = (e: Error): Error => new Error(faultFrom(e).why)

/** Whose file it is, before anything reads it. One that somebody else can change is left as it is. */
const fileFault = (path: string): Option<Fault> =>
  Try(() => lstatSync(path)).fold(
    (e) => Option(faultFrom(e)),
    (s) =>
      Option(
        !s.isFile()
          ? fault("it is not a file")
          : isAnothers(s)
            ? fault("another user owns it")
            : (s.mode & OTHERS_WRITE) !== 0
              ? fault("others can write to it")
              : undefined,
      ),
  )
const bytesOf = (path: string): number =>
  filesOf(path).reduce((sum, f) => sum + Try(() => statSync(f).size).getOrElse(() => 0), 0)
export const numberIn = (db: DatabaseSync, sql: string): number => Number(Object.values(db.prepare(sql).get() ?? {})[0])

/** All of it or nothing. After a fault the database can still be used. Throws what SQLite throws. */
export const inOne = (db: DatabaseSync, work: () => void): void => {
  db.exec("BEGIN IMMEDIATE")
  try {
    work()
    db.exec("COMMIT")
  } catch (e) {
    // SQLite may have done it already.
    void Try(() => db.exec("ROLLBACK"))
    throw e
  }
}
/** The tables, made or found. Throws what SQLite throws. */
const usedIn = <T>(db: DatabaseSync, path: string, { version: ours, make, use }: DbFile<T>): Either<Fault, T> => {
  const version = numberIn(db, "PRAGMA user_version")
  // First of all, since nothing that a newer version wrote may be thrown away.
  if (version > ours) return Left(fault(NEWER))
  if (bytesOf(path) > MOST_BYTES) return Left(fault("it is over 64 MB", true))
  if (Object.values(db.prepare("PRAGMA quick_check(1)").get() ?? {})[0] !== "ok")
    return Left(fault("it is broken", true))
  if (version === 0 && numberIn(db, "SELECT count(*) FROM sqlite_schema") === 0) inOne(db, () => make(db))
  return use(db).toEither(fault("it is broken", true))
}
const openOnce = <T>(path: string, file: DbFile<T>): Either<Fault, T> =>
  Option(process.getBuiltinModule("node:sqlite"))
    .toEither(fault(NO_SQLITE))
    .flatMap((s) =>
      createOnce(path, "", false)
        .mapLeft((e) => fault(e.message))
        .map(() => s),
    )
    .flatMap((s) =>
      fileFault(path).fold<Either<Fault, T>>(
        () =>
          Try(() => new s.DatabaseSync(path, { timeout: WAIT_MS }))
            .toEither(faultFrom)
            .flatMap((db) => {
              const made = Try(() => {
                // Before the first write, or a database that a newer version wrote would be changed by it.
                const used = usedIn(db, path, file)
                if (used.isRight()) db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL")
                return used
              })
                .toEither(faultFrom)
                .flatMap((read) => read)
              if (made.isLeft()) void Try(() => db.close())
              return made
            }),
        (why) => Left(why),
      ),
    )
export const openDb = <T>(places: Places, file: DbFile<T>, say: (text: string) => void): Either<Error, T> => {
  const path = dbPath(places, file.name)
  return Try(() => makeOwnDir(places.data))
    .toEither(because)
    .flatMap(() => passes(oneFolderFault(places.data)))
    .flatMap(() =>
      openOnce(path, file)
        .fold<Either<Fault, T>>(
          (bad) => {
            if (!bad.isBad) return Left(bad)
            say(`${file.name} is thrown away and made again: ${bad.why}`)
            filesOf(path).forEach((f) => void Try(() => rmSync(f, { force: true })))
            return openOnce(path, file)
          },
          (used) => Right(used),
        )
        .mapLeft(({ why }) => new Error(`${file.name} can't be used: ${why}`)),
    )
}

/** Takes the file away, and what SQLite puts beside it. Nothing happens when it is not there. */
export const dropDb = (places: Places, name: DbFile<unknown>["name"]): Either<Error, void> =>
  passes(oneFolderFault(places.data)).flatMap(() =>
    Try(() => filesOf(dbPath(places, name)).forEach((f) => rmSync(f, { force: true }))).toEither(because),
  )

/** Opens it to read only, and closes it again. `read` may throw what SQLite throws. */
export const readUrl = <T>(url: URL, read: (db: DatabaseSync) => T): Either<Error, T> =>
  Option(process.getBuiltinModule("node:sqlite"))
    .toEither(new Error(NO_SQLITE))
    .flatMap((s) => Try(() => new s.DatabaseSync(url, { readOnly: true, timeout: WAIT_MS })).toEither(whyOf))
    .flatMap((db) => {
      const found = Try(() => read(db)).toEither(whyOf)
      void Try(() => db.close())
      return found
    })
/** Without its log nobody has it open, and then only `immutable` keeps SQLite from making two files beside it. */
const urlOf = (path: string): URL => {
  const url = pathToFileURL(path)
  if (!existsSync(`${path}-wal`)) url.searchParams.set("immutable", "1")
  return url
}
/** Writes nothing, and can be done while the node runs. `read` may throw what SQLite throws. */
export const readDb = <T>(
  places: Places,
  { name, version: ours }: Pick<DbFile<unknown>, "name" | "version">,
  read: (db: DatabaseSync) => T,
): Either<Error, T> => {
  const path = dbPath(places, name)
  const readIn = (db: DatabaseSync): Either<Error, T> => {
    const version = numberIn(db, "PRAGMA user_version")
    if (version > ours) return Left(new Error(NEWER))
    return version < ours ? Left(new Error("there is nothing in it yet")) : Right(read(db))
  }
  return passes(oneFolderFault(places.data)).flatMap(() =>
    passes(fileFault(path).map(({ why }) => why))
      .flatMap(() => readUrl(urlOf(path), readIn))
      .flatMap((r) => r)
      .mapLeft((e) => new Error(`${name} can't be read: ${e.message}`)),
  )
}
