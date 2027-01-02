/**
 * `sessions.db`: one row for each session of an agent program and each of its helpers, with numbers, ids and times of it, and how far
 * its file was read. Beside them is a short hash of each reply, so that one that stands in two files counts once. It is there only when
 * the owner turned `sessionIndex` on. It is a file of its own, so a version from before it never opens it, and a fault in it costs
 * nothing of `inventory.db` or `history.db`. It can always be made again from the files of the sessions.
 */
import { createHash } from "node:crypto"
import { statSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"

import { type Either, Left, Map, Option, Right, Try, type Wire } from "functype"

import { type DbFile, inOne, numberIn, openDb, readDb, whyOf } from "./database"
import type { Places } from "./files"
import { type ModelTokens, NO_READING, type Reading, type Reply, type SessionFacts, together } from "./session-lines"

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
/** `due` when some of its replies count elsewhere now, so that it must be read again, and `begun` while that is done. */
export type Again = "no" | "due" | "begun"
export type Row = {
  /** A hash of where the file is. The path itself is not kept. */
  readonly key: string
  readonly agent: string
  /** When the file was made. Of two that hold the same reply, it counts in the older one. */
  readonly bornAt: number
  /** Only for a helper of `claude`: the key of the session that it helps. */
  readonly helps: Option<string>
  readonly again: Again
  readonly place: Place
  readonly reading: Reading
}
/** What is asked of every file before any is read. */
export type Known = Place & Pick<Row, "again"> & { readonly isHelper: boolean; readonly folder: Option<string> }
/** What is told of a session on this machine. */
export type Session = Wire<
  {
    readonly agent: string
    readonly clone: string | null
    /** How many helpers with a file of their own it had. Their tokens are among its own. */
    readonly helpers: number
  } & SessionFacts
>
export type IndexCount = {
  /** How many were read to their end. */
  readonly indexed: number
  /** How many of all are helpers, and how many of those help no session that is known here. */
  readonly helpers: number
  readonly alone: number
  /** In how many of them a reply is no longer known again, since too many were kept. */
  readonly letGo: number
  /** How many of their lines were passed over. */
  readonly tooLong: number
  readonly broken: number
}
export type Sessions = {
  readonly places: () => Either<Error, Map<string, Known>>
  readonly row: (key: string) => Either<Error, Option<Row>>
  /**
   * Begins to read a file. What it gives says of a reply whether it counts there: not when an older file has it, and not twice. Throws
   * what SQLite throws. What it learns is kept with `save`.
   */
  readonly begin: (row: Pick<Row, "key" | "agent" | "bornAt" | "again">) => Either<Error, (reply: string) => boolean>
  /** False when the file is full. Then nothing is written until some are dropped. */
  readonly save: (row: Row) => Either<Error, boolean>
  /** Their replies count in the next file that has them, which is then read again. */
  readonly drop: (keys: ReadonlyArray<string>) => Either<Error, void>
  /** Puts the clone beside each folder, or none. */
  readonly match: (cloneOf: (folder: string) => Option<string>) => Either<Error, void>
  /** Puts the first session beside each helper of a helper. And lets go of the replies of the oldest files when there are too many. */
  readonly settle: (mostReplies: number) => Either<Error, void>
  readonly count: () => IndexCount
  readonly close: () => void
}

const DB_VERSION = 2
/** Raise it when a line is read in another way. Then each file is read again from its start. */
const READER = 3
/** Well under the 64 MB at which a file is thrown away. */
export const MOST_DB_BYTES = 48 * 1024 * 1024
/**
 * SQLite begins its log again from the front at about 4 MB, and never makes the file smaller. And it can't begin again while another
 * program holds the database in a read. So over this the log is cut back here, or nothing is written until it can be.
 */
export const MOST_LOG_BYTES = 8 * 1024 * 1024
/**
 * `name` is what a helper calls its session by: the key for `claude`, and the id for the others. A reply is the first 6 bytes of a hash.
 * Of 600,000, the odds that any two are the same by chance are under 1 in 1,000.
 */
const NEW = `
  CREATE TABLE file (
    num INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, agent TEXT NOT NULL, name TEXT, isHelper INTEGER NOT NULL, helps TEXT,
    bornAt REAL NOT NULL, again TEXT NOT NULL, replies INTEGER NOT NULL DEFAULT 0, isLetGo INTEGER NOT NULL DEFAULT 0,
    id TEXT, folder TEXT, branch TEXT, clone TEXT, startedAt INTEGER, lastAt INTEGER,
    asked INTEGER NOT NULL, last TEXT, startedBy TEXT, tokens TEXT NOT NULL, tooLong INTEGER NOT NULL, broken INTEGER NOT NULL,
    reader INTEGER NOT NULL, node TEXT NOT NULL, size INTEGER NOT NULL, changedAt REAL NOT NULL, readTo INTEGER NOT NULL,
    isInLine INTEGER NOT NULL, mark TEXT NOT NULL, isDone INTEGER NOT NULL, rest TEXT NOT NULL
  ) STRICT;
  CREATE INDEX fileFolder ON file (folder);
  CREATE INDEX fileName ON file (name);
  CREATE INDEX fileHelps ON file (helps) WHERE isHelper = 1;
  CREATE TABLE reply (
    hash INTEGER NOT NULL, file INTEGER NOT NULL, isCounted INTEGER NOT NULL, PRIMARY KEY (hash, file)
  ) STRICT, WITHOUT ROWID;
  PRAGMA user_version = ${DB_VERSION};
`
/** What is learned of the file that is read now. It is in memory, and goes into the file with its row, or not at all. */
const NOW_READ = `
  PRAGMA temp_store = MEMORY;
  CREATE TEMP TABLE nowRead (hash INTEGER PRIMARY KEY, isCounted INTEGER NOT NULL, takenFrom INTEGER) STRICT;
`
const FACTS = "agent, id, folder, branch, clone, startedAt, lastAt, asked, last, startedBy, tokens, tooLong, broken"
const PLACE = "node, size, changedAt, readTo, isInLine, mark, isDone"
/** Without the clone, which has a step of its own. */
const SET = `agent, name, isHelper, helps, bornAt, again, id, folder, branch, startedAt, lastAt, asked, last, startedBy, tokens, tooLong, broken, reader, ${PLACE}, rest`
const SAVE = `
  INSERT INTO file (key, ${SET}) VALUES (?${", ?".repeat(SET.split(",").length)})
  ON CONFLICT (key) DO UPDATE SET ${SET.split(", ")
    .map((c) => `${c} = excluded.${c}`)
    .join(", ")}
  RETURNING num
`
const HELPERS = "file h WHERE h.isHelper = 1 AND h.agent = s.agent AND h.helps = s.name"
export const NO_COUNT: IndexCount = { indexed: 0, helpers: 0, alone: 0, letGo: 0, tooLong: 0, broken: 0 }
type Cells = Readonly<Record<string, unknown>>
const jsonOr = <T>(text: unknown, other: T): T => Try(() => JSON.parse(String(text)) as T).getOrElse(() => other)
const textIn = (v: unknown): Session["id"] => (typeof v === "string" ? v : null)
const numIn = (v: unknown): Session["lastAt"] => (typeof v === "number" ? v : null)
/** Short, since there is one for each model of each file. */
type Packed = readonly [ModelTokens["model"], ...ReadonlyArray<number>]
const packed = (all: ReadonlyArray<ModelTokens>): ReadonlyArray<Packed> =>
  all.map((t) => [t.model, t.input, t.output, t.cacheRead, t.cacheWrite5m, t.cacheWrite1h, t.cacheWrite])
const unpacked = (all: ReadonlyArray<Packed>): ReadonlyArray<ModelTokens> =>
  all.map(([model, input = 0, output = 0, cacheRead = 0, cacheWrite5m = 0, cacheWrite1h = 0, cacheWrite = 0]) => ({
    ...{ model, input, output, cacheRead, cacheWrite5m, cacheWrite1h, cacheWrite },
  }))
const tokensIn = (text: unknown): ReadonlyArray<ModelTokens> => unpacked(jsonOr<ReadonlyArray<Packed>>(text, []))
type Rest = Omit<Reading, "facts" | "replies"> & {
  readonly replies: ReadonlyArray<Omit<Reply, "tokens"> & { readonly tokens: ReadonlyArray<Packed> }>
}
const restOf = ({ facts: _, replies, ...rest }: Reading): Rest => ({
  ...rest,
  replies: replies.map((reply) => ({ ...reply, tokens: packed(reply.tokens) })),
})
const readingIn = (facts: SessionFacts, text: unknown): Reading => {
  const { facts: _, ...none } = NO_READING
  const { replies, ...rest } = jsonOr<Rest>(text, { ...none, replies: [] })
  return { facts, ...rest, replies: replies.map((reply) => ({ ...reply, tokens: unpacked(reply.tokens) })) }
}
/** The program is in it too, since each makes its own ids. */
const hashOf = (agent: string, reply: string): number =>
  createHash("sha256").update(`${agent}/${reply}`).digest().readUIntBE(0, 6)
const factsIn = (c: Cells): SessionFacts => ({
  ...{ id: textIn(c.id), folder: textIn(c.folder), branch: textIn(c.branch) },
  ...{ startedAt: numIn(c.startedAt), lastAt: numIn(c.lastAt), asked: Number(c.asked) },
  last: textIn(c.last) as SessionFacts["last"],
  startedBy: textIn(c.startedBy) as SessionFacts["startedBy"],
  tokens: tokensIn(c.tokens),
  ...{ tooLong: Number(c.tooLong), broken: Number(c.broken) },
})
const placeIn = (c: Cells): Place => ({
  ...{ node: String(c.node), size: Number(c.size), changedAt: Number(c.changedAt), readTo: Number(c.readTo) },
  ...{ isInLine: c.isInLine !== 0, mark: String(c.mark), isDone: c.isDone !== 0 },
})
const rowIn = (key: string, c: Cells): Row => ({
  ...{ key, agent: String(c.agent), bornAt: Number(c.bornAt), again: String(c.again) as Again },
  helps: Option(textIn(c.helps)),
  ...{ place: placeIn(c), reading: readingIn(factsIn(c), c.rest) },
})
/** A helper of `claude` has the id of its session in its lines, and none of its own. */
const nameOf = ({ key, agent, helps, reading }: Row): Session["id"] =>
  agent === "claude"
    ? helps.fold<Session["id"]>(
        () => key,
        () => null,
      )
    : reading.facts.id
/** Of a helper only its tokens count, and only for its session. */
const keptOf = (facts: SessionFacts, isHelper: boolean): SessionFacts => {
  const { id, tokens, tooLong, broken } = facts
  return isHelper ? { ...NO_READING.facts, id, tokens, tooLong, broken } : facts
}
/** What is in use. What was taken out is free for the next. */
const bytesIn = (db: DatabaseSync): number =>
  (numberIn(db, "PRAGMA page_count") - numberIn(db, "PRAGMA freelist_count")) * numberIn(db, "PRAGMA page_size")
const logBytes = (db: DatabaseSync): number => Try(() => statSync(`${db.location() ?? ""}-wal`).size).getOrElse(() => 0)
/** It waits up to a second for the other program. Throws what SQLite throws. */
const isLogShort = (db: DatabaseSync, most: number): boolean => {
  if (logBytes(db) <= most) return true
  db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()
  return logBytes(db) <= most
}
type Holder = { readonly num: number; readonly key: string; readonly bornAt: number; readonly isCounted: boolean }
const isOlder = (a: Pick<Holder, "key" | "bornAt">, b: Pick<Holder, "key" | "bornAt">): boolean =>
  a.bornAt < b.bornAt || (a.bornAt === b.bornAt && a.key < b.key)
const sessionsOf =
  (mostBytes: number, mostLog: number) =>
  (db: DatabaseSync): Sessions => ({
    places: () =>
      Try(() =>
        Map(
          db
            .prepare(`SELECT key, again, isHelper, folder, ${PLACE} FROM file`)
            .all()
            .map((c) => {
              const known = { isHelper: c.isHelper !== 0, folder: Option(textIn(c.folder)) }
              return [String(c.key), { ...placeIn(c), again: String(c.again) as Again, ...known }] as const
            }),
        ),
      ).toEither(whyOf),
    row: (key) =>
      Try(() =>
        Option(db.prepare(`SELECT ${FACTS}, ${PLACE}, bornAt, again, helps, rest FROM file WHERE key = ?`).get(key)),
      )
        .map((found) => found.map((c) => rowIn(key, c)))
        .toEither(whyOf),
    begin: (me) =>
      Try(() => {
        db.exec("DELETE FROM nowRead")
        const holders = db.prepare(
          "SELECT f.num, f.key, f.bornAt, r.isCounted FROM reply r JOIN file f ON f.num = r.file WHERE r.hash = ?",
        )
        const learn = db.prepare("INSERT OR IGNORE INTO nowRead (hash, isCounted, takenFrom) VALUES (?, ?, ?)")
        return (reply: string): boolean => {
          const hash = hashOf(me.agent, reply)
          const all = holders.all(hash).map((c) => ({
            ...{ num: Number(c.num), key: String(c.key), bornAt: Number(c.bornAt), isCounted: c.isCounted !== 0 },
          }))
          // It was further up in this file, before the last read ended.
          if (me.again === "no" && all.some((f) => f.key === me.key)) return false
          const others = all.filter((f) => f.key !== me.key)
          const isMine = !others.some((f) => isOlder(f, me))
          const takenFrom = isMine ? others.find((f) => f.isCounted)?.num : undefined
          return Number(learn.run(hash, isMine ? 1 : 0, takenFrom ?? null).changes) > 0 && isMine
        }
      }).toEither(whyOf),
    save: (row) =>
      Try<Either<Error, boolean>>(() => {
        if (!isLogShort(db, mostLog))
          return Left(new Error("another program holds it open, so nothing is written until it lets go"))
        if (bytesIn(db) >= mostBytes) return Right(false)
        const { key, agent, bornAt, again, helps, place: p, reading } = row
        const isHelper = reading.isHelper || helps.isSome()
        const f = keptOf(reading.facts, isHelper)
        inOne(db, () => {
          const made = db
            .prepare(SAVE)
            .get(
              ...[key, agent, nameOf(row), isHelper ? 1 : 0, helps.orNull() ?? reading.helps, bornAt, again],
              ...[f.id, f.folder, f.branch, f.startedAt, f.lastAt, f.asked, f.last, f.startedBy],
              ...[JSON.stringify(packed(f.tokens)), f.tooLong, f.broken, READER, p.node, p.size, p.changedAt, p.readTo],
              ...[p.isInLine ? 1 : 0, p.mark, p.isDone ? 1 : 0, JSON.stringify(restOf(reading))],
            )
          const num = Number(made?.num)
          // Those that are new here. When it is read again, it has the others already.
          db.prepare(
            `UPDATE file SET replies = replies + (SELECT count(*) FROM nowRead n
               WHERE NOT EXISTS (SELECT 1 FROM reply r WHERE r.hash = n.hash AND r.file = file.num)) WHERE num = ?`,
          ).run(num)
          db.prepare(
            `INSERT INTO reply (hash, file, isCounted) SELECT hash, ?, isCounted FROM nowRead WHERE true
             ON CONFLICT DO UPDATE SET isCounted = excluded.isCounted`,
          ).run(num)
          // At once, and not when that file is read again. So a reply never counts in two that the next older one could take it from.
          db.exec(`
            UPDATE reply SET isCounted = 0 WHERE (hash, file) IN (SELECT hash, takenFrom FROM nowRead WHERE takenFrom IS NOT NULL);
            UPDATE file SET again = 'due' WHERE num IN (SELECT takenFrom FROM nowRead);`)
          db.exec("DELETE FROM nowRead")
        })
        return Right(true)
      })
        .toEither(whyOf)
        .flatMap((saved) => saved),
    drop: (keys) =>
      Try(() =>
        inOne(db, () => {
          const gone = "SELECT num FROM file WHERE key IN (SELECT value FROM json_each(?))"
          const text = JSON.stringify(keys)
          db.prepare(
            `UPDATE file SET again = 'due' WHERE num IN (
               SELECT other.file FROM reply r JOIN reply other ON other.hash = r.hash AND other.file <> r.file
               WHERE r.isCounted = 1 AND r.file IN (${gone}))`,
          ).run(text)
          db.prepare(`DELETE FROM reply WHERE file IN (${gone})`).run(text)
          db.prepare("DELETE FROM file WHERE key IN (SELECT value FROM json_each(?))").run(text)
        }),
      ).toEither(whyOf),
    match: (cloneOf) =>
      Try(() =>
        inOne(db, () => {
          const put = db.prepare("UPDATE file SET clone = ? WHERE folder = ? AND clone IS NOT ?")
          db.prepare("UPDATE file SET clone = NULL WHERE folder IS NULL AND clone IS NOT NULL").run()
          db.prepare("SELECT DISTINCT folder, clone FROM file WHERE folder IS NOT NULL")
            .all()
            .map((c) => ({ folder: String(c.folder), clone: textIn(c.clone) }))
            .map(({ folder, clone }) => ({ folder, clone, now: cloneOf(folder).orNull() }))
            .filter(({ clone, now }) => clone !== now)
            .forEach(({ folder, now }) => put.run(now, folder, now))
        }),
      ).toEither(whyOf),
    settle: (mostReplies) =>
      Try(() =>
        inOne(db, () => {
          // A helper that helps itself would be its own first.
          db.exec(`
            UPDATE file SET helps = up.helps FROM file up
            WHERE file.isHelper = 1 AND up.isHelper = 1 AND up.agent = file.agent AND up.name = file.helps AND up.helps IS NOT NULL
              AND up.helps IS NOT file.name`)
          if (numberIn(db, "SELECT coalesce(sum(replies), 0) FROM file") <= mostReplies) return
          // Some more than needed, or the next look would have to do it again.
          db.prepare(
            `UPDATE file SET replies = 0, isLetGo = 1 WHERE num IN (
               SELECT num FROM (SELECT num, sum(replies) OVER (ORDER BY changedAt DESC, num) AS upTo FROM file WHERE replies > 0)
               WHERE upTo > ?)`,
          ).run(Math.floor(mostReplies * 0.9))
          db.exec("DELETE FROM reply WHERE file IN (SELECT num FROM file WHERE replies = 0)")
        }),
      ).toEither(whyOf),
    count: () =>
      Try(() => ({
        indexed: numberIn(db, "SELECT count(*) FROM file WHERE isDone = 1"),
        helpers: numberIn(db, "SELECT count(*) FROM file WHERE isHelper = 1"),
        alone: numberIn(
          db,
          `SELECT count(*) FROM file h WHERE h.isHelper = 1 AND NOT EXISTS (
             SELECT 1 FROM file s WHERE s.isHelper = 0 AND s.agent = h.agent AND s.name = h.helps)`,
        ),
        letGo: numberIn(db, "SELECT count(*) FROM file WHERE isLetGo = 1"),
        tooLong: numberIn(db, "SELECT coalesce(sum(tooLong), 0) FROM file"),
        broken: numberIn(db, "SELECT coalesce(sum(broken), 0) FROM file"),
      })).getOrElse(() => NO_COUNT),
    close: () => void Try(() => db.close()),
  })
const NAME = { name: "sessions.db", version: DB_VERSION } as const
const fileOf = (mostBytes: number, mostLog: number): DbFile<Sessions> => ({
  ...NAME,
  make: (db) => db.exec(NEW),
  use: (db) => {
    db.exec(NOW_READ)
    // Numbers that were read in two ways would not go together.
    if (numberIn(db, `SELECT count(*) FROM file WHERE reader <> ${READER}`) > 0)
      inOne(db, () => db.exec("DELETE FROM reply; DELETE FROM file"))
    return Option(sessionsOf(mostBytes, mostLog)(db))
  },
})
export const SESSIONS_DB = NAME.name
export const openSessions = (
  places: Places,
  say: (text: string) => void,
  mostBytes = MOST_DB_BYTES,
  mostLog = MOST_LOG_BYTES,
): Either<Error, Sessions> => openDb(places, fileOf(mostBytes, mostLog), say)
export type Listed = { readonly all: number; readonly sessions: ReadonlyArray<Session> }
/** The last active first, and no more than so many. It writes nothing, and can be read while the node runs. */
export const readSessions = (places: Places, most: number): Either<Error, Listed> =>
  readDb(places, NAME, (db) => {
    const helpers = db.prepare(`SELECT h.tokens FROM file s, ${HELPERS} AND s.num = ? ORDER BY h.num`)
    return {
      all: numberIn(db, "SELECT count(*) FROM file WHERE isHelper = 0"),
      sessions: db
        .prepare(`SELECT num, ${FACTS} FROM file WHERE isHelper = 0 ORDER BY lastAt DESC NULLS LAST, key LIMIT ?`)
        .all(most)
        .map((c) => {
          const own = factsIn(c)
          const of = helpers.all(Number(c.num)).map((h) => tokensIn(h.tokens))
          return {
            ...{ agent: String(c.agent), clone: textIn(c.clone), helpers: of.length, ...own },
            tokens: of.length === 0 ? own.tokens : together([own.tokens, ...of]),
          }
        }),
    }
  })
