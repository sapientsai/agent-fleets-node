/**
 * `inventory.db`: each change of what this machine has. It is apart from `history.db`, so that a version from before it goes on with
 * its samples, and so that a fault in one of the two costs nothing of the other.
 */
import type { DatabaseSync } from "node:sqlite"

import { type Either, None, Option, Try } from "functype"

import type { Change } from "./contract"
import { type DbFile, inOne, numberIn, openDb, readDb, whyOf } from "./database"
import type { Places } from "./files"

/** One change. The newest of a kind and name says how that is now. */
export type Fact = Change
/** How many are kept, and when the newest was seen. */
export type FactCount = { readonly kept: number; readonly changedAt: Option<number> }
export type Facts = {
  /** The newest of each kind and name. */
  readonly newest: () => Either<Error, ReadonlyArray<Fact>>
  /** The last so many, and the newest of each other kind and name, the oldest first. None are of the kind that is left out. */
  readonly last: (most: number, leftOut: Option<string>) => Either<Error, ReadonlyArray<Fact>>
  /** Adds all of these, and drops what is past the limit, or does neither. */
  readonly add: (facts: ReadonlyArray<Fact>) => Either<Error, void>
  readonly count: () => FactCount
  readonly close: () => void
}

export const MOST_FACTS = 10_000
const DB_VERSION = 1
const NEW = `
  CREATE TABLE fact (
    seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, value TEXT, there INTEGER NOT NULL
  ) STRICT;
  PRAGMA user_version = ${DB_VERSION};
`
const KEYS = "at, kind, name, value, there"
/** The rows that say how things are now. They are never dropped. */
const NEWEST = "SELECT max(seq) FROM fact GROUP BY kind, name"
/** Counted without the kind that is left out, or its rows would push out those that are wanted. */
const LAST = "SELECT seq FROM fact WHERE kind <> ? ORDER BY seq DESC LIMIT ?"

const factIn = ({ at, kind, name, value, there }: Readonly<Record<string, unknown>>): Fact => ({
  ...{ at: Number(at), kind: String(kind), name: String(name), there: there !== 0 },
  value: Option(value).map(String).orNull(),
})
const factsOf = (db: DatabaseSync): Facts => ({
  newest: () =>
    Try(() => db.prepare(`SELECT ${KEYS} FROM fact WHERE seq IN (${NEWEST}) ORDER BY seq`).all().map(factIn)).toEither(
      whyOf,
    ),
  last: (most, leftOut) =>
    Try(() => {
      const but = leftOut.getOrElse(() => "")
      return db
        .prepare(`SELECT ${KEYS} FROM fact WHERE kind <> ? AND (seq IN (${NEWEST}) OR seq IN (${LAST})) ORDER BY seq`)
        .all(but, but, most)
        .map(factIn)
    }).toEither(whyOf),
  add: (facts) =>
    Try(() =>
      inOne(db, () => {
        const add = db.prepare(`INSERT INTO fact (${KEYS}) VALUES (?, ?, ?, ?, ?)`)
        facts.forEach((f) => add.run(f.at, f.kind, f.name, f.value, f.there ? 1 : 0))
        const over = Math.max(0, numberIn(db, "SELECT count(*) FROM fact") - MOST_FACTS)
        db.prepare(
          `DELETE FROM fact WHERE seq IN (SELECT seq FROM fact WHERE seq NOT IN (${NEWEST}) ORDER BY seq LIMIT ?)`,
        ).run(over)
      }),
    ).toEither(whyOf),
  count: () =>
    Try(() => ({
      kept: numberIn(db, "SELECT count(*) FROM fact"),
      changedAt: Option(db.prepare("SELECT at FROM fact ORDER BY seq DESC LIMIT 1").get()?.at).map(Number),
    })).getOrElse(() => ({ kept: 0, changedAt: None() })),
  close: () => void Try(() => db.close()),
})
const FILE: DbFile<Facts> = {
  name: "inventory.db",
  version: DB_VERSION,
  make: (db) => db.exec(NEW),
  use: (db) => {
    numberIn(db, "SELECT max(seq) FROM fact")
    return Option(factsOf(db))
  },
}
export const openFacts = (places: Places, say: (text: string) => void): Either<Error, Facts> =>
  openDb(places, FILE, say)
/** Every fact, the newest first. It writes nothing, and can be read while the node runs. */
export const readFacts = (places: Places): Either<Error, ReadonlyArray<Fact>> =>
  readDb(places, FILE, (db) => db.prepare(`SELECT ${KEYS} FROM fact ORDER BY seq DESC`).all().map(factIn))
