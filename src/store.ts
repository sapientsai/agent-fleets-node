/**
 * `history.db`: one sample a minute of how busy this machine was, for 14 days. It is a convenience, and never worth a sync or an
 * order, so nothing here throws, and whoever calls it goes on without it.
 */
import { randomUUID } from "node:crypto"
import { lstatSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"

import { type Either, Left, Option, Right, Try } from "functype"

import { idIn, type Sample, sampleIn } from "./contract"
import { because, createOnce, isAnothers, makeOwnDir, OTHERS_WRITE, type Places } from "./files"
import { oneFolderFault } from "./folders"

/** A sample that has no number yet. */
export type Measured = Omit<Sample, "seq">
export type Store = {
  /** Made with the database. */
  readonly epoch: string
  /** When its newest sample was taken. */
  readonly newestAt: Option<number>
  readonly kept: () => number
  /** Adds all of these, and drops what is past the limit, or does neither. */
  readonly add: (samples: ReadonlyArray<Measured>) => Either<Error, void>
  /** The oldest of those after this one, and no more than so many. */
  readonly after: (seq: number, most: number) => Either<Error, ReadonlyArray<Sample>>
  readonly close: () => void
}
/** Why there is no store, and whether the file is one to throw away. */
type Fault = { readonly why: string; readonly isBad: boolean }

export const MOST_KEPT = 14 * 24 * 60
const MOST_BYTES = 64 * 1024 * 1024
const DB_VERSION = 1
/** SQLite waits here for another process, and this program with it. */
const WAIT_MS = 1000
/** SQLite's own numbers for a table that isn't there, a file that is broken and one that is no database. */
const BAD_CODES = [1, 11, 26]
const NEW = `
  BEGIN IMMEDIATE;
  CREATE TABLE sample (seq INTEGER PRIMARY KEY, sample TEXT NOT NULL) STRICT;
  CREATE TABLE about (epoch TEXT NOT NULL) STRICT;
  PRAGMA user_version = ${DB_VERSION};
`

export const storePath = (places: Places): string => join(places.data, "history.db")
const filesOf = (path: string): ReadonlyArray<string> => [path, `${path}-wal`, `${path}-shm`]
const fault = (why: string, isBad = false): Fault => ({ why, isBad })
/** What SQLite says can have the path in it, or a part of the file, so only its number is told. */
const faultFrom = (e: Error): Fault => {
  const code = "errcode" in e && typeof e.errcode === "number" ? e.errcode & 255 : 0
  return code === 0 ? fault(because(e).message) : fault(`SQLite error ${code}`, BAD_CODES.includes(code))
}
const whyOf = (e: Error): Error => new Error(faultFrom(e).why)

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
const numberIn = (db: DatabaseSync, sql: string): number => Number(Object.values(db.prepare(sql).get() ?? {})[0])

/** The tables, made or found. Throws what SQLite throws. */
const epochIn = (db: DatabaseSync, path: string): Either<Fault, string> => {
  const version = numberIn(db, "PRAGMA user_version")
  // First of all, since nothing that a newer version wrote may be thrown away.
  if (version > DB_VERSION) return Left(fault("a newer version wrote it"))
  if (bytesOf(path) > MOST_BYTES) return Left(fault("it is over 64 MB", true))
  if (Object.values(db.prepare("PRAGMA quick_check(1)").get() ?? {})[0] !== "ok")
    return Left(fault("it is broken", true))
  if (version === 0 && numberIn(db, "SELECT count(*) FROM sqlite_schema") === 0) {
    db.exec(NEW)
    db.prepare("INSERT INTO about (epoch) VALUES (?)").run(randomUUID())
    db.exec("COMMIT")
  }
  numberIn(db, "SELECT max(seq) FROM sample")
  return idIn({ id: db.prepare("SELECT epoch FROM about").get()?.epoch }).toEither(fault("it is broken", true))
}
const atIn = (text: unknown): Option<number> =>
  Try(() => Number((JSON.parse(String(text)) as { readonly at?: unknown }).at))
    .toOption()
    .filter(Number.isSafeInteger)

/** One that is no good goes as an empty one from long ago, so that the hub passes over it and is not held up by it. */
const rowIn = ({ seq, sample }: Readonly<Record<string, unknown>>): Sample => {
  const empty: Sample = { seq: Number(seq), at: 0, cpu: null, ram: null, disk: null, gpu: null, vram: null }
  return Try(() => JSON.parse(String(sample)) as object)
    .toOption()
    .flatMap((v) => sampleIn({ ...v, seq }).toOption())
    .getOrElse(() => empty)
}

const storeOf = (db: DatabaseSync, epoch: string): Store => ({
  epoch,
  newestAt: Option(db.prepare("SELECT sample FROM sample ORDER BY seq DESC LIMIT 1").get()?.sample).flatMap(atIn),
  kept: () => Try(() => numberIn(db, "SELECT count(*) FROM sample")).getOrElse(() => 0),
  add: (samples) =>
    Try(() => {
      db.exec("BEGIN IMMEDIATE")
      const add = db.prepare("INSERT INTO sample (sample) VALUES (?)")
      samples.forEach((s) => add.run(JSON.stringify(s)))
      db.exec(`DELETE FROM sample WHERE seq <= (SELECT max(seq) FROM sample) - ${MOST_KEPT}`)
      db.exec("COMMIT")
    }).toEither(whyOf),
  after: (seq, most) =>
    Try(() =>
      db.prepare("SELECT seq, sample FROM sample WHERE seq > ? ORDER BY seq LIMIT ?").all(seq, most).map(rowIn),
    ).toEither(whyOf),
  close: () => void Try(() => db.close()),
})
const openOnce = (path: string): Either<Fault, Store> => {
  const sqlite = Option(process.getBuiltinModule("node:sqlite"))
  return sqlite
    .toEither(fault("this Node has no SQLite"))
    .flatMap((s) =>
      createOnce(path, "", false)
        .mapLeft((e) => fault(e.message))
        .map(() => s),
    )
    .flatMap((s) =>
      fileFault(path).fold<Either<Fault, Store>>(
        () =>
          Try(() => new s.DatabaseSync(path, { timeout: WAIT_MS }))
            .toEither(faultFrom)
            .flatMap((db) => {
              const made = Try(() => {
                // Before the first write, or a database that a newer version wrote would be changed by it.
                const epoch = epochIn(db, path)
                if (epoch.isRight()) db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL")
                return epoch.map((e) => storeOf(db, e))
              })
                .toEither(faultFrom)
                .flatMap((read) => read)
              if (made.isLeft()) void Try(() => db.close())
              return made
            }),
        (why) => Left(why),
      ),
    )
}
/** Opens it, or makes it. One that is broken is thrown away and made again, once: what is in it can be lost. */
export const openStore = (places: Places, say: (text: string) => void): Either<Error, Store> => {
  const path = storePath(places)
  return Try(() => makeOwnDir(places.data))
    .toEither(because)
    .flatMap(() =>
      oneFolderFault(places.data).fold<Either<Error, void>>(
        () => Right(undefined),
        (why) => Left(new Error(why)),
      ),
    )
    .flatMap(() =>
      openOnce(path)
        .fold<Either<Fault, Store>>(
          (bad) => {
            if (!bad.isBad) return Left(bad)
            say(`history.db is thrown away and made again: ${bad.why}`)
            filesOf(path).forEach((f) => void Try(() => rmSync(f, { force: true })))
            return openOnce(path)
          },
          (store) => Right(store),
        )
        .mapLeft(({ why }) => new Error(`history.db can't be used: ${why}`)),
    )
}
