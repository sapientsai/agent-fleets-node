/**
 * `history.db`: one sample a minute of how busy this machine was, for 14 days. It is a convenience, and never worth a sync or an
 * order, so nothing here throws, and whoever calls it goes on without it.
 */
import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

import { type Either, Option, Try } from "functype"

import { idIn, type Sample, sampleIn } from "./contract"
import { type DbFile, dbPath, numberIn, openDb, whyOf } from "./database"
import type { Places } from "./files"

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
export const MOST_KEPT = 14 * 24 * 60
const DB_VERSION = 1
const NEW = `
  CREATE TABLE sample (seq INTEGER PRIMARY KEY, sample TEXT NOT NULL) STRICT;
  CREATE TABLE about (epoch TEXT NOT NULL) STRICT;
  PRAGMA user_version = ${DB_VERSION};
`

export const storePath = (places: Places): string => dbPath(places, "history.db")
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
const FILE: DbFile<Store> = {
  name: "history.db",
  version: DB_VERSION,
  make: (db) => {
    db.exec(NEW)
    db.prepare("INSERT INTO about (epoch) VALUES (?)").run(randomUUID())
  },
  use: (db) => {
    numberIn(db, "SELECT max(seq) FROM sample")
    return idIn({ id: db.prepare("SELECT epoch FROM about").get()?.epoch }).map((epoch) => storeOf(db, epoch))
  },
}
/** Opens it, or makes it. One that is broken is thrown away and made again, once: what is in it can be lost. */
export const openStore = (places: Places, say: (text: string) => void): Either<Error, Store> =>
  openDb(places, FILE, say)
