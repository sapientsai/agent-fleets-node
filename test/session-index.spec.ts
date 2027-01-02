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
  statSync,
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
import { openSessions, readSessions, type Session } from "../src/session-db"
import { INDEX_LIMITS, type IndexLimits, type IndexOptions, lookIntoSessions } from "../src/session-index"
import { call, noProcesses, places, reading } from "./fixture"
import { type Files, hasSystem, homeWith, node, someSyncs, until, write } from "./home"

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
/** Or a slow machine ends a look that a test wants to see to its end. */
const ROOMY = { ...INDEX_LIMITS, ms: 30_000 }
/** A home, its index, and a look that notes which files are opened and from where they are read. */
const world = (files: Files, mostBytes?: number, mostLog?: number) => {
  const home = homeWith(files)
  const p = places()
  const warn = vi.fn<(text: string) => void>()
  const store = openSessions(p, warn, mostBytes, mostLog).orThrow()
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
      ...{ openFile, limits: { ...ROOMY, ...limits }, ...more },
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
    expect(await w.look()).toEqual({
      ...{ files: 2, indexed: 2, helpers: 0, alone: 0, letGo: 0, tooLong: 0, broken: 0, why: null, isMore: false },
    })
    expect(w.rows()).toEqual([
      {
        ...{ agent: "claude", id: "one", folder: "/srv/shop/web", branch: "main", clone: null, helpers: 0 },
        ...{
          startedAt: Date.parse(at(1)),
          lastAt: Date.parse(at(2)),
          asked: 1,
          last: "said",
          startedBy: "person",
          replies: 1,
        },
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
        ...{ agent: "codex", id: CODEX, folder: "/srv/other", branch: null, clone: null, helpers: 0 },
        ...{
          startedAt: Date.parse(at(0)),
          lastAt: Date.parse(at(1)),
          asked: 0,
          last: "said",
          startedBy: "program",
          replies: 0,
        },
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
      ...{
        [`${P}/one/agent-1.jsonl`]: typed("x", 1),
        [`${P}/one/subagents/notes.jsonl`]: typed("x", 1),
        ".claude/projects/loose.jsonl": typed("x", 1),
      },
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
    // The number of 0.6.0, which did not know all that this one does.
    db.exec("UPDATE file SET reader = 2, asked = 77")
    db.close()
    const store = openSessions(w.p, w.warn).orThrow()
    await w.look({}, { store })
    expect(w.row("one")).toMatchObject({ asked: 1 })
    store.close()
  })
})

/** A helper's lines. Each reply has as many tokens as is said. */
const reply = (id: string, output: number, model = "model-a", session = "one"): string =>
  json({
    ...{ ...LINE, type: "assistant", sessionId: session, timestamp: at(3), isSidechain: true },
    message: {
      id,
      model,
      content: [{ type: "text", text: SECRET }],
      usage: { input_tokens: 1, output_tokens: output },
    },
  })
const out = (row?: { readonly tokens: ReadonlyArray<{ readonly output: number }> }) =>
  row?.tokens.map((t) => t.output).reduce((a, b) => a + b, 0)
const HELPERS = `${P}/one/subagents`
/** The first line of a session of codex, and one reply. */
const codexOf = (id: string, meta: object, output: number, name = `r-${id}`): Files => ({
  [`${DAY}/rollout-2026-01-02T03-04-05-${id}.jsonl`]: [
    { type: "session_meta", timestamp: at(0), payload: { id, cwd: "/srv/shop", source: "cli", ...meta } },
    {
      ...{ type: "token_usage_record", timestamp: at(1) },
      payload: { response_id: name, model: "model-c", usage: { input_tokens: 1, output_tokens: output } },
    },
  ]
    .map(json)
    .join(""),
})

describe("a helper with a file of its own", () => {
  it("adds its tokens to its session, and changes nothing else of it", async () => {
    const w = world(TWO)
    await w.look()
    const before = w.row("one")!
    write(w.home, {
      [`${HELPERS}/agent-1.jsonl`]: typed("one", 50) + reply("h-1", 100) + reply("h-2", 7, "model-b"),
      [`${HELPERS}/more/run/agent-2.jsonl`]: reply("h-3", 1000, "model-b"),
    })
    expect(await w.look()).toMatchObject({ files: 4, indexed: 4, helpers: 2, alone: 0, why: null })
    const tokens = { input: 2, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0 }
    expect(w.rows()).toHaveLength(2)
    expect(w.row("one")).toEqual({
      ...{ ...before, helpers: 2, replies: 4 },
      tokens: [
        { model: "model-a", ...tokens, output: 110 },
        { model: "model-b", ...tokens, output: 1007 },
      ],
    })
    // Nor is anything else of it kept in the file, but for its times.
    const db = new DatabaseSync(dbPath(w.p, "sessions.db"), { readOnly: true })
    const kept = "SELECT folder, branch, startedAt, lastAt, asked, last, startedBy FROM file WHERE isHelper = 1"
    const nothing = { folder: null, branch: null, asked: 0, last: null, startedBy: null }
    expect(db.prepare(kept).all()).toEqual(
      [50, 2].map(() => ({ ...nothing, startedAt: expect.any(Number), lastAt: expect.any(Number) })),
    )
    db.close()
    // It grew, and then it went away.
    appendFileSync(join(w.home, `${HELPERS}/agent-1.jsonl`), reply("h-4", 20_000))
    await w.look()
    expect(out(w.row("one"))).toBe(21_117)
    rmSync(join(w.home, HELPERS), { recursive: true })
    expect(await w.look()).toMatchObject({ files: 2, helpers: 0 })
    expect(w.row("one")).toEqual(before)
    w.store.close()
  })
  it("is opened by the same rules as a session", async () => {
    const w = world({ ...TWO, [`${HELPERS}/agent-1.jsonl`]: reply("h-1", 1), "away/agent-2.jsonl": reply("h-2", 1) })
    symlinkSync(join(w.home, "away/agent-2.jsonl"), join(w.home, `${HELPERS}/agent-2.jsonl`))
    symlinkSync(join(w.home, "away"), join(w.home, `${HELPERS}/more`))
    mkdirSync(join(w.home, `${P}/two`))
    symlinkSync(join(w.home, "away"), join(w.home, `${P}/two/subagents`))
    const openFile = (async (path: string, flags: number) => {
      if (path.endsWith("agent-1.jsonl")) renameSync(join(w.home, "away/agent-2.jsonl"), path)
      return open(path, flags)
    }) as unknown as typeof open
    const why = "a session can't be read: it is another file now"
    expect(await w.look({}, { openFile })).toMatchObject({ files: 3, indexed: 2, helpers: 0, why })
    w.store.close()
  })
  it("is counted and added to nobody when its session isn't here", async () => {
    const w = world({ [`${P}/one.jsonl`]: said("one", 2), [`${P}/gone/subagents/agent-1.jsonl`]: reply("h-1", 100) })
    expect(await w.look()).toMatchObject({ files: 2, indexed: 2, helpers: 1, alone: 1 })
    expect(w.rows()).toMatchObject([{ id: "one", helpers: 0, tokens: [{ output: 10 }] }])
    w.store.close()
  })
  it("can be a session file of codex, also one that helps a helper", async () => {
    const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => CODEX.replace(/c$/, x)) as [string, string, string, string]
    const w = world({
      ...{ ...codexOf(a, {}, 1), ...codexOf(b, { thread_source: "subagent", parent_thread_id: a }, 20) },
      ...codexOf(c, { thread_source: "subagent", parent_thread_id: b }, 300),
      ...codexOf(d, { source: { subagent: "review" } }, 4000),
    })
    expect(await w.look()).toMatchObject({ files: 4, indexed: 4, helpers: 3, alone: 1 })
    expect(w.rows()).toMatchObject([{ id: a, helpers: 2, asked: 0, last: null, startedBy: "person" }])
    expect(out(w.row(a))).toBe(321)
    w.store.close()
  })
  it("is held to a limit, and the newest are kept", async () => {
    const w = world({
      ...TWO,
      [`${HELPERS}/agent-1.jsonl`]: reply("h-1", 1),
      [`${HELPERS}/agent-2.jsonl`]: reply("h-2", 20),
    })
    for (const [i, s] of [2000, 3000].entries()) utimesSync(join(w.home, `${HELPERS}/agent-${i + 1}.jsonl`), s, s)
    const why = "there are over 1 helpers, and the newest of them are kept"
    expect(await w.look({ helpers: 1 })).toMatchObject({ files: 4, indexed: 3, helpers: 1, why })
    expect(out(w.row("one"))).toBe(30)
    w.store.close()
  })
})

/** As a file looks that was written anew: no version, no tokens, and the time of the writing. */
const anew = (id: string, s: number): string =>
  ["user", "assistant"]
    .map((type, i) =>
      json({
        ...{ type, sessionId: id, cwd: "/srv/shop/web", isSidechain: false, userType: "external" },
        ...{ timestamp: new Date(Date.parse(at(s)) + i).toISOString(), message: { role: type, content: SECRET } },
      }),
    )
    .join("")
const by = (id: string, output: number, model: string, s: number): string =>
  reply(id, output, model).replace(at(3), at(s))
const ms = (s: number): number => Date.parse(at(s))
const timesOf = (r?: Session) => r && [r.startedAt, r.lastAt, r.timesFrom]

describe("a session with no time of its own", () => {
  const ANEW: Files = {
    ...TWO,
    [`${P}/new.jsonl`]: anew("new", 900),
    [`${P}/new/subagents/agent-1.jsonl`]: typed("new", 40) + by("h-1", 100, "model-a", 45),
    [`${P}/new/subagents/run/agent-2.jsonl`]: by("h-2", 7, "model-b", 30) + by("h-3", 7, "model-b", 60),
  }
  it("has the first and the last time of its helpers, says so, and guesses nothing else", async () => {
    const w = world(ANEW)
    await w.look()
    const row = w.row("new")
    expect(timesOf(row)).toEqual([ms(30), ms(60), "helpers"])
    expect(row).toMatchObject({ asked: 0, last: null, startedBy: null, folder: null, replies: 3, helpers: 2 })
    // It stands where these times put it, also when not all are shown.
    expect(w.rows().map((r) => r.id)).toEqual(["new", "one", CODEX])
    expect(readSessions(w.p, 1).orThrow()).toMatchObject({ all: 3, sessions: [{ id: "new" }] })
    // The first time stays when only what is new of a helper is read.
    appendFileSync(join(w.home, `${P}/new/subagents/run/agent-2.jsonl`), by("h-4", 1, "model-b", 80))
    await w.look()
    expect(timesOf(w.row("new"))).toEqual([ms(30), ms(80), "helpers"])
    // Once it goes on, its own time counts, and only that.
    appendFileSync(join(w.home, `${P}/new.jsonl`), typed("new", 70))
    await w.look()
    expect(timesOf(w.row("new"))).toEqual([ms(70), ms(70), undefined])
    expect(w.row("new")).not.toHaveProperty("timesFrom")
    w.store.close()
  })
  it("still has none when no helper has one, and then it stands last", async () => {
    const w = world({
      ...ANEW,
      [`${P}/a.jsonl`]: anew("a", 900),
      [`${P}/b.jsonl`]: anew("b", 900),
      [`${P}/b/subagents/agent-3.jsonl`]: anew("b", 950),
    })
    await w.look()
    const nones = w.rows().slice(3)
    expect(nones.map((r) => r.id).toSorted()).toEqual(["a", "b"])
    expect(nones.map((r) => [...timesOf(r)!, "timesFrom" in r])).toEqual([
      [null, null, undefined, false],
      [null, null, undefined, false],
    ])
    // The helpers went away.
    rmSync(join(w.home, `${P}/new`), { recursive: true })
    await w.look()
    expect(w.rows().filter((r) => r.lastAt === null)).toHaveLength(3)
    w.store.close()
  })
  it("takes no time of a helper whose session has its own, be it earlier or later", async () => {
    const w = world({
      ...TWO,
      [`${HELPERS}/agent-1.jsonl`]: by("h-1", 1, "model-a", -100),
      [`${HELPERS}/agent-2.jsonl`]: by("h-2", 1, "model-a", 500),
    })
    await w.look()
    expect(timesOf(w.row("one"))).toEqual([ms(1), ms(2), undefined])
    w.store.close()
  })
  it("has the time of a helper of a helper too", async () => {
    const [a, b, c] = ["a", "b", "c"].map((x) => CODEX.replace(/c$/, x)) as [string, string, string]
    const untimed = Object.fromEntries(
      Object.entries(codexOf(a, {}, 1)).map(([f, text]) => [f, text.replaceAll(/"timestamp":"[^"]*",/g, "")]),
    )
    const later = { type: "response_item", timestamp: at(300), payload: { type: "function_call" } }
    const last = codexOf(c, { thread_source: "subagent", parent_thread_id: b }, 300)
    const w = world({
      ...{ ...untimed, ...codexOf(b, { thread_source: "subagent", parent_thread_id: a }, 20) },
      ...Object.fromEntries(Object.entries(last).map(([f, text]) => [f, text + json(later)])),
    })
    await w.look()
    expect(timesOf(w.row(a))).toEqual([ms(0), ms(300), "helpers"])
    w.store.close()
  })
  it("gets these after an update, since all is read once more", async () => {
    const w = world(ANEW)
    await w.look()
    w.store.close()
    const db = new DatabaseSync(dbPath(w.p, "sessions.db"))
    // As 0.8.0 leaves it.
    db.exec("UPDATE file SET reader = 4; UPDATE file SET startedAt = NULL, lastAt = NULL WHERE isHelper = 1")
    db.close()
    const store = openSessions(w.p, w.warn).orThrow()
    expect(store.count().indexed).toBe(0)
    await w.look({}, { store })
    expect(timesOf(w.row("new"))).toEqual([ms(30), ms(60), "helpers"])
    store.close()
  })
})

describe("a reply that stands in more than one file", () => {
  const ONE = reply("m-1", 1) + reply("m-2", 20)
  const pathOf = (w: { readonly home: string }, id: string) => join(w.home, `${P}/${id}.jsonl`)
  /** Each is made a moment after the one before it. */
  const made = async (files: ReadonlyArray<readonly [string, string]>) => {
    const w = world({})
    for (const [id, text] of files) {
      write(w.home, { [`${P}/${id}.jsonl`]: text })
      await wait(15)
    }
    return w
  }
  const of = (id: string, text: string): string => text.replaceAll('"sessionId":"one"', `"sessionId":"${id}"`)
  const outs = (w: ReturnType<typeof world>) => ["one", "two", "three"].map((id) => out(w.row(id)))
  const COPIES = [
    ["one", ONE + reply("m-3", 300)],
    ["two", of("two", ONE + reply("m-4", 4000))],
    ["three", of("three", ONE + reply("m-4", 4000) + reply("m-5", 50_000))],
  ] as const

  it("counts in the file that was made first, whichever is read first", async () => {
    const w = await made(COPIES)
    // The newest is read first, so each older one takes its replies from the one before.
    expect(await w.look()).toMatchObject({ indexed: 3, isMore: false, why: null })
    expect(outs(w)).toEqual([321, 4000, 50_000])
    expect(await w.look()).toMatchObject({ indexed: 3 })
    expect(w.names()).toEqual([])
    w.store.close()
    const other = await made(COPIES)
    for (const [i, id] of ["three", "two", "one"].entries()) utimesSync(pathOf(other, id), 4e9 + i, 4e9 + i)
    await other.look()
    expect(other.names()).toHaveLength(3)
    expect(outs(other)).toEqual([321, 4000, 50_000])
    other.store.close()
  })
  it("counts once also when each look reads only a little", async () => {
    const w = await made(COPIES)
    let looks = 0
    while ((await w.look({ bytes: 1, block: 50 })).isMore) expect(looks++).toBeLessThan(50)
    expect(looks).toBeGreaterThan(5)
    expect(outs(w)).toEqual([321, 4000, 50_000])
    w.store.close()
  })
  it("counts in the next one when the first is gone or was written anew", async () => {
    const w = await made(COPIES)
    await w.look()
    writeFileSync(pathOf(w, "one"), reply("m-9", 7) + " ".repeat(2000))
    await w.look()
    expect(outs(w)).toEqual([7, 4021, 50_000])
    unlinkSync(pathOf(w, "two"))
    await w.look()
    expect(outs(w)).toEqual([7, undefined, 54_021])
    w.store.close()
  })
  it("counts once in the same file, also far apart and after another look", async () => {
    const many = Array.from({ length: 9 }, (_, i) => reply(`n-${i}`, 1)).join("")
    const w = await made([["one", ONE + many + reply("m-1", 1)]])
    await w.look()
    expect(out(w.row("one"))).toBe(30)
    appendFileSync(pathOf(w, "one"), reply("m-2", 20) + reply("m-6", 100))
    await w.look()
    expect(out(w.row("one"))).toBe(130)
    w.store.close()
  })
  it("counts once for a helper, and for codex, and is another for each program", async () => {
    const [a, b] = [CODEX.replace(/c$/, "a"), CODEX.replace(/c$/, "b")]
    const w = world({ [`${P}/one.jsonl`]: ONE, ...codexOf(a, {}, 500, "m-1") })
    await wait(15)
    write(w.home, { [`${HELPERS}/agent-1.jsonl`]: ONE, ...codexOf(b, { forked_from_id: a }, 500, "m-1") })
    await w.look()
    expect([out(w.row("one")), out(w.row(a)), out(w.row(b))]).toEqual([21, 500, 0])
    w.store.close()
  })
  it("is let go with the files that changed longest ago when there are too many, and then counts again", async () => {
    const w = await made([COPIES[0]])
    utimesSync(pathOf(w, "one"), 1000, 1000)
    write(w.home, { [`${P}/other.jsonl`]: of("other", reply("o-1", 5)) })
    expect(await w.look({ replies: 3 })).toMatchObject({ letGo: 1, indexed: 2, why: null })
    await wait(15)
    write(w.home, { [`${P}/two.jsonl`]: COPIES[1][1] })
    await w.look()
    expect(outs(w).slice(0, 2)).toEqual([321, 4021])
    const rows = new DatabaseSync(dbPath(w.p, "sessions.db"), { readOnly: true })
    expect(rows.prepare("SELECT sum(replies) AS n, (SELECT count(*) FROM reply) AS held FROM file").get()).toEqual({
      ...{ n: 4, held: 4 },
    })
    rows.close()
    w.store.close()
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
    expect(await w.look({ bytes: 1 })).toMatchObject({ files: 3, indexed: 1, why: SOON, isMore: true })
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
    const { look, over } = w.ask({ block: 400 }, { mayGoOn: () => (w.opened[0]?.from.length ?? 0) < 4 })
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

describe("the log of sessions.db", () => {
  const LOG = 200_000
  const logOf = (w: { readonly p: Places }) => statSync(`${dbPath(w.p, "sessions.db")}-wal`).size
  const more = (w: { readonly home: string }, i: number) =>
    appendFileSync(join(w.home, `${P}/one.jsonl`), typed("one", i) + said("one", i))

  it("is cut back when it is over its limit", async () => {
    const w = world(TWO, undefined, LOG)
    const sizes: Array<number> = []
    for (let i = 10; i < 60; i++) {
      more(w, i)
      expect(await w.look()).toMatchObject({ why: null })
      sizes.push(logOf(w))
    }
    // One look can write a little past it.
    expect(Math.max(...sizes)).toBeLessThan(LOG * 1.5)
    expect(sizes.some((size, i) => i > 0 && size < sizes[i - 1]!)).toBe(true)
    expect(w.row("one")?.asked).toBe(51)
    w.store.close()
  })
  it("does not grow on while another program holds the database in a read, and the index goes on after that", async () => {
    const w = world(TWO, undefined, LOG)
    await w.look()
    const other = new DatabaseSync(dbPath(w.p, "sessions.db"), { readOnly: true })
    other.exec("BEGIN")
    other.prepare("SELECT count(*) FROM file").get()
    const why = "sessions.db: another program holds it open, so nothing is written until it lets go"
    let i = 10
    for (let isHeld = false; !isHeld && i < 99; i++) {
      more(w, i)
      isHeld = (await w.look()).why === why
    }
    const size = logOf(w)
    expect(size).toBeLessThan(LOG * 1.5)
    more(w, i)
    expect(await w.look()).toMatchObject({ why, isMore: false })
    expect(logOf(w)).toBe(size)
    other.exec("COMMIT")
    other.close()
    expect(await w.look()).toMatchObject({ why: null, indexed: 2 })
    expect(logOf(w)).toBeLessThan(LOG)
    expect(w.row("one")?.asked).toBe(i - 10 + 2)
    w.store.close()
  })
})

const ON = { sessionIndex: true }
const WITH_HELPERS: Files = {
  [`${HELPERS}/agent-1.jsonl`]: reply("h-1", 100),
  [`${P}/gone/subagents/agent-2.jsonl`]: reply("h-2", 7),
}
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
      "index     on, files read: 3 of 3, lines passed over: 0 too long and 1 no good",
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
  it("shows how many helpers there are, and which have no session", async () => {
    const w = await node({ ...RECENT, ...WITH_HELPERS }, ON)
    const n = w.open({ indexMs: 0 })
    await until(n, () => expect(statusIn(w.p).sessionIndex).toMatchObject({ files: 4, indexed: 4 }))
    expect((await call(w.p, "status")).out).toContain(
      "index     on, files read: 4 of 4, 2 of helpers, 1 of these with no session here\n",
    )
    expect((await call(w.p, "sessions")).out).toMatch(/1 request +1 helper +the agent spoke last +110 tokens out/)
    await n.close()
  })
  it("shows that a time is that of a helper", async () => {
    const files = { [`${P}/new.jsonl`]: anew("new", 900), [`${P}/new/subagents/agent-1.jsonl`]: reply("h-1", 100) }
    const w = await node(files, ON)
    const n = w.open({ indexMs: 0 })
    await until(n, () => expect(statusIn(w.p).sessionIndex).toMatchObject({ files: 2, indexed: 2 }))
    const { out: shown } = await call(w.p, "sessions")
    expect(shown).toMatch(/0 requests +1 helper +a helper was active last +100 tokens out/)
    expect(shown).not.toContain("no time")
    const all = JSON.parse((await call(w.p, "sessions", "--json")).out) as object
    expect(all).toMatchObject({ sessions: [{ id: "new", lastAt: ms(3), timesFrom: "helpers" }] })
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
    const AGY = ".gemini/antigravity-cli/brain/agy/.system_generated/logs/transcript.jsonl"
    const sent = async (more: object, others: Files = {}) => {
      const w = await node({ ...RECENT, ...WITH_HELPERS, ...others }, more)
      const all = Object.keys(others).length + 2
      const n = openNode({
        ...{ places: w.p, systemDirs: [], processes: noProcesses(), now: () => NOW },
        read: (host) => Promise.resolve({ ...reading(host), at: NOW }),
        limits: { tellMs: 0, firstLookMs: 0, clonesMs: 0, indexMs: 0 },
      })
      // All is looked at before anything is told, or what the first request has in it would be a matter of time.
      w.hub.answer = (_, res) => res.writeHead(500).end()
      await until(n, () => {
        expect(statusIn(w.p).inventory?.agentSessions?.here).toBe(2)
        expect(hasSystem(w.p)).toBe(true)
        expect(existsSync(dbIn(w.p)) && readSessions(w.p, 9).exists((l) => l.all === all)).toBe("sessionIndex" in more)
      })
      w.hub.answer = null
      await until(n, () => expect(w.hub.histories.some((h) => h.counts?.rows.some((r) => r.total === 1))).toBe(true))
      await someSyncs(n)
      await n.close()
      // The name of a history is a made-up one, and how many requests there are is a matter of time.
      const bodies = w.hub.histories.map((h) => JSON.stringify({ ...h, epoch: "" }))
      return { bodies: new Set(bodies), syncs: new Set(w.hub.seen.map((s) => JSON.stringify(s))) }
    }
    const off = await sent({})
    // The hub is not told how many sessions of antigravity there are either.
    const line = json({ step_index: 0, type: "USER_INPUT", created_at: at(0), content: SECRET })
    for (const on of [await sent(ON), await sent(ON, { [AGY]: line })]) {
      expect(on.syncs).toEqual(off.syncs)
      expect([...on.bodies].toSorted()).toEqual([...off.bodies].toSorted())
      for (const body of [...on.bodies, ...on.syncs])
        for (const word of [SECRET, "/srv", "model-a", CODEX, "sessionIndex", "antigravity"])
          expect(body).not.toContain(word)
    }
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
