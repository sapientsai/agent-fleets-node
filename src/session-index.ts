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

import { type Either, Left, Map, None, Option, Ref, Right, Set, Try } from "functype"

import { ANTIGRAVITY, type Origin, type Origins, originsOf } from "./antigravity"
import { isAbsent } from "./clone"
import { because } from "./files"
import { inTurn, type Looking, ownUid, watch } from "./look"
import { type IndexCount, type Known, NO_COUNT, type Place, type Row, type Sessions } from "./session-db"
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
  /** How many helpers of `claude` are kept, and how many replies are known again. */
  readonly helpers: number
  readonly replies: number
  readonly files: SessionLimits
}
/** A row takes about 1 kB and a reply 23 bytes, so that many of each fit in the file. */
export const INDEX_LIMITS: IndexLimits = {
  ...{ bytes: 128 * 1024 * 1024, ms: 10_000, line: 8 * 1024 * 1024, block: 256 * 1024 },
  ...{ sessions: 10_000, models: MOST_MODELS, helpers: 20_000, replies: 600_000, files: SESSION_LIMITS },
}
export type IndexState = IndexCount & {
  /** How many files of sessions and helpers there are. */
  readonly files: number
  /** Why the last look could not finish, or what it could not read. */
  readonly why: Option<string>
  /** Whether there is more to read, and nothing wrong. Then the next look comes soon. */
  readonly isMore: boolean
}
export const NO_INDEX: IndexState = { files: 0, ...NO_COUNT, why: None(), isMore: false }

/** Without O_NONBLOCK, opening a pipe would wait for ever. */
const FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
/** A clock that is a little wrong is no reason to lose a time. */
const DAY_MS = 24 * 60 * 60_000
const MARK_BYTES = 256
const NEWLINE = 10
const NEW_PLACE: Pick<Place, "readTo" | "isInLine"> = { readTo: 0, isInLine: false }

const keyOf = (path: string): string => createHash("sha256").update(path).digest("hex").slice(0, 32)
const nodeOf = (s: Stats): string => `${s.dev}:${s.ino}`
const isSame = (p: Known, s: Stats): boolean =>
  p.again === "no" && p.isDone && p.node === nodeOf(s) && p.size === s.size && p.changedAt === s.mtimeMs
/** Whether the program's list says something that the row doesn't have yet. A row of a helper has all that is kept of one. */
const isNews = (p: Known, { folder, parent }: Origin): boolean =>
  !p.isHelper && (parent.isSome() || folder.exists((f) => p.folder.orNull() !== f))
/** What that list says of a session, put beside what its lines do. */
const withOrigin = (reading: Reading, { folder, parent }: Origin): Reading => ({
  ...reading,
  facts: { ...reading.facts, folder: folder.orNull() ?? reading.facts.folder },
  isHelper: reading.isHelper || parent.isSome(),
  helps: parent.orNull() ?? reading.helps,
})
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
type Begun = Pick<Row, "bornAt" | "again">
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
  const lines: Omit<LineLimits, "counts"> = { models: limits.models, latest: at + DAY_MS }
  const block = Math.min(limits.block, limits.line)
  const origins = Ref<Origins>(Map<string, Origin>([]))
  const originOf = (id?: string): Option<Origin> => Option(id).flatMap((i) => origins.get().get(i))
  const mayRead = (): boolean => goesOn() && !isOff.get() && left.get() > 0
  const kept = <T>(done: Either<Error, T>): Option<T> =>
    done
      .tapLeft((e) => {
        say(`sessions.db: ${e.message}`)
        isOff.set(true)
      })
      .toOption()

  /**
   * From where the last read ended, when it is the same file and only grew. Else from the start: one that was written anew is dropped
   * first, and one that is read again since some of its replies count elsewhere now is not, as it still has the same ones.
   */
  const beginAt = async (file: FileHandle, s: Stats, key: string, id?: string): Promise<Option<Cursor & Begun>> => {
    const reading: Reading = { ...NO_READING, facts: { ...NO_READING.facts, id: id ?? null } }
    const fresh: Cursor = { ...NEW_PLACE, reading, begun: [], begunBytes: 0 }
    const known = kept(store.row(key)).getOrElse(() => None())
    const row = known.filter(({ place }) => place.node === nodeOf(s) && place.readTo <= s.size).orUndefined()
    if (row === undefined || (await markAt(file, row.place.readTo)) !== row.place.mark) {
      if (known.isSome()) kept(store.drop([key]))
      // Not every file system tells when a file was made.
      const bornAt = s.birthtimeMs > 0 ? s.birthtimeMs : s.mtimeMs
      return Option({ ...fresh, bornAt, again: "no" as const }).filter(() => !isOff.get())
    }
    const { bornAt, again, place } = row
    return Option(
      again === "due"
        ? { ...fresh, bornAt, again: "begun" as const }
        : { ...fresh, readTo: place.readTo, isInLine: place.isInLine, reading: row.reading, bornAt, again },
    )
  }
  const readOn = async (
    file: FileHandle,
    { agent, path, stats, helps, id }: SessionFile,
  ): Promise<Either<Error, void>> => {
    const s = await file.stat()
    // Somebody can have put another one there since it was looked at.
    if (!s.isFile() || s.uid !== uid || nodeOf(s) !== nodeOf(stats)) return Left(new Error("it is another file now"))
    const key = keyOf(path)
    const begun = (await beginAt(file, s, key, id)).orUndefined()
    if (begun === undefined) return Right(undefined)
    const { bornAt, again } = begun
    const counts = kept(store.begin({ key, agent, bornAt, again })).orUndefined()
    if (counts === undefined) return Right(undefined)
    const cursor = Ref<Cursor>(begun)
    const from = cursor.get().readTo
    const seenTo = Ref(from)
    for await (const bytes of blocksOf(file, from, s.size, block)) {
      cursor.set(afterBlock(cursor.get(), bytes, agent, limits.line, { ...lines, counts }))
      seenTo.set(seenTo.get() + bytes.length)
      left.set(left.get() - bytes.length)
      // It reads on past its share to the end of the first line, or one that is longer than that would never be read.
      if (!goesOn() || (left.get() <= 0 && cursor.get().readTo > from)) break
    }
    const { readTo, isInLine, reading: read } = cursor.get()
    const reading = originOf(id).fold(
      () => read,
      (origin) => withOrigin(read, origin),
    )
    const isDone = seenTo.get() >= s.size
    if (!isDone) isMore.set(true)
    const row = { key, agent, bornAt, again: isDone ? "no" : again, helps: Option(helps).map(keyOf) } as const
    const facts = { ...reading.facts, id: reading.facts.id ?? idFromName(path).orNull() }
    const place = { node: nodeOf(s), size: s.size, changedAt: s.mtimeMs, readTo, isInLine, isDone }
    const mark = await markAt(file, readTo)
    kept(store.save({ ...row, place: { ...place, mark }, reading: { ...reading, facts } }))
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
    const add = (file: SessionFile): void => chain.set(Option({ file, next: chain.get() }))
    const counted = lookAtSessions(at, home, goesOn, stop, {
      ...{ uid, limits: limits.files },
      ...{ saw: add, sawHelper: add, sawOther: add },
    })
    const look = (await counted.look).orUndefined()
    if (look === undefined) return
    look.why.forEach(say)
    // The last changed first, so that after the first look the newest are known.
    const all = Array.from(filesIn(chain.get())).toSorted((a, b) => b.stats.mtimeMs - a.stats.mtimeMs)
    files.set(all.length)
    const newest = (isHelper: boolean, most: number, what: string): ReadonlyArray<SessionFile> => {
      const these = all.filter((f) => (f.helps !== undefined) === isHelper)
      if (these.length > most) say(`there are over ${most} ${what}, and the newest of them are kept`)
      return these.slice(0, most)
    }
    const isWanted = Set(
      newest(false, limits.sessions, "sessions")
        .concat(newest(true, limits.helpers, "helpers"))
        .map((f) => keyOf(f.path)),
    )
    const wanted = all.filter((f) => isWanted.has(keyOf(f.path)))
    const ids = wanted.filter((f) => f.agent === ANTIGRAVITY).flatMap((f) => Option(f.id).toArray())
    if (ids.length > 0)
      (await originsOf(home, ids, uid)).fold(
        (e) => say(e.message),
        (read) => void origins.set(read),
      )
    const places = kept(store.places()).orUndefined()
    if (places === undefined) return
    const isThere = Set(all.map((f) => keyOf(f.path)))
    const isWhole = SESSION_AGENTS.every((agent) => look.whole.includes(agent))
    // Where a folder could not be read, nobody knows whether the others went.
    const gone = places.toList().filter(([key]) => !isWanted.has(key) && (isWhole || isThere.has(key)))
    if (gone.size > 0) kept(store.drop(gone.map(([key]) => key).toArray()))
    const now = gone.size > 0 ? kept(store.places()).getOrElse(() => places) : places
    await inTurn(
      wanted.filter(
        (f) =>
          !now
            .get(keyOf(f.path))
            .exists((p) => isSame(p, f.stats) && !originOf(f.id).exists((origin) => isNews(p, origin))),
      ),
      readFile,
    )
    // A reply that was first read in a copy counts in the older file now. So the copy is read again, and mostly still in this look.
    const then = kept(store.places()).getOrElse(() => now)
    await inTurn(
      wanted.filter((f) => then.get(keyOf(f.path)).exists((p) => p.again === "due")),
      readFile,
    )
    kept(store.settle(limits.replies))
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
