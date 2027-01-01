/**
 * Reads the sessions of the agent programs, for the numbers, ids and times in them, and keeps those in `sessions.db` on this machine.
 * Only when the owner turned `sessionIndex` on. Other programs write these files, and can put anything there. So a file is opened with
 * no link followed, and is read only when it is the one that was looked at. It is read a block at a time, and on from where the last
 * read ended. Nothing of what anybody said leaves `src/session-lines.ts`.
 */
import { createHash } from "node:crypto"
import { constants, type Stats } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"
import { basename, dirname } from "node:path"

import { type Either, Left, None, Option, Ref, Right, Set, Try } from "functype"

import { isAbsent } from "./clone"
import { because } from "./files"
import { inTurn, type Looking, ownUid, watch } from "./look"
import type { Place, Row, Sessions } from "./session-db"
import { afterLine, afterTooLong, idIn, type LineLimits, MOST_MODELS, NO_READING, type Reading } from "./session-lines"
import { lookAtSessions, SESSION_AGENTS, SESSION_LIMITS, type SessionFile, type SessionLimits } from "./sessions"

export type IndexLimits = {
  /** How many bytes and how long one look may read. */
  readonly bytes: number
  readonly ms: number
  /** The longest line that is read. */
  readonly line: number
  readonly block: number
  /** How many sessions are kept, and how many models of each. */
  readonly sessions: number
  readonly models: number
  readonly files: SessionLimits
}
export const INDEX_LIMITS: IndexLimits = {
  ...{ bytes: 128 * 1024 * 1024, ms: 10_000, line: 8 * 1024 * 1024, block: 256 * 1024 },
  ...{ sessions: 10_000, models: MOST_MODELS, files: SESSION_LIMITS },
}
export type IndexState = {
  /** How many session files there are, and how many of them were read to their end. */
  readonly files: number
  readonly indexed: number
  /** How many lines were passed over, because they were too long or no JSON. */
  readonly tooLong: number
  readonly broken: number
  /** Why the last look could not finish, or what it could not read. */
  readonly why: Option<string>
  /** Whether there is more to read, and nothing wrong. Then the next look comes soon. */
  readonly isMore: boolean
}
export const NO_INDEX: IndexState = { files: 0, indexed: 0, tooLong: 0, broken: 0, why: None(), isMore: false }

/** Without O_NONBLOCK, opening a pipe would wait for ever. */
const FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
/** A clock that is a little wrong is no reason to lose a time. */
const DAY_MS = 24 * 60 * 60_000
const MARK_BYTES = 256
const NEWLINE = 10
const NEW_PLACE: Pick<Place, "readTo" | "isInLine"> = { readTo: 0, isInLine: false }

const keyOf = (path: string): string => createHash("sha256").update(path).digest("hex").slice(0, 32)
const nodeOf = (s: Stats): string => `${s.dev}:${s.ino}`
const isSame = (p: Place, s: Stats): boolean =>
  p.isDone && p.node === nodeOf(s) && p.size === s.size && p.changedAt === s.mtimeMs
/** The id is in the name of the file as well: all of it for `claude`, and the end of it for `codex`. */
const idFromName = (path: string): Option<string> => {
  const name = basename(path, ".jsonl")
  return idIn(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(name.slice(-36))?.[0] ?? name)
}

/** Where the reading is, and what was read of a line that has not ended yet. */
type Cursor = typeof NEW_PLACE & {
  readonly reading: Reading
  readonly begun: ReadonlyArray<Buffer>
  readonly begunBytes: number
}
/** What is known after one more block. `readTo` stands only where a line ends, or in one that is too long. */
const afterBlock = (c: Cursor, block: Buffer, agent: string, mostLine: number, limits: LineLimits): Cursor => {
  const last = block.lastIndexOf(NEWLINE)
  if (last < 0) {
    if (c.isInLine) return { ...c, readTo: c.readTo + block.length }
    const begunBytes = c.begunBytes + block.length
    return begunBytes > mostLine
      ? {
          ...{ readTo: c.readTo + begunBytes, isInLine: true, begun: [], begunBytes: 0 },
          reading: afterTooLong(c.reading),
        }
      : { ...c, begun: c.begun.concat(block), begunBytes }
  }
  const first = block.indexOf(NEWLINE)
  const isTooLong = !c.isInLine && c.begunBytes + first > mostLine
  const whole = c.isInLine || isTooLong ? block.subarray(first + 1, Math.max(first + 1, last)) : block.subarray(0, last)
  const text = (c.isInLine || isTooLong ? whole : Buffer.concat([...c.begun, whole])).toString("utf8")
  const before = isTooLong ? afterTooLong(c.reading) : c.reading
  return {
    reading: text.split("\n").reduce((r, line) => afterLine(agent, r, line, limits), before),
    ...{ readTo: c.readTo + c.begunBytes + last + 1, isInLine: false },
    ...{ begun: [block.subarray(last + 1)], begunBytes: block.length - last - 1 },
  }
}
async function* blocksOf(file: FileHandle, from: number, to: number, most: number): AsyncGenerator<Buffer, void, void> {
  const at = Ref(from)
  while (at.get() < to) {
    const length = Math.min(most, to - at.get())
    const { buffer, bytesRead } = await file.read(Buffer.allocUnsafe(length), 0, length, at.get())
    if (bytesRead === 0) return
    at.set(at.get() + bytesRead)
    yield buffer.subarray(0, bytesRead)
  }
}
/** The hash of the bytes just before a place. It says whether that is still the place where the last read ended. */
const markAt = async (file: FileHandle, place: number): Promise<string> => {
  const length = Math.min(MARK_BYTES, place)
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, place - length)
  return createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex").slice(0, 32)
}

/** A list that grows at its front, since to add to a long `List` copies all of it. */
type Chain = Option<{ readonly file: SessionFile; readonly next: Chain }>
function* filesIn(chain: Chain): Generator<SessionFile, void, void> {
  const at = Ref(chain)
  while (at.get().isSome()) {
    yield* at
      .get()
      .map(({ file }) => file)
      .toArray()
    at.set(at.get().flatMap(({ next }) => next))
  }
}
/** The nearest folder above it, or itself, that is a clone. */
export const cloneAbove = (folder: string, clones: Set<string>): Option<string> =>
  clones.has(folder) ? Option(folder) : dirname(folder) === folder ? None() : cloneAbove(dirname(folder), clones)

export type IndexOptions = {
  readonly at: number
  readonly home: string
  readonly store: Sessions
  /** The paths of the git clones that the node found, or None when that can't be read. */
  readonly clones: Option<ReadonlyArray<string>>
  readonly mayGoOn: () => boolean
  readonly stop: AbortSignal
  readonly limits?: IndexLimits
  /** Given only by tests. */
  readonly uid?: number
  readonly openFile?: typeof open
}
/** One look. What it read is kept, also when it ends early, and the next one goes on from there. */
export const lookIntoSessions = ({
  at,
  home,
  store,
  clones,
  mayGoOn,
  stop,
  limits = INDEX_LIMITS,
  uid = ownUid(),
  openFile = open,
}: IndexOptions): Looking<IndexState> => {
  const { goesOn, say, why, until } = watch(limits.ms, mayGoOn, stop)
  const left = Ref(limits.bytes)
  const files = Ref(0)
  const isMore = Ref(false)
  /** False when the time was up first. */
  const isThrough = Ref(false)
  /** The file is full or can't be written, so to read on would be for nothing. */
  const isOff = Ref(false)
  const lines: LineLimits = { models: limits.models, latest: at + DAY_MS }
  const block = Math.min(limits.block, limits.line)
  const mayRead = (): boolean => goesOn() && !isOff.get() && left.get() > 0
  const kept = <T>(done: Either<Error, T>): Option<T> =>
    done
      .tapLeft((e) => {
        say(`sessions.db: ${e.message}`)
        isOff.set(true)
      })
      .toOption()

  /** From where the last read ended, when it is the same file and only grew. Else from the start. */
  const beginAt = async (file: FileHandle, s: Stats, known: Option<Row>): Promise<Cursor> => {
    const fresh: Cursor = { ...NEW_PLACE, reading: NO_READING, begun: [], begunBytes: 0 }
    const row = known.filter(({ place }) => place.node === nodeOf(s) && place.readTo <= s.size).orUndefined()
    if (row === undefined || (await markAt(file, row.place.readTo)) !== row.place.mark) return fresh
    return { ...fresh, readTo: row.place.readTo, isInLine: row.place.isInLine, reading: row.reading }
  }
  const readOn = async (file: FileHandle, { agent, path, stats }: SessionFile): Promise<Either<Error, void>> => {
    const s = await file.stat()
    // Somebody can have put another one there since it was looked at.
    if (!s.isFile() || s.uid !== uid || nodeOf(s) !== nodeOf(stats)) return Left(new Error("it is another file now"))
    const key = keyOf(path)
    const known = kept(store.row(key)).getOrElse(() => None())
    if (isOff.get()) return Right(undefined)
    const cursor = Ref(await beginAt(file, s, known))
    const from = cursor.get().readTo
    const seenTo = Ref(from)
    for await (const bytes of blocksOf(file, from, s.size, block)) {
      cursor.set(afterBlock(cursor.get(), bytes, agent, limits.line, lines))
      seenTo.set(seenTo.get() + bytes.length)
      left.set(left.get() - bytes.length)
      // It reads on past its share to the end of the first line, or one that is longer than that would never be read.
      if (!goesOn() || (left.get() <= 0 && cursor.get().readTo > from)) break
    }
    const { readTo, isInLine, reading } = cursor.get()
    const isDone = seenTo.get() >= s.size
    if (!isDone) isMore.set(true)
    const facts = { ...reading.facts, id: reading.facts.id ?? idFromName(path).orNull() }
    const place = { node: nodeOf(s), size: s.size, changedAt: s.mtimeMs, readTo, isInLine, isDone }
    const mark = await markAt(file, readTo)
    kept(store.save({ key, agent, place: { ...place, mark }, reading: { ...reading, facts } }))
      .filter((isSaved) => !isSaved)
      .forEach(() => {
        say("sessions.db is full")
        isOff.set(true)
      })
    return Right(undefined)
  }
  const openAndRead = async (file: SessionFile): Promise<Either<Error, void>> => {
    const handle = await openFile(file.path, FLAGS)
    try {
      return await readOn(handle, file)
    } finally {
      await handle.close()
    }
  }
  const readFile = async (file: SessionFile): Promise<void> => {
    if (!mayRead()) return void isMore.set(true)
    return (await Try.fromPromise(openAndRead(file))).fold(
      // One that went away meanwhile is just not there.
      (e) => (isAbsent(e) ? undefined : say(`a session can't be read: ${because(e).message}`)),
      (read) => void read.tapLeft((e) => say(`a session can't be read: ${e.message}`)),
    )
  }
  const run = async (): Promise<void> => {
    const chain = Ref<Chain>(None())
    const counted = lookAtSessions(at, home, goesOn, stop, {
      ...{ uid, limits: limits.files },
      saw: (file) => chain.set(Option({ file, next: chain.get() })),
    })
    const look = (await counted.look).orUndefined()
    if (look === undefined) return
    look.why.forEach(say)
    // The last changed first, so that after the first look the newest are known.
    const all = Array.from(filesIn(chain.get())).toSorted((a, b) => b.stats.mtimeMs - a.stats.mtimeMs)
    files.set(all.length)
    const wanted = all.slice(0, limits.sessions)
    if (all.length > wanted.length) say(`there are over ${limits.sessions} sessions, and the newest of them are kept`)
    const places = kept(store.places()).orUndefined()
    if (places === undefined) return
    const isWanted = Set(wanted.map((f) => keyOf(f.path)))
    const isThere = Set(all.map((f) => keyOf(f.path)))
    const isWhole = SESSION_AGENTS.every((agent) => look.whole.includes(agent))
    // Where a folder could not be read, nobody knows whether the others went.
    const gone = places.toList().filter(([key]) => !isWanted.has(key) && (isWhole || isThere.has(key)))
    if (gone.size > 0) kept(store.drop(gone.map(([key]) => key).toArray()))
    const changed = wanted.filter((f) => !places.get(keyOf(f.path)).exists((p) => isSame(p, f.stats)))
    await inTurn(changed, readFile)
    clones.map((paths) => Set(paths)).forEach((paths) => kept(store.match((folder) => cloneAbove(folder, paths))))
  }
  const whyNow = (): Option<string> =>
    why().orElse(() => Option(isMore.get() ? "it read its share, and goes on soon" : undefined))
  const through = run().then(() => void isThrough.set(true))
  return until(through, () => ({
    ...{ files: files.get(), ...store.count() },
    ...{ why: whyNow(), isMore: (isMore.get() || !isThrough.get()) && !isOff.get() },
  }))
}
