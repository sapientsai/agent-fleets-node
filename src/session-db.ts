/**
 * `sessions.db`: one row for each session of an agent program, with numbers, ids and times of it, and how far its file was read. It is
 * there only when the owner turned `sessionIndex` on. It is a file of its own, so a version from before it never opens it, and a fault
 * in it costs nothing of `inventory.db` or `history.db`. It can always be made again from the files of the sessions.
 */
import type { DatabaseSync } from "node:sqlite"

import { type Either, Map, Option, Try, type Wire } from "functype"

import { type DbFile, inOne, numberIn, openDb, readDb, whyOf } from "./database"
import type { Places } from "./files"
import { NO_READING, type Reading, type SessionFacts } from "./session-lines"

/** How far a file was read, and which file that was. */
export type Place = {
  /** The number of its disk and its own number there. */
  readonly node: string
  /** Its size and the time of its last change, at the last read. */
  readonly size: number
  readonly changedAt: number
  /** Where the next read begins. */
  readonly readTo: number
  /** Whether that is in the middle of a line that is too long to be read. */
  readonly isInLine: boolean
  /** A hash of the last bytes before that place. When these are others, the file was written anew. */
  readonly mark: string
  /** Whether it was read to its end. */
  readonly isDone: boolean
}
export type Row = {
  /** A hash of where the file is. The path itself is not kept. */
  readonly key: string
  readonly agent: string
  readonly place: Place
  readonly reading: Reading
}
/** What is told of a session on this machine. */
export type Session = Wire<{ readonly agent: string; readonly clone: string | null } & SessionFacts>
export type IndexCount = {
  /** How many were read to their end. */
  readonly indexed: number
  /** How many of their lines were passed over. */
  readonly tooLong: number
  readonly broken: number
}
export type Sessions = {
  readonly places: () => Either<Error, Map<string, Place>>
  readonly row: (key: string) => Either<Error, Option<Row>>
  /** False when the file is full. Then nothing is written until some are dropped. */
  readonly save: (row: Row) => Either<Error, boolean>
  readonly drop: (keys: ReadonlyArray<string>) => Either<Error, void>
  /** Puts the clone beside each folder, or none. */
  readonly match: (cloneOf: (folder: string) => Option<string>) => Either<Error, void>
  readonly count: () => IndexCount
  readonly close: () => void
}

const DB_VERSION = 1
/** Raise it when a line is read in another way. Then each file is read again from its start. */
const READER = 1
/** Well under the 64 MB at which a file is thrown away. */
export const MOST_DB_BYTES = 48 * 1024 * 1024
const NEW = `
  CREATE TABLE session (
    key TEXT PRIMARY KEY, agent TEXT NOT NULL, id TEXT, folder TEXT, branch TEXT, clone TEXT, startedAt INTEGER, lastAt INTEGER,
    asked INTEGER NOT NULL, last TEXT, startedBy TEXT, tokens TEXT NOT NULL, tooLong INTEGER NOT NULL, broken INTEGER NOT NULL,
    reader INTEGER NOT NULL, node TEXT NOT NULL, size INTEGER NOT NULL, changedAt REAL NOT NULL, readTo INTEGER NOT NULL,
    isInLine INTEGER NOT NULL, mark TEXT NOT NULL, isDone INTEGER NOT NULL, rest TEXT NOT NULL
  ) STRICT;
  CREATE INDEX sessionFolder ON session (folder);
  PRAGMA user_version = ${DB_VERSION};
`
const FACTS = "agent, id, folder, branch, clone, startedAt, lastAt, asked, last, startedBy, tokens, tooLong, broken"
const PLACE = "node, size, changedAt, readTo, isInLine, mark, isDone"
/** Without the clone, which has a step of its own. */
const SET = `agent, id, folder, branch, startedAt, lastAt, asked, last, startedBy, tokens, tooLong, broken, reader, ${PLACE}, rest`
const SAVE = `
  INSERT INTO session (key, ${SET}) VALUES (?${", ?".repeat(SET.split(",").length)})
  ON CONFLICT DO UPDATE SET ${SET.split(", ")
    .map((c) => `${c} = excluded.${c}`)
    .join(", ")}
`
type Cells = Readonly<Record<string, unknown>>
const jsonOr = <T>(text: unknown, other: T): T => Try(() => JSON.parse(String(text)) as T).getOrElse(() => other)
const textIn = (v: unknown): Session["id"] => (typeof v === "string" ? v : null)
const numIn = (v: unknown): Session["lastAt"] => (typeof v === "number" ? v : null)
const factsIn = (c: Cells): SessionFacts => ({
  ...{ id: textIn(c.id), folder: textIn(c.folder), branch: textIn(c.branch) },
  ...{ startedAt: numIn(c.startedAt), lastAt: numIn(c.lastAt), asked: Number(c.asked) },
  last: textIn(c.last) as SessionFacts["last"],
  startedBy: textIn(c.startedBy) as SessionFacts["startedBy"],
  tokens: jsonOr<SessionFacts["tokens"]>(c.tokens, []),
  ...{ tooLong: Number(c.tooLong), broken: Number(c.broken) },
})
const placeIn = (c: Cells): Place => ({
  ...{ node: String(c.node), size: Number(c.size), changedAt: Number(c.changedAt), readTo: Number(c.readTo) },
  ...{ isInLine: c.isInLine !== 0, mark: String(c.mark), isDone: c.isDone !== 0 },
})
const rowIn = (key: string, c: Cells): Row => {
  const { replies, model, sums } = jsonOr<Omit<Reading, "facts">>(c.rest, NO_READING)
  return { key, agent: String(c.agent), place: placeIn(c), reading: { facts: factsIn(c), replies, model, sums } }
}
/** What is in use. What was taken out is free for the next. */
const bytesIn = (db: DatabaseSync): number =>
  (numberIn(db, "PRAGMA page_count") - numberIn(db, "PRAGMA freelist_count")) * numberIn(db, "PRAGMA page_size")
const sessionsOf =
  (mostBytes: number) =>
  (db: DatabaseSync): Sessions => ({
    places: () =>
      Try(() =>
        Map(
          db
            .prepare(`SELECT key, ${PLACE} FROM session WHERE reader = ?`)
            .all(READER)
            .map((c) => [String(c.key), placeIn(c)] as const),
        ),
      ).toEither(whyOf),
    row: (key) =>
      Try(() =>
        Option(
          db.prepare(`SELECT ${FACTS}, ${PLACE}, rest FROM session WHERE key = ? AND reader = ?`).get(key, READER),
        ),
      )
        .map((found) => found.map((c) => rowIn(key, c)))
        .toEither(whyOf),
    save: ({ key, agent, place: p, reading: { facts: f, ...rest } }) =>
      Try(() => {
        if (bytesIn(db) >= mostBytes) return false
        db.prepare(SAVE).run(
          ...[key, agent, f.id, f.folder, f.branch, f.startedAt, f.lastAt, f.asked, f.last, f.startedBy],
          ...[JSON.stringify(f.tokens), f.tooLong, f.broken, READER, p.node, p.size, p.changedAt, p.readTo],
          ...[p.isInLine ? 1 : 0, p.mark, p.isDone ? 1 : 0, JSON.stringify(rest)],
        )
        return true
      }).toEither(whyOf),
    drop: (keys) =>
      Try(
        () =>
          void db
            .prepare("DELETE FROM session WHERE key IN (SELECT value FROM json_each(?))")
            .run(JSON.stringify(keys)),
      ).toEither(whyOf),
    match: (cloneOf) =>
      Try(() =>
        inOne(db, () => {
          const put = db.prepare("UPDATE session SET clone = ? WHERE folder = ? AND clone IS NOT ?")
          db.prepare("UPDATE session SET clone = NULL WHERE folder IS NULL AND clone IS NOT NULL").run()
          db.prepare("SELECT DISTINCT folder, clone FROM session WHERE folder IS NOT NULL")
            .all()
            .map((c) => ({ folder: String(c.folder), clone: textIn(c.clone) }))
            .map(({ folder, clone }) => ({ folder, clone, now: cloneOf(folder).orNull() }))
            .filter(({ clone, now }) => clone !== now)
            .forEach(({ folder, now }) => put.run(now, folder, now))
        }),
      ).toEither(whyOf),
    count: () =>
      Try(() => ({
        indexed: numberIn(db, "SELECT count(*) FROM session WHERE isDone = 1"),
        tooLong: numberIn(db, "SELECT coalesce(sum(tooLong), 0) FROM session"),
        broken: numberIn(db, "SELECT coalesce(sum(broken), 0) FROM session"),
      })).getOrElse(() => ({ indexed: 0, tooLong: 0, broken: 0 })),
    close: () => void Try(() => db.close()),
  })
const NAME = { name: "sessions.db", version: DB_VERSION } as const
const fileOf = (mostBytes: number): DbFile<Sessions> => ({
  ...NAME,
  make: (db) => db.exec(NEW),
  use: (db) => {
    numberIn(db, "SELECT max(rowid) FROM session")
    return Option(sessionsOf(mostBytes)(db))
  },
})
export const SESSIONS_DB = NAME.name
export const openSessions = (
  places: Places,
  say: (text: string) => void,
  mostBytes = MOST_DB_BYTES,
): Either<Error, Sessions> => openDb(places, fileOf(mostBytes), say)
export type Listed = { readonly all: number; readonly sessions: ReadonlyArray<Session> }
/** The last active first, and no more than so many. It writes nothing, and can be read while the node runs. */
export const readSessions = (places: Places, most: number): Either<Error, Listed> =>
  readDb(places, NAME, (db) => ({
    all: numberIn(db, "SELECT count(*) FROM session"),
    sessions: db
      .prepare(`SELECT ${FACTS} FROM session ORDER BY lastAt DESC NULLS LAST, key LIMIT ?`)
      .all(most)
      .map((c) => ({ agent: String(c.agent), clone: textIn(c.clone), ...factsIn(c) })),
  }))
