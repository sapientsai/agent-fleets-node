/** The index of the sessions: which files are read and how far, what is kept, and that none of it leaves the machine. */
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { open } from "node:fs/promises"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as wait } from "node:timers/promises"

import { None, Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { dbPath } from "../src/database"
import type { Places } from "../src/files"
import { type NodeStatus, openNode, statusPath } from "../src/node"
import { openSessions, readSessions } from "../src/session-db"
import { INDEX_LIMITS, type IndexLimits, type IndexOptions, lookIntoSessions } from "../src/session-index"
import { call, noProcesses, places, reading } from "./fixture"
import { type Files, homeWith, node, someSyncs, until, write } from "./home"

afterEach(() => void vi.unstubAllEnvs())

const SECRET = "hush-hush"
const NOW = Date.parse("2026-01-02T12:00:00Z")
const at = (s: number) => new Date(NOW - 3_600_000 + s * 1000).toISOString()
const P = ".claude/projects/-srv-shop"
const DAY = ".codex/sessions/2026/01/02"
const LINE = { version: "2", entrypoint: "cli", cwd: "/srv/shop/web", gitBranch: "main", isSidechain: false }
const json = (o: object): string => `${JSON.stringify(o)}\n`
const typed = (id: string, s: number, text = `${SECRET} please`): string =>
  json({
    ...{
      ...LINE,
      type: "user",
      sessionId: id,
      timestamp: at(s),
      origin: { kind: "human" },
      message: { content: text },
    },
  })
const said = (id: string, s: number, text = SECRET): string =>
  json({
    ...{ ...LINE, type: "assistant", sessionId: id, timestamp: at(s) },
    message: {
      ...{ id: `m-${s}`, model: "model-a", content: [{ type: "text", text }] },
      usage: { input_tokens: 1, output_tokens: 10 },
    },
  })
const CODEX = "0f0f0f0f-0000-4000-8000-00000000000c"
const codexFile = `${DAY}/rollout-2026-01-02T03-04-05-${CODEX}.jsonl`
const codexLines = [
  json({ type: "session_meta", timestamp: at(0), payload: { cwd: "/srv/other", source: "exec" } }),
  json({
    ...{ type: "response_item", timestamp: at(1) },
    payload: { type: "message", role: "assistant", content: [{ text: SECRET }] },
  }),
].join("")

type Opened = { readonly path: string; readonly from: ReadonlyArray<number> }
/** A home, its index, and a look that notes which files are opened and from where they are read. */
const world = (files: Files, mostBytes?: number) => {
  const home = homeWith(files)
  const p = places()
  const warn = vi.fn<(text: string) => void>()
  const store = openSessions(p, warn, mostBytes).orThrow()
  const opened: Array<Opened> = []
  const openFile = (async (path: string, flags: number) => {
    const from: Array<number> = []
    opened.push({ path: path.slice(home.length + 1), from })
    const file = await open(path, flags)
    const read = file.read.bind(file) as (...a: ReadonlyArray<unknown>) => Promise<unknown>
    file.read = ((...args: ReadonlyArray<unknown>) => {
      from.push(Number(args[3]))
      return read(...args)
    }) as never
    return file
  }) as unknown as typeof open
  const ask = (limits: Partial<IndexLimits> = {}, more: Partial<IndexOptions> = {}) =>
    lookIntoSessions({
      ...{ at: NOW, home, store, clones: Option([]), mayGoOn: () => true, stop: new AbortController().signal },
      ...{ openFile, limits: { ...INDEX_LIMITS, ...limits }, ...more },
    })
  const look = async (limits: Partial<IndexLimits> = {}, more: Partial<IndexOptions> = {}) => {
    opened.splice(0)
    const { why, ...state } = (await ask(limits, more).look).orThrow()
    return { ...state, why: why.orNull() }
  }
  const rows = () => readSessions(p, 1000).orThrow().sessions
  const row = (id: string) => rows().find((r) => r.id === id)
  const names = () => opened.map((o) => o.path)
  return { home, p, warn, store, opened, ask, look, rows, row, names }
}
const TWO: Files = {
  [`${P}/one.jsonl`]: typed("one", 1) + said("one", 2),
  [codexFile]: codexLines,
}

describe("a look into the sessions", () => {
  it("keeps one row for each, with an id from the name when no line gives one", async () => {
    const w = world(TWO)
    expect(await w.look()).toEqual({ files: 2, indexed: 2, tooLong: 0, broken: 0, why: null, isMore: false })
    expect(w.rows()).toEqual([
      {
        ...{ agent: "claude", id: "one", folder: "/srv/shop/web", branch: "main", clone: null },
        ...{ startedAt: Date.parse(at(1)), lastAt: Date.parse(at(2)), asked: 1, last: "said", startedBy: "person" },
        tokens: [
          {
            model: "model-a",
            input: 1,
            output: 10,
            ...{ cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0 },
          },
        ],
        ...{ tooLong: 0, broken: 0 },
      },
      {
        ...{ agent: "codex", id: CODEX, folder: "/srv/other", branch: null, clone: null },
        ...{ startedAt: Date.parse(at(0)), lastAt: Date.parse(at(1)), asked: 0, last: "said", startedBy: "program" },
        ...{ tokens: [], tooLong: 0, broken: 0 },
      },
    ])
    w.store.close()
  })
  it("keeps nothing of what was said, and not where a file is", async () => {
    const title = { type: "ai-title", aiTitle: SECRET, sessionId: "one" }
    const tool = { type: "tool_use", name: "Write", input: { file_path: `/srv/${SECRET}`, content: SECRET } }
    const w = world({
      ...TWO,
      [`${P}/two.jsonl`]: [
        ...[json(title), typed("two", 1), `${SECRET} is no JSON\n`],
        json({ ...LINE, type: "assistant", sessionId: "two", message: { id: "m", content: [tool] } }),
        json({
          ...LINE,
          type: "user",
          sessionId: "two",
          message: { content: [{ type: "tool_result", content: SECRET }] },
        }),
      ].join(""),
      [`.claude/projects/-${SECRET}/${SECRET} notes.jsonl`]: typed(`${SECRET} no id`, 1),
    })
    await w.look()
    w.store.close()
    expect(w.rows()).toHaveLength(4)
    for (const f of readdirSync(w.p.data)) expect(readFileSync(join(w.p.data, f)).includes(SECRET)).toBe(false)
  })
  it("takes the files that the count takes, and no others", async () => {
    const w = world({
      ...TWO,
      ...{ [`${P}/one/subagents/agent-1.jsonl`]: typed("x", 1), ".claude/projects/loose.jsonl": typed("x", 1) },
      ...{ [`${DAY}/other.jsonl`]: codexLines, [`${P}/notes.txt`]: "x", "elsewhere.jsonl": typed("x", 1) },
    })
    symlinkSync(join(w.home, "elsewhere.jsonl"), join(w.home, `${P}/link.jsonl`))
    expect(await w.look()).toMatchObject({ files: 2, indexed: 2 })
    expect(w.names().toSorted()).toEqual([`${P}/one.jsonl`, codexFile].toSorted())
    // Another user's.
    expect(await w.look({}, { uid: process.getuid!() + 1 })).toMatchObject({ files: 0 })
    w.store.close()
  })
  it("puts the nearest clone beside a folder, and takes it away with the clone", async () => {
    const w = world(TWO)
    const clonesAre = async (clones: Option<ReadonlyArray<string>>) => {
      await w.look({}, { clones })
      return [w.row("one")?.clone, w.row(CODEX)?.clone]
    }
    expect(await clonesAre(Option(["/srv", "/srv/shop", "/srv/sho", "/srv/shop/web/deep"]))).toEqual([
      "/srv/shop",
      "/srv",
    ])
    expect(await clonesAre(Option(["/srv/shop/web"]))).toEqual(["/srv/shop/web", null])
    // When nobody knows which clones there are, it stays.
    expect(await clonesAre(None())).toEqual(["/srv/shop/web", null])
    expect(await clonesAre(Option([]))).toEqual([null, null])
    w.store.close()
  })
})

describe("the next look", () => {
  const ONE = { [`${P}/one.jsonl`]: typed("one", 1) + said("one", 2) }
  const pathOf = (w: { readonly home: string }) => join(w.home, `${P}/one.jsonl`)

  it("opens no file that is as it was", async () => {
    const w = world(TWO)
    await w.look()
    expect(await w.look()).toMatchObject({ files: 2, indexed: 2, why: null })
    expect(w.names()).toEqual([])
    w.store.close()
  })
  it("reads one that only grew on from where the last read ended", async () => {
    const w = world(ONE)
    await w.look()
    const before = readFileSync(pathOf(w)).length
    appendFileSync(pathOf(w), typed("one", 5) + said("one", 6))
    await w.look()
    // Only the few bytes that say whether it is still the same file come before that.
    expect(w.opened[0]!.from.filter((f) => f >= before)).toContain(before)
    expect(w.opened[0]!.from.every((f) => f >= before - 256)).toBe(true)
    expect(w.row("one")).toMatchObject({ asked: 2, lastAt: Date.parse(at(6)), tokens: [{ output: 20 }] })
    w.store.close()
  })
  it("reads a line only once it has ended", async () => {
    const w = world(ONE)
    const next = typed("one", 5)
    appendFileSync(pathOf(w), next.slice(0, 40))
    expect(await w.look()).toMatchObject({ indexed: 1, broken: 0 })
    expect(w.row("one")).toMatchObject({ asked: 1 })
    appendFileSync(pathOf(w), next.slice(40))
    expect(await w.look()).toMatchObject({ indexed: 1, broken: 0 })
    expect(w.row("one")).toMatchObject({ asked: 2 })
    w.store.close()
  })
  it("knows a reply again whose next line came after the last look", async () => {
    const w = world(ONE)
    await w.look()
    appendFileSync(pathOf(w), said("one", 2))
    await w.look()
    expect(w.row("one")?.tokens).toMatchObject([{ output: 10 }])
    w.store.close()
  })
  it.each([
    ["shrank", (path: string) => truncateSync(path, typed("one", 1).length)],
    [
      "was put there anew",
      (path: string) => {
        writeFileSync(`${path}.new`, typed("one", 7) + " ".repeat(2000))
        renameSync(`${path}.new`, path)
      },
    ],
    [
      "was written over and is longer",
      (path: string) => writeFileSync(path, typed("one", 7) + `${" ".repeat(2000)}\n`),
    ],
  ])("reads one anew that %s", async (_, change) => {
    const w = world(ONE)
    await w.look()
    change(pathOf(w))
    await w.look()
    expect(w.opened[0]!.from).toContain(0)
    expect(w.row("one")).toMatchObject({ asked: 1, last: "person", tokens: [] })
    w.store.close()
  })
  it("drops one that is gone, but not when its folder can't be read", async () => {
    const w = world({ ...TWO, [`${P}/two.jsonl`]: typed("two", 1) })
    await w.look()
    unlinkSync(pathOf(w))
    chmodSync(join(w.home, ".codex/sessions"), 0)
    // An administrator can read it all the same.
    if (process.getuid!() !== 0) {
      expect((await w.look()).why).toContain(".codex/sessions: EACCES")
      expect(w.rows()).toHaveLength(3)
    }
    chmodSync(join(w.home, ".codex/sessions"), 0o700)
    expect(await w.look()).toMatchObject({ files: 2, indexed: 2, why: null })
    expect(w.rows().map((r) => r.id)).toEqual(expect.arrayContaining(["two", CODEX]))
    expect(w.rows()).toHaveLength(2)
    w.store.close()
  })
  it("reads all anew that another version read in another way", async () => {
    const w = world(ONE)
    await w.look()
    w.store.close()
    const db = new DatabaseSync(dbPath(w.p, "sessions.db"))
    db.exec("UPDATE session SET reader = 0, asked = 77")
    db.close()
    const store = openSessions(w.p, w.warn).orThrow()
    await w.look({}, { store })
    expect(w.row("one")).toMatchObject({ asked: 1 })
    store.close()
  })
})

describe("a file that was swapped", () => {
  /** Changes it after the look, and just before it is opened. */
  const swapped = async (swap: (path: string, home: string) => void) => {
    const w = world({ [`${P}/one.jsonl`]: typed("one", 1), elsewhere: typed("stolen", 1) })
    const openFile = (async (path: string, flags: number) => {
      swap(path, w.home)
      return open(path, flags)
    }) as unknown as typeof open
    const state = await w.look({}, { openFile })
    w.store.close()
    return { ...state, rows: w.rows().length }
  }
  it("is not read through a link", async () => {
    const state = await swapped((path, home) => {
      unlinkSync(path)
      symlinkSync(join(home, "elsewhere"), path)
    })
    expect(state).toMatchObject({ files: 1, indexed: 0, rows: 0, why: "a session can't be read: ELOOP" })
  })
  it("is not read when it is another one, also through a link further up", async () => {
    const why = "a session can't be read: it is another file now"
    expect(await swapped((path, home) => renameSync(join(home, "elsewhere"), path))).toMatchObject({ rows: 0, why })
    const state = await swapped((path, home) => {
      write(home, { "away/one.jsonl": typed("stolen", 1) })
      renameSync(dirname(path), join(home, "before"))
      symlinkSync(join(home, "away"), dirname(path))
    })
    expect(state).toMatchObject({ rows: 0, why })
  })
  it("is just not there when it went away", async () => {
    expect(await swapped((path) => unlinkSync(path))).toMatchObject({ indexed: 0, rows: 0, why: null })
  })
})

describe("the limits", () => {
  const MANY = Array.from({ length: 40 }, (_, i) => (i % 4 === 0 ? typed("one", i) : said("one", i))).join("")
  const SOON = "it read its share, and goes on soon"
  const facts = async (files: Files, limits: Partial<IndexLimits>) => {
    const w = world(files)
    let looks = 1
    for (; (await w.look(limits)).isMore; looks++) expect(looks).toBeLessThan(500)
    w.store.close()
    return { looks, rows: w.rows() }
  }

  it("end a look after so many bytes, and the next one goes on: with the newest first", async () => {
    const w = world({
      [`${P}/one.jsonl`]: typed("one", 1),
      [`${P}/two.jsonl`]: typed("two", 2),
      [codexFile]: codexLines,
    })
    utimesSync(join(w.home, `${P}/two.jsonl`), 3000, 3000)
    utimesSync(join(w.home, `${P}/one.jsonl`), 2000, 2000)
    utimesSync(join(w.home, codexFile), 1000, 1000)
    expect(await w.look({ bytes: 1 })).toEqual({ files: 3, indexed: 1, tooLong: 0, broken: 0, why: SOON, isMore: true })
    expect(w.rows().map((r) => r.id)).toEqual(["two"])
    await w.look({ bytes: 1 })
    expect(w.names()).toEqual([`${P}/one.jsonl`])
    w.store.close()
  })
  it("split a file over many looks and blocks, and the facts are the same", async () => {
    const files = { [`${P}/one.jsonl`]: `${MANY}${"é".repeat(300)}\n${MANY}` }
    const whole = await facts(files, {})
    expect(whole.looks).toBe(1)
    expect(whole.rows[0]).toMatchObject({ asked: 20, broken: 1, tooLong: 0 })
    for (const [bytes, block] of [
      [1, 7],
      [1000, 64],
      [5000, 333],
      [1e9, 1],
    ]) {
      const split = await facts(files, { bytes, block })
      expect(split.rows).toEqual(whole.rows)
      expect(split.looks > 1).toBe(bytes! < 1e9)
    }
  })
  it("pass over a line that is too long, and count it, wherever it is cut", async () => {
    const long = (n: number) => typed("one", 3, "x".repeat(n))
    const spare = long(0).length - 1
    const files = (n: number) => ({ [`${P}/one.jsonl`]: typed("one", 1) + long(n) + said("one", 4) })
    for (const limits of [{ line: 2000 }, { line: 2000, block: 100 }, { line: 2000, block: 100, bytes: 300 }]) {
      // Just as long as is allowed, and one byte more.
      expect((await facts(files(2000 - spare), limits)).rows).toMatchObject([{ asked: 2, tooLong: 0, last: "said" }])
      expect((await facts(files(2001 - spare), limits)).rows).toMatchObject([{ asked: 1, tooLong: 1, last: "said" }])
      expect((await facts(files(90_000), limits)).rows).toMatchObject([{ asked: 1, tooLong: 1, last: "said" }])
    }
  })
  it("read a line that never ends once, and go on behind it", async () => {
    const w = world({ [`${P}/one.jsonl`]: typed("one", 1) + "x".repeat(9000) })
    const limits = { line: 2000, block: 500 }
    expect(await w.look(limits)).toMatchObject({ indexed: 1, tooLong: 1 })
    appendFileSync(join(w.home, `${P}/one.jsonl`), `${"x".repeat(9000)}\n${typed("one", 3)}`)
    expect(await w.look(limits)).toMatchObject({ indexed: 1, tooLong: 1, broken: 0 })
    expect(Math.min(...w.opened[0]!.from)).toBeGreaterThan(8000)
    expect(w.row("one")).toMatchObject({ asked: 2 })
    w.store.close()
  })
  it("end a look after so much time, and it goes on soon", async () => {
    const w = world(TWO)
    const slow = (async (path: string, flags: number) => {
      await wait(150)
      return open(path, flags)
    }) as unknown as typeof open
    const { look, over } = w.ask({ ms: 60 }, { openFile: slow })
    const state = (await look).orThrow()
    expect([state.why.orNull(), state.isMore, state.indexed]).toEqual(["it took over 0.06 seconds", true, 0])
    await over
    expect(await w.look()).toMatchObject({ indexed: 2, isMore: false })
    w.store.close()
  })
  it("keep what was read when something else begins", async () => {
    const w = world({ [`${P}/one.jsonl`]: MANY })
    let blocks = 0
    const { look, over } = w.ask({ block: 400 }, { mayGoOn: () => blocks++ < 12 })
    expect((await look).isNone()).toBe(true)
    await over
    const some = w.row("one")!.asked
    expect(some).toBeGreaterThan(0)
    expect(some).toBeLessThan(10)
    await w.look()
    expect(Math.min(...w.opened[0]!.from)).toBeGreaterThan(0)
    expect(w.row("one")).toMatchObject({ asked: 10 })
    w.store.close()
  })
  it("keep the newest of too many sessions, and so many models of each", async () => {
    const w = world(Object.fromEntries([1, 2, 3].map((i) => [`${P}/s-${i}.jsonl`, typed(`s-${i}`, i)])))
    const touch = (i: number, s: number) => utimesSync(join(w.home, `${P}/s-${i}.jsonl`), s, s)
    for (const i of [1, 2, 3]) touch(i, i * 1000)
    const why = "there are over 2 sessions, and the newest of them are kept"
    expect(await w.look({ sessions: 2 })).toMatchObject({ files: 3, indexed: 2, why, isMore: false })
    expect(w.rows().map((r) => r.id)).toEqual(["s-3", "s-2"])
    touch(1, 9000)
    await w.look({ sessions: 2 })
    expect(w.rows().map((r) => r.id)).toEqual(["s-3", "s-1"])
    appendFileSync(join(w.home, `${P}/s-1.jsonl`), said("s-1", 8) + said("s-1", 9).replace("model-a", "model-b"))
    await w.look({ models: 1 })
    expect(w.row("s-1")?.tokens.map((t) => t.model)).toEqual(["model-a", null])
    w.store.close()
  })
  it("stop when the file is full, and say so", async () => {
    const w = world(TWO, 1)
    expect(await w.look()).toMatchObject({ files: 2, indexed: 0, why: "sessions.db is full", isMore: false })
    expect(w.names()).toHaveLength(1)
    w.store.close()
  })
})

const ON = { sessionIndex: true }
const statusIn = (p: Places) => JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
const dbIn = (p: Places): string => dbPath(p, "sessions.db")
const RECENT: Files = Object.fromEntries(Object.entries(TWO))

describe("the node", () => {
  it("opens no session and keeps no index, unless its owner turned that on", async () => {
    for (const more of [{}, { sessionIndex: false }, { ...ON, inventory: false }, { ...ON, agentSessions: false }]) {
      const w = await node(RECENT, more)
      const n = w.open({ indexMs: 0 })
      await someSyncs(n)
      await n.close()
      expect(existsSync(dbIn(w.p))).toBe(false)
      expect(statusIn(w.p)).not.toHaveProperty("sessionIndex")
      const { code, err } = await call(w.p, "sessions")
      expect([code, err]).toEqual([1, expect.stringContaining("no session is opened here: it needs sessionIndex")])
      const why =
        "inventory" in more || "agentSessions" in more ? "it needs inventory and agentSessions" : "no session is opened"
      expect((await call(w.p, "status")).out).toContain(`index     off: ${why}`)
    }
  })
  it("reads them when it is on, and shows them on this machine", async () => {
    const w = await node({ ...RECENT, [`${P}/bad.jsonl`]: "no JSON\n" }, ON)
    const n = w.open({ indexMs: 0 })
    await until(n, () =>
      expect(statusIn(w.p).sessionIndex).toMatchObject({ files: 3, indexed: 3, broken: 1, why: null }),
    )
    expect((await call(w.p, "status")).out).toContain(
      "index     on, sessions read: 3 of 3, lines passed over: 0 too long and 1 no good",
    )
    const shown = await call(w.p, "sessions")
    expect(shown.code).toBe(0)
    expect(shown.out).toMatch(/1 request .* the agent spoke last .* 10 tokens out .* one +\/srv\/shop\/web, main\n/)
    expect(shown.out.split("\n").map((l) => /claude|codex/.exec(l)?.[0])).toEqual(["claude", "codex", "claude"])
    expect((await call(w.p, "sessions", "--limit", "1")).out).toContain("1 of 3. --limit <number> shows more")
    const all = JSON.parse((await call(w.p, "sessions", "--json")).out) as { readonly sessions: ReadonlyArray<object> }
    expect(all).toMatchObject({ sessionsVersion: 1, all: 3, sessions: [{ id: "one" }, { id: CODEX }, { id: "bad" }] })
    expect(JSON.stringify(all)).not.toContain(SECRET)
    await n.close()
  })
  it("takes the index away once it is turned off", async () => {
    const w = await node(RECENT, ON)
    const n = w.open({ indexMs: 0 })
    await until(n, () => expect(statusIn(w.p).sessionIndex?.indexed).toBe(2))
    await n.close()
    expect(existsSync(dbIn(w.p))).toBe(true)
    w.settings({})
    const off = w.open({ indexMs: 0 })
    await someSyncs(off)
    expect(readdirSync(w.p.data).filter((f) => f.startsWith("sessions.db"))).toEqual([])
    await off.close()
  })
  it("goes on soon when there is more to read, and not before", async () => {
    const w = await node({ ...RECENT, [`${P}/two.jsonl`]: typed("two", 1) }, ON)
    const index = { ...INDEX_LIMITS, bytes: 1 }
    const slow = w.open({ index, indexMs: 60_000, indexSoonMs: 60_000 })
    await until(slow, () => expect(statusIn(w.p).sessionIndex).toMatchObject({ files: 3, indexed: 1 }))
    await someSyncs(slow)
    expect(statusIn(w.p).sessionIndex).toMatchObject({ indexed: 1, why: "it read its share, and goes on soon" })
    await slow.close()
    const n = w.open({ index, indexMs: 60_000, indexSoonMs: 0 })
    await until(n, () => expect(statusIn(w.p).sessionIndex).toMatchObject({ indexed: 3, why: null }))
    // All is read, so now it waits its full time.
    write(w.home, { [`${P}/three.jsonl`]: typed("three", 1) })
    await someSyncs(n)
    expect(statusIn(w.p).sessionIndex).toMatchObject({ files: 3, indexed: 3 })
    await n.close()
  })
  it("loses nothing else when the index can't be used", async () => {
    const w = await node(RECENT, ON)
    mkdirSync(dbIn(w.p), { recursive: true, mode: 0o700 })
    const n = w.open({ indexMs: 0, indexSoonMs: 0 })
    await until(n, () =>
      expect(statusIn(w.p).sessionIndex?.why).toContain("sessions.db can't be used: it is not a file"),
    )
    await until(n, () => expect(statusIn(w.p).inventory?.agentSessions?.here).toBe(2))
    expect(statusIn(w.p)).toMatchObject({
      why: null,
      ordersOff: null,
      history: { off: null },
      inventory: { off: null },
    })
    await n.close()
    rmSync(dbIn(w.p), { recursive: true })
    writeFileSync(dbIn(w.p), "this is no database at all".repeat(99), { mode: 0o600 })
    const again = w.open({ indexMs: 0 })
    await until(again, () => expect(statusIn(w.p).sessionIndex).toMatchObject({ indexed: 2, why: null }))
    await again.close()
  })
  it("sends the same requests with the index on and off", async () => {
    const sent = async (more: object) => {
      const w = await node(RECENT, more)
      const n = openNode({
        ...{ places: w.p, systemDirs: [], processes: noProcesses(), now: () => NOW },
        read: (host) => Promise.resolve({ ...reading(host), at: NOW }),
        limits: { tellMs: 0, firstLookMs: 0, clonesMs: 0, indexMs: 0 },
      })
      await until(n, () => {
        expect(w.hub.histories.some((h) => h.counts?.rows.some((r) => r.total === 1))).toBe(true)
        expect(existsSync(dbIn(w.p)) && readSessions(w.p, 9).exists((l) => l.all === 2)).toBe("sessionIndex" in more)
      })
      await someSyncs(n)
      await n.close()
      // The name of a history is a made-up one, and how many requests there are is a matter of time.
      const bodies = w.hub.histories.map((h) => JSON.stringify({ ...h, epoch: "" }))
      return { bodies: new Set(bodies), syncs: new Set(w.hub.seen.map((s) => JSON.stringify(s))) }
    }
    const [off, on] = [await sent({}), await sent(ON)]
    expect(on.syncs).toEqual(off.syncs)
    expect([...on.bodies].toSorted()).toEqual([...off.bodies].toSorted())
    for (const body of [...on.bodies, ...on.syncs])
      for (const word of [SECRET, "/srv", "model-a", CODEX, "sessionIndex"]) expect(body).not.toContain(word)
  })
  it("takes no wrong words for the command", async () => {
    const p = places()
    for (const argv of [
      ["sessions", "--limit", "0"],
      ["sessions", "--limit", "x"],
      ["status", "--limit", "3"],
      ["sessions", "x"],
    ])
      expect((await call(p, ...argv)).code).toBe(2)
  })
})
