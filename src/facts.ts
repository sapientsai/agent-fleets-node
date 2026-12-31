/**
 * `inventory.db`: what this machine has now, and each change of that. `item` has a row for each thing that is here, and `fact` one for
 * each change. A version of before the items passes over that table and goes on with the changes, so the number of the form is the
 * same. The file is apart from `history.db`, so that a version from before it goes on with its samples, and so that a fault in one of
 * the two costs nothing of the other.
 */
import type { DatabaseSync } from "node:sqlite"

import { type Either, Map, None, Option, Try, type Wire } from "functype"

import type { Change, CountRow } from "./contract"
import { type DbFile, inOne, numberIn, openDb, readDb, whyOf } from "./database"
import type { Places } from "./files"

/** One change. The newest of a kind and name says how that is now. */
export type Fact = Change
/** What more is known of a thing. It never leaves this machine. */
export type Detail = Readonly<Record<string, unknown>>
/** A thing that is here now. */
export type Item = Wire<{
  readonly kind: string
  readonly name: string
  readonly value: string | null
  readonly detail: Detail
  /** When its value last changed, as the newest fact says. */
  readonly since: number
  /** The last look that found it. Null in a file that has no items yet. */
  readonly seenAt: number | null
}>
/** A thing as a look found it. */
export type Sight = Fact & {
  readonly detail: Detail
  /** The value of the item. Only for one that changes too often to have its dates kept is it not that of the fact. */
  readonly now: Option<string>
}
/** How many changes are kept, when the newest was seen, and how many things are here, and of these the git clones, an agent's, its sessions, and the agents that ran. */
export type FactCount = {
  readonly kept: number
  readonly changedAt: Option<number>
  readonly here: number
  readonly clones: number
  readonly setup: number
  /** All sessions, and not the folders that they are in. */
  readonly sessions: number
  /** All that ran at the last look, and not only how many different ones. */
  readonly running: number
}
export type Facts = {
  /** The newest of each kind and name. */
  readonly newest: () => Either<Error, ReadonlyArray<Fact>>
  /** The last so many of these kinds, and the newest of each other name of them, the oldest first. */
  readonly last: (most: number, kinds: ReadonlyArray<string>) => Either<Error, ReadonlyArray<Fact>>
  /**
   * Adds the changes and drops what is past the limit, takes away what is gone, and notes all that was seen as it is now. All of it or
   * nothing.
   */
  readonly add: (facts: ReadonlyArray<Fact>, seen?: ReadonlyArray<Sight>) => Either<Error, void>
  /** Takes away what is here of these kinds, and lets the changes be: nobody looked, so nobody knows that they went. */
  readonly forget: (kinds: ReadonlyArray<string>) => Either<Error, void>
  /** Puts these in place of all that is here of this kind. For what comes and goes too often: none of it is ever a change. */
  readonly swap: (kind: string, seen: ReadonlyArray<Sight>) => Either<Error, void>
  /** How many things of these kinds are here, by kind and by the first part of their names. That part is null for a git clone. */
  readonly counts: (kinds: ReadonlyArray<string>) => Either<Error, ReadonlyArray<CountRow>>
  readonly count: () => FactCount
  readonly close: () => void
}

export const MOST_FACTS = 10_000
/** The kind of a git clone. */
export const REPO = "repo"
/** What an agent program is set up with. */
export const AGENT_RULE = "agent-rule"
export const AGENT_SKILL = "agent-skill"
export const AGENT_COMMAND = "agent-command"
export const AGENT_SUBAGENT = "agent-subagent"
export const AGENT_PLUGIN = "agent-plugin"
export const AGENT_SERVER = "agent-server"
export const SETUP: ReadonlyArray<string> = [
  ...[AGENT_RULE, AGENT_SKILL, AGENT_COMMAND, AGENT_SUBAGENT, AGENT_PLUGIN, AGENT_SERVER],
]
/** The sessions of an agent program in one folder. */
export const SESSIONS = "agent-sessions"
/** An agent program that runs. It has no facts. */
export const RUNNING = "agent-running"
const DB_VERSION = 1
const ITEM = `
  CREATE TABLE item (
    kind TEXT NOT NULL, name TEXT NOT NULL, value TEXT, detail TEXT NOT NULL, since INTEGER NOT NULL, seenAt INTEGER NOT NULL,
    PRIMARY KEY (kind, name)
  ) STRICT;
`
const NEW = `
  CREATE TABLE fact (
    seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, value TEXT, there INTEGER NOT NULL
  ) STRICT;
  ${ITEM}
  PRAGMA user_version = ${DB_VERSION};
`
const ITEM_KEYS = "kind, name, value, detail, since, seenAt"
/** Each of these has its changes in `fact`. A later version may keep other kinds, and those are let be. */
const DATED = ["os", "program", "tool"]
const KEYS = "at, kind, name, value, there"
/** The rows that say how things are now. */
const NEWEST = "SELECT max(seq) FROM fact GROUP BY kind, name"
const IN_SETUP = `kind IN (${SETUP.map((k) => `'${k}'`).join(", ")})`
/** They are never dropped, but for a clone or a thing of an agent that went away: these come and go under ever new names, and would fill the file. */
const KEPT = `SELECT seq FROM fact WHERE seq IN (${NEWEST}) AND NOT (there = 0 AND (kind = '${REPO}' OR kind = '${SESSIONS}' OR ${IN_SETUP}))`
const OF_KINDS = "kind IN (SELECT value FROM json_each(?))"
/** Counted only among the kinds that are wanted, or the others would push them out. */
const LAST = `SELECT seq FROM fact WHERE ${OF_KINDS} ORDER BY seq DESC LIMIT ?`
/** Of these the value is a number, and so there is a sum. */
const NUMBERS: ReadonlyArray<string> = [SESSIONS, RUNNING]
/** The name of a clone is its path, so not even the first part of it is taken. */
const COUNTS = `
  SELECT kind, count(*) AS items, coalesce(sum(CASE WHEN kind IN ('${SESSIONS}', '${RUNNING}') THEN CAST(value AS INTEGER) END), 0) AS total,
    CASE WHEN kind = '${REPO}' THEN NULL ELSE substr(name, 1, instr(name || '/', '/') - 1) END AS agent
  FROM item WHERE ${OF_KINDS} GROUP BY kind, agent ORDER BY kind, agent
`
const NOTE = `
  INSERT INTO item (${ITEM_KEYS}) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT DO UPDATE SET value = excluded.value, detail = excluded.detail, since = excluded.since, seenAt = excluded.seenAt
`

/** One text for a kind and name. */
export const keyOf = ({ kind, name }: Pick<Fact, "kind" | "name">): string => `${kind} ${name}`
const factIn = ({ at, kind, name, value, there }: Readonly<Record<string, unknown>>): Fact => ({
  ...{ at: Number(at), kind: String(kind), name: String(name), there: there !== 0 },
  value: Option(value).map(String).orNull(),
})
const newestIn = (db: DatabaseSync): ReadonlyArray<Fact> =>
  db.prepare(`SELECT ${KEYS} FROM fact WHERE seq IN (${NEWEST}) ORDER BY seq`).all().map(factIn)
/** One that is broken is worth no more than none. */
const detailIn = (text: unknown): Detail =>
  Try(() => JSON.parse(String(text)) as unknown)
    .map((v) => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Detail) : {}))
    .getOrElse(() => ({}))
const itemsIn = (db: DatabaseSync): ReadonlyArray<Item> =>
  db
    .prepare(`SELECT ${ITEM_KEYS} FROM item ORDER BY kind, name`)
    .all()
    .map(({ kind, name, value, detail, since, seenAt }) => ({
      ...{ kind: String(kind), name: String(name), value: Option(value).map(String).orNull() },
      ...{ detail: detailIn(detail), since: Number(since), seenAt: Number(seenAt) },
    }))
const itemOf = ({ kind, name, value, at }: Fact): Item => ({
  ...{ kind, name, value, detail: {}, since: at, seenAt: null },
})
const hasItems = (db: DatabaseSync): boolean =>
  numberIn(db, "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = 'item'") > 0
const dropItem = (db: DatabaseSync, { kind, name }: Pick<Item, "kind" | "name">): void =>
  void db.prepare("DELETE FROM item WHERE kind = ? AND name = ?").run(kind, name)
/**
 * Makes the items when they are not there, and puts right those that a version of before left behind when it noted a change. What is
 * known of them comes with the next look.
 */
const matchItems = (db: DatabaseSync): void => {
  if (!hasItems(db)) db.exec(ITEM)
  const newest = newestIn(db).filter((f) => DATED.includes(f.kind))
  const items = itemsIn(db).filter((i) => DATED.includes(i.kind))
  const isOf = (f: Fact) => (i: Item) => i.kind === f.kind && i.name === f.name
  items
    .filter((i) => !newest.some((f) => f.there && isOf(f)(i) && f.value === i.value && f.at === i.since))
    .forEach((i) => dropItem(db, i))
  const add = db.prepare(`INSERT INTO item (${ITEM_KEYS}) VALUES (?, ?, ?, '{}', ?, ?) ON CONFLICT DO NOTHING`)
  newest.filter((f) => f.there).forEach((f) => add.run(f.kind, f.name, f.value, f.at, f.at))
}
const noteIn = (db: DatabaseSync, seen: ReadonlyArray<Sight>, sinceOf: (s: Sight) => number): void => {
  const note = db.prepare(NOTE)
  seen.forEach((s) => note.run(s.kind, s.name, s.now.orNull(), JSON.stringify(s.detail), sinceOf(s), s.at))
}
const factsOf = (db: DatabaseSync): Facts => ({
  newest: () => Try(() => newestIn(db)).toEither(whyOf),
  last: (most, kinds) =>
    Try(() => {
      const of = JSON.stringify(kinds)
      return db
        .prepare(`SELECT ${KEYS} FROM fact WHERE ${OF_KINDS} AND (seq IN (${NEWEST}) OR seq IN (${LAST})) ORDER BY seq`)
        .all(of, of, most)
        .map(factIn)
    }).toEither(whyOf),
  add: (facts, seen = []) =>
    Try(() =>
      inOne(db, () => {
        const add = db.prepare(`INSERT INTO fact (${KEYS}) VALUES (?, ?, ?, ?, ?)`)
        facts.forEach((f) => add.run(f.at, f.kind, f.name, f.value, f.there ? 1 : 0))
        const over = Math.max(0, numberIn(db, "SELECT count(*) FROM fact") - MOST_FACTS)
        db.prepare(
          `DELETE FROM fact WHERE seq IN (SELECT seq FROM fact WHERE seq NOT IN (${KEPT}) ORDER BY seq LIMIT ?)`,
        ).run(over)
        facts.filter((f) => !f.there).forEach((f) => dropItem(db, f))
        // As the newest fact says, and not as this look does, or the date would move with each look.
        const since = Map(newestIn(db).map((f) => [keyOf(f), f.at] as const))
        noteIn(db, seen, (s) => since.get(keyOf(s)).getOrElse(() => s.at))
      }),
    ).toEither(whyOf),
  forget: (kinds) =>
    Try(() => void db.prepare(`DELETE FROM item WHERE ${OF_KINDS}`).run(JSON.stringify(kinds))).toEither(whyOf),
  swap: (kind, seen) =>
    Try(() =>
      inOne(db, () => {
        const before = itemsIn(db).filter((i) => i.kind === kind)
        db.prepare("DELETE FROM item WHERE kind = ?").run(kind)
        noteIn(db, seen, (s) =>
          Option(before.find((i) => i.name === s.name && i.value === s.now.orNull())).fold(
            () => s.at,
            (i) => i.since,
          ),
        )
      }),
    ).toEither(whyOf),
  counts: (kinds) =>
    Try(() =>
      db
        .prepare(COUNTS)
        .all(JSON.stringify(kinds))
        .map(({ kind, agent, items, total }) => ({
          ...{ kind: String(kind), agent: Option(agent).map(String).orNull(), items: Number(items) },
          total: NUMBERS.includes(String(kind)) ? Number(total) : null,
        })),
    ).toEither(whyOf),
  count: () =>
    Try(() => ({
      kept: numberIn(db, "SELECT count(*) FROM fact"),
      changedAt: Option(db.prepare("SELECT at FROM fact ORDER BY seq DESC LIMIT 1").get()?.at).map(Number),
      here: numberIn(db, "SELECT count(*) FROM item"),
      clones: numberIn(db, `SELECT count(*) FROM item WHERE kind = '${REPO}'`),
      setup: numberIn(db, `SELECT count(*) FROM item WHERE ${IN_SETUP}`),
      sessions: numberIn(db, `SELECT coalesce(sum(CAST(value AS INTEGER)), 0) FROM item WHERE kind = '${SESSIONS}'`),
      running: numberIn(db, `SELECT coalesce(sum(CAST(value AS INTEGER)), 0) FROM item WHERE kind = '${RUNNING}'`),
    })).getOrElse(() => ({ kept: 0, changedAt: None(), here: 0, clones: 0, setup: 0, sessions: 0, running: 0 })),
  close: () => void Try(() => db.close()),
})
const FILE: DbFile<Facts> = {
  name: "inventory.db",
  version: DB_VERSION,
  make: (db) => db.exec(NEW),
  use: (db) => {
    numberIn(db, "SELECT max(seq) FROM fact")
    inOne(db, () => matchItems(db))
    return Option(factsOf(db))
  },
}
export const openFacts = (places: Places, say: (text: string) => void): Either<Error, Facts> =>
  openDb(places, FILE, say)
/** Every fact, the newest first. It writes nothing, and can be read while the node runs. */
export const readFacts = (places: Places): Either<Error, ReadonlyArray<Fact>> =>
  readDb(places, FILE, (db) => db.prepare(`SELECT ${KEYS} FROM fact ORDER BY seq DESC`).all().map(factIn))
/** What is here now, by kind and name. From the changes when a version of before items wrote the file. It writes nothing. */
export const readItems = (places: Places): Either<Error, ReadonlyArray<Item>> =>
  readDb(places, FILE, (db) =>
    hasItems(db)
      ? itemsIn(db)
      : newestIn(db)
          .filter((f) => f.there)
          .map(itemOf)
          .toSorted((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)),
  )
