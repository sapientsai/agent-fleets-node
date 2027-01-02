/** The sessions that the hub is told of: which rows there are, what is in them and what never is, and how they are told. */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  type HistoryRequest,
  MOST_BODY_BYTES,
  MOST_SESSION_BYTES,
  MOST_SESSION_ROWS,
  type SessionRow,
  sessionRowIn,
  sessionsIn,
} from "../src/contract"
import { dbPath } from "../src/database"
import type { Places } from "../src/files"
import { localIn, type Project } from "../src/local"
import { type NodeStatus, openNode, statusPath } from "../src/node"
import { openSessions, readTellable, type Session, type Sessions } from "../src/session-db"
import { INDEX_LIMITS, lookIntoSessions } from "../src/session-index"
import type { SessionsToTell } from "../src/session-telling"
import { tellable } from "../src/session-told"
import { openTelling } from "../src/telling"
import {
  call,
  CREDENTIAL,
  type FakeHub,
  fakeHub,
  HOST_NAME,
  noProcesses,
  PATIENT,
  places,
  put,
  reading,
} from "./fixture"
import { type Files, hasSystem, homeWith, node, someSyncs, until, write } from "./home"

const opened: Array<{ readonly close: () => unknown }> = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await Promise.all(opened.splice(0).map((o) => o.close()))
})

const SECRET = "hush-hush"
const NOW = Date.parse("2026-01-02T12:00:00Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const SHOP: Project = { name: "shop", path: "/srv/shop" }
const TOKENS = { model: "m", input: 1, output: 2, cacheRead: 3, cacheWrite5m: 4, cacheWrite1h: 5, cacheWrite: 6 }
const session = (more: Partial<Session> = {}): Session => ({
  ...{ agent: "claude", id: "one", folder: "/srv/shop/web", branch: "branch-1", clone: "/srv/shop", helpers: 1 },
  ...{ startedAt: 1, lastAt: 2, asked: 3, last: "said", startedBy: "person", replies: 4, tokens: [TOKENS] },
  ...{ tooLong: 7, broken: 8, ...more },
})
const rowsOf = (sessions: ReadonlyArray<Session>, projects: ReadonlyArray<Project> = []) =>
  tellable(sessions, projects).rows
const nameFor = (folder: string | null, ...projects: ReadonlyArray<Project>) =>
  rowsOf([session({ folder })], projects)[0]?.project

describe("a row for the hub", () => {
  it("has these keys and no other. One more must be thought about, and then goes in this list and in the docs", () => {
    // Something that the index has later must not be told by itself.
    const later = { ...session(), title: SECRET, tokens: [{ ...TOKENS, prompt: SECRET }] } as Session
    const [row] = rowsOf([later], [SHOP])
    expect(row).toEqual({
      ...{ agent: "claude", id: "one", startedAt: 1, lastAt: 2, last: "said", startedBy: "person" },
      ...{ asked: 3, replies: 4, helpers: 1, tokens: [TOKENS], project: "shop" },
    })
    expect(sessionRowIn({ seq: 1, ...row }).orThrow()).toEqual({ seq: 1, ...row })
  })
  it("says when its times are those of its helpers, and has no key for it otherwise", () => {
    const [row] = rowsOf([session({ asked: 0, last: null, startedBy: null, timesFrom: "helpers" })])
    expect(row).toEqual({
      ...{ agent: "claude", id: "one", startedAt: 1, lastAt: 2, last: null, startedBy: null },
      ...{ asked: 0, replies: 4, helpers: 1, tokens: [TOKENS], timesFrom: "helpers" },
    })
    expect(rowsOf([session()])[0]).not.toHaveProperty("timesFrom")
  })
  it("has the name of the nearest folder above that the owner listed, and no key for it otherwise", () => {
    const web: Project = { name: "web", path: "/srv/shop/web" }
    expect(nameFor("/srv/shop", SHOP)).toBe("shop")
    expect(nameFor("/srv/shop/a/b/c", SHOP, web)).toBe("shop")
    for (const order of [
      [SHOP, web],
      [web, SHOP],
    ])
      expect(nameFor("/srv/shop/web/src", ...order)).toBe("web")
    expect(nameFor("/anything", { name: "all", path: "/" })).toBe("all")
    for (const folder of ["/srv/shop-2", "/srv", "/", "/srv/shop/../bakery", "srv/shop", null])
      expect(rowsOf([session({ folder })], [SHOP])[0]).not.toHaveProperty("project")
    expect(rowsOf([session()])[0]).not.toHaveProperty("project")
  })
  it("names no model by the path of its file, and keeps its tokens", () => {
    const of = (model: string | null) => ({ ...TOKENS, model })
    const tokens = [of("maker/a"), of("/srv/models/b.gguf"), of(null), of("file:///srv/c")]
    const [row] = rowsOf([session({ tokens })])
    expect(row?.tokens).toEqual([
      of("maker/a"),
      { model: null, input: 3, output: 6, cacheRead: 9, cacheWrite5m: 12, cacheWrite1h: 15, cacheWrite: 18 },
    ])
  })
  it("is not there without a time or a good id, and only for the one that was active last of two with one id", () => {
    const { rows, leftOut } = tellable(
      [
        ...[session({ lastAt: 9, asked: 9 }), session({ agent: "codex", lastAt: 8 }), session({ lastAt: 7 })],
        ...[
          session({ id: null }),
          session({ id: `${SECRET}/x` }),
          session({ id: "two", startedAt: null, lastAt: null }),
        ],
      ],
      [],
    )
    expect(rows.map((r) => [r.agent, r.id, r.asked])).toEqual([
      ["claude", "one", 9],
      ["codex", "one", 3],
    ])
    expect(leftOut).toEqual({ noTime: 1, sameId: 1, odd: 2 })
  })
})

describe("tellSessions and projects in local.json", () => {
  const local = (more: object) => localIn({ localVersion: 1, ...more })
  const projects = (v: unknown) => {
    const { projects: good, projectFaults } = local({ projects: v }).orThrow()
    return [good, projectFaults]
  }
  it("are off and none, and a wrong word for the first is refused", () => {
    expect(local({}).orThrow()).toMatchObject({ tellSessions: false, projects: [], projectFaults: [], unknown: [] })
    expect(local({ tellSessions: true }).orThrow()).toMatchObject({ tellSessions: true, unknown: [] })
    for (const no of ["yes", 1, null])
      expect(local({ tellSessions: no }).swap().orThrow().message).toBe("tellSessions must be true or false")
  })
  it("name a project by a plain name and a full path, and a bad one names nothing and costs the others nothing", () => {
    const name = "its name must be 1 to 63 small letters, digits and dashes"
    const path = "its path is not a full path"
    expect(
      projects([
        SHOP,
        ...[
          { name: "Shop", path: "/a" },
          { name: "a b", path: "/a" },
          { name: "a".repeat(64), path: "/a" },
        ],
        ...[
          { name: "b", path: "srv" },
          { name: "b", path: "/a\u001b[2J" },
          { name: "b", path: 1 },
        ],
        ...[{ name: "b" }, "/a", null, { name: "other", path: "/srv/x/../shop/" }],
        { name: "shop", path: "/srv/more/" },
      ]),
    ).toEqual([
      [SHOP, { name: "shop", path: "/srv/more" }],
      [
        ...[1, 2, 3].map((i) => `projects[${i}]: ${name}`),
        ...[4, 5, 6].map((i) => `projects[${i}]: ${path}`),
        ...[7, 8, 9].map((i) => `projects[${i}]: it needs a name and a path`),
        "projects[10]: another one has the same path",
      ],
    ])
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `p-${i}`, path: `/srv/${i}` }))
    expect(projects(many(32))).toEqual([many(32), []])
    for (const no of [many(33), "x", null, {}])
      expect(projects(no)).toEqual([[], ["projects: it is not a list of at most 32 projects"]])
  })
})

const at = (s: number) => new Date(NOW - HOUR + s * 1000).toISOString()
const P = ".claude/projects/-srv-shop"
const LINE = { version: "2", entrypoint: "cli", cwd: "/srv/shop/web", gitBranch: "branch-1", isSidechain: false }
const typed = (id: string, s: number, more: object = {}): string =>
  `${JSON.stringify({
    ...{ ...LINE, type: "user", sessionId: id, timestamp: at(s), origin: { kind: "human" } },
    ...{ message: { content: SECRET }, ...more },
  })}\n`
const reply = (id: string, s: number, name = `m-${id}-${s}`): string =>
  `${JSON.stringify({
    ...{ ...LINE, type: "assistant", sessionId: id, timestamp: at(s) },
    message: {
      ...{ id: name, model: "model-a", content: [{ type: "text", text: SECRET }] },
      usage: { input_tokens: 1, output_tokens: 10 },
    },
  })}\n`
const fileOf = (id: string) => `${P}/${id}.jsonl`
const FILES: Files = {
  [fileOf("one")]: typed("one", 1) + reply("one", 2),
  [fileOf("two")]: typed("two", 3, { cwd: "/srv/bakery" }),
  [fileOf("old")]: typed("old", 0, { timestamp: "no time" }),
}

/** The index of a made-up home, and its rows as the node would number them. */
const indexOf = (files: Files) => {
  const home = homeWith(files)
  const p = places()
  const open = () => openSessions(p, () => undefined).orThrow()
  const look = (store: Sessions) =>
    lookIntoSessions({
      ...{ at: NOW, home, store, clones: Option([]), mayGoOn: () => true, stop: new AbortController().signal },
    }).look
  const told = (store: Sessions, from = 0) => store.after(from, 1000).map((r) => [r.seq, r.id])
  return { home, p, open, look, told }
}

describe("the numbers of the rows", () => {
  it("are given to new ones with the last active first, and a new one only to a row that is another than before", async () => {
    const w = indexOf(FILES)
    const store = w.open()
    expect([store.last(), store.after(0, 9)]).toEqual([0, []])
    await w.look(store)
    expect(store.number([]).orThrow()).toEqual({ noTime: 1, sameId: 0, odd: 0 })
    expect(w.told(store)).toEqual([
      [1, "two"],
      [2, "one"],
    ])
    expect(store.number([]).isRight()).toBe(true)
    expect([store.last(), store.countTold(1), store.countTold(0)]).toEqual([
      2,
      { kept: 1, waiting: 1 },
      { kept: 0, waiting: 2 },
    ])
    // A helper's tokens are in the row of its session, so that is another one too.
    write(w.home, { [`${P}/two/subagents/agent-1.jsonl`]: reply("two", 9) })
    await w.look(store)
    store.number([]).orThrow()
    expect(w.told(store)).toEqual([
      [2, "one"],
      [3, "two"],
    ])
    expect(store.after(2, 9)).toMatchObject([{ id: "two", helpers: 1, replies: 1, tokens: [{ output: 10 }] }])
    expect(store.after(0, 1)).toMatchObject([{ seq: 2 }])
    store.close()
  })
  it("are for a session with no time too, once a helper of it has one, and the others stay out", async () => {
    const w = indexOf({ ...FILES, [fileOf("lost")]: typed("lost", 0, { timestamp: "no time" }) })
    const store = w.open()
    await w.look(store)
    expect(store.number([]).orThrow()).toEqual({ noTime: 2, sameId: 0, odd: 0 })
    write(w.home, { [`${P}/old/subagents/agent-1.jsonl`]: reply("old", 5) + reply("old", 9) })
    await w.look(store)
    expect(store.number([]).orThrow()).toEqual({ noTime: 1, sameId: 0, odd: 0 })
    const [row, ...more] = store.after(2, 9)
    expect(more).toEqual([])
    expect(row).toMatchObject({ seq: 3, id: "old", startedAt: Date.parse(at(5)), lastAt: Date.parse(at(9)) })
    expect(row).toMatchObject({ helpers: 1, replies: 2, tokens: [{ output: 20 }], timesFrom: "helpers" })
    expect(store.number([]).isRight()).toBe(true)
    expect(store.last()).toBe(3)
    store.close()
  })
  it("have no number of replies when a helper's are not known, and not the sum of the others", async () => {
    const line = (o: object) => `${JSON.stringify({ timestamp: at(1), ...o })}\n`
    const meta = (id: string, more: object) => line({ type: "session_meta", payload: { id, cwd: "/srv", ...more } })
    const usage = { input_tokens: 5, output_tokens: 5 }
    const info = { total_token_usage: usage, last_token_usage: usage }
    const DIR = ".codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05"
    const w = indexOf({
      [`${DIR}-a.jsonl`]:
        meta("c-a", { source: "cli" }) + line({ type: "token_usage_record", payload: { response_id: "r-1", usage } }),
      [`${DIR}-b.jsonl`]:
        meta("c-b", { thread_source: "subagent", session_id: "c-a" }) +
        line({ type: "event_msg", payload: { type: "token_count", info } }),
    })
    const store = w.open()
    await w.look(store)
    store.number([]).orThrow()
    expect(store.after(0, 9)).toMatchObject([{ id: "c-a", helpers: 1, replies: null, tokens: [{ output: 10 }] }])
    store.close()
  })
  it("are new for a project that is listed and for one that no longer is, and only for its own sessions", async () => {
    const w = indexOf(FILES)
    const store = w.open()
    await w.look(store)
    store.number([]).orThrow()
    store.number([SHOP]).orThrow()
    expect(store.after(2, 9)).toMatchObject([{ seq: 3, id: "one", project: "shop" }])
    store.number([]).orThrow()
    expect(w.told(store)).toEqual([
      [1, "two"],
      [4, "one"],
    ])
    expect(JSON.stringify(store.after(0, 9))).not.toContain("shop")
    store.close()
  })
  it("go with a session that goes, and never come again. The epoch is that of the file", async () => {
    const w = indexOf(FILES)
    const first = w.open()
    await w.look(first)
    first.number([]).orThrow()
    rmSync(join(w.home, fileOf("one")))
    await w.look(first)
    first.number([]).orThrow()
    expect(w.told(first)).toEqual([[1, "two"]])
    write(w.home, { [fileOf("one")]: FILES[fileOf("one")]! })
    await w.look(first)
    first.number([]).orThrow()
    first.close()
    const again = w.open()
    expect([again.epoch, again.last(), w.told(again)]).toEqual([
      first.epoch,
      3,
      [
        [1, "two"],
        [3, "one"],
      ],
    ])
    again.close()
    writeFileSync(dbPath(w.p, "sessions.db"), "no database at all, but some other text")
    const other = w.open()
    expect(other.last()).toBe(0)
    expect(other.epoch).not.toBe(first.epoch)
    other.close()
  })
  it("stay when the lines are read in another way and the rows come out the same, also after an older version", async () => {
    const w = indexOf(FILES)
    const first = w.open()
    await w.look(first)
    first.number([]).orThrow()
    first.close()
    const db = new DatabaseSync(dbPath(w.p, "sessions.db"))
    // As 0.7.0 leaves it: it doesn't know the column, and has read all in its own way.
    db.exec("UPDATE file SET reader = 3, replied = NULL")
    db.close()
    const again = w.open()
    expect(again.count().indexed).toBe(0)
    await w.look(again)
    again.number([]).orThrow()
    expect([again.epoch, again.last()]).toEqual([first.epoch, 2])
    again.close()
  })
  it("are added to a file that 0.7.0 made, and until then there is nothing to show", async () => {
    const w = indexOf(FILES)
    w.open().close()
    const db = new DatabaseSync(dbPath(w.p, "sessions.db"))
    db.exec("DROP TABLE told; DROP TABLE teller; ALTER TABLE file DROP COLUMN replied")
    db.close()
    expect(readTellable(w.p, []).orThrow().rows).toEqual([])
    const store = w.open()
    await w.look(store)
    store.number([]).orThrow()
    expect(store.last()).toBe(2)
    store.close()
  })
  it("are not given when the file is full, and say so", async () => {
    const w = indexOf(FILES)
    const store = w.open()
    await w.look(store)
    store.close()
    const full = openSessions(w.p, () => undefined, 1).orThrow()
    expect(full.number([]).swap().orThrow().message).toBe("sessions.db is full")
    full.close()
  })
})

const EPOCH = "7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27"
const OURS = "3b9d1f62-84a7-4c05-b2de-6f10c9a8e743"
const rowAt = (seq: number, id = `s-${seq}`): SessionRow => ({
  ...{ seq, agent: "claude", id, startedAt: 1, lastAt: seq, last: "said", startedBy: "person" },
  ...{ asked: 1, replies: 1, helpers: 0, tokens: [] },
})
const rowsIn = (r: HistoryRequest): ReadonlyArray<SessionRow> | null =>
  r.sessions === undefined ? null : (sessionsIn(r.sessions).orThrow().rows as ReadonlyArray<SessionRow>)
const seqsIn = (all: ReadonlyArray<HistoryRequest>) => all.map((r) => rowsIn(r)?.map((s) => s.seq) ?? null)
/** The telling alone, with rows that a test makes. */
const telling = async (count: number) => {
  const hub = await fakeHub()
  const index = { epoch: OURS, rows: Array.from({ length: count }, (_, i) => rowAt(i + 1)), last: count, isOn: true }
  const samples: Array<{ seq: number }> = []
  const ours = (): SessionsToTell => ({
    ...{ epoch: index.epoch, last: () => index.last },
    after: (seq, most) => index.rows.filter((r) => r.seq > seq).slice(0, most),
  })
  const history = {
    ...{ epoch: EPOCH, take: () => undefined, close: () => undefined },
    ...{ state: () => ({ kept: 0, off: undefined as never }) },
    after: (seq: number) =>
      samples
        .filter((s) => s.seq > seq)
        .map((s) => ({ ...s, at: 1, cpu: null, ram: null, disk: null, gpu: null, vram: null })),
  }
  const warn = vi.fn<(text: string) => void>()
  const t = openTelling({ tellMs: MINUTE, tellAgainMs: HOUR }, warn)
  opened.push(t)
  const config = { hub: hub.url, host: HOST_NAME, credential: CREDENTIAL }
  const clock = { now: 1_000_000 }
  vi.spyOn(performance, "now").mockImplementation(() => clock.now)
  const start = (laterMs = 0, to = config) => {
    clock.now += laterMs
    t.go(to, history, {
      ...{ changes: () => Option<never>(undefined), counts: () => Option<never>(undefined) },
      sessions: () => Option(index.isOn ? ours() : undefined),
    })
  }
  const go = async (laterMs = 0, to = config) => {
    const before = hub.histories.length
    start(laterMs, to)
    await t.settled()
    return hub.histories.slice(before)
  }
  return { hub, index, samples, t, warn, config, clock, start, go }
}
const answered = (r: HistoryRequest, sessions?: unknown) => ({
  ...{ historyVersion: 1, epoch: EPOCH, upTo: 0 },
  ...(sessions === undefined ? {} : { sessions }),
})

describe("telling the hub the sessions", () => {
  it("goes in requests of its own after the rest: first how far the hub is, then so many at a time until it has all", async () => {
    const w = await telling(250)
    const said = await w.go()
    expect(seqsIn(said).map((s) => s && [s.length, s[0], s.at(-1)])).toEqual([
      null,
      [0, undefined, undefined],
      [MOST_SESSION_ROWS, 1, 100],
      [MOST_SESSION_ROWS, 101, 200],
      [50, 201, 250],
    ])
    expect(said[0]).not.toHaveProperty("sessions")
    for (const r of said.slice(1))
      expect(r).toMatchObject({ epoch: EPOCH, samples: [], inventory: null, heal: null, changes: null, counts: null })
    expect([w.hub.sessionRows.size, w.t.sessionsUpTo(OURS).orNull(), w.t.sessionsUpTo(EPOCH).isNone()]).toEqual([
      250,
      250,
      true,
    ])
    // With nothing new there is no request at all.
    expect(await w.go(MINUTE)).toEqual([])
    w.index.rows = [...w.index.rows.slice(1), rowAt(251, "s-1")]
    w.index.last = 251
    expect(seqsIn(await w.go(MINUTE))).toEqual([[251]])
    expect([w.hub.sessionRows.size, w.hub.sessionRows.get("claude/s-1")?.seq]).toEqual([250, 251])
  })
  it("asks a hub only once how far it is after a start, and tells another one all", async () => {
    const w = await telling(3)
    w.hub.sessionsUpTo.set(OURS, 2)
    expect(seqsIn(await w.go())).toEqual([null, [], [3]])
    const other = await fakeHub()
    w.start(0, { ...w.config, hub: other.url })
    await w.t.settled()
    expect(seqsIn(other.histories)).toEqual([null, [], [1, 2, 3]])
    // Back at the first, nothing is remembered of it.
    expect(seqsIn(await w.go())).toEqual([null, []])
  })
  it("tells a hub that was put back from a copy all that it lost, also when new rows come before that is known", async () => {
    const w = await telling(80)
    await w.go()
    // The copy has 50 of them.
    for (let seq = 51; seq <= 80; seq++) w.hub.sessionRows.delete(`claude/s-${seq}`)
    w.hub.sessionsUpTo.set(OURS, 50)
    const add = (seq: number) => {
      w.index.rows.push(rowAt(seq))
      w.index.last = seq
    }
    add(81)
    expect(w.hub.histories.at(-1)?.sessions).toMatchObject({ after: 0 })
    const [first] = await w.go(MINUTE)
    expect(first?.sessions).toMatchObject({ after: 80, rows: [{ seq: 81 }] })
    // It took none, and that is no fault.
    expect([w.hub.sessionRows.size, w.t.sessionsUpTo(OURS).orNull(), w.t.sessionsFault().isNone()]).toEqual([
      50,
      50,
      true,
    ])
    add(82)
    const [next, ...more] = await w.go(MINUTE)
    expect(next?.sessions).toMatchObject({ after: 50 })
    expect([seqsIn([next!])[0], more]).toEqual([Array.from({ length: 32 }, (_, i) => 51 + i), []])
    expect([w.hub.sessionRows.size, w.t.sessionsUpTo(OURS).orNull(), w.warn.mock.calls]).toEqual([82, 82, []])
  })
  it("tells all to a hub that lost everything, and also when the numbers have holes", async () => {
    const w = await telling(9)
    w.index.rows = [2, 5, 9].map((seq) => rowAt(seq))
    await w.go()
    w.hub.sessionsUpTo.clear()
    w.hub.sessionRows.clear()
    w.index.rows = [2, 9, 12].map((seq) => rowAt(seq))
    w.index.last = 12
    expect(seqsIn(await w.go(MINUTE))).toEqual([[12]])
    expect(w.hub.sessionRows.size).toBe(0)
    expect(seqsIn(await w.go(MINUTE))).toEqual([[2, 9, 12]])
    expect([...w.hub.sessionRows.values()].map((r) => r.seq)).toEqual([2, 9, 12])
  })
  it("tells all to a hub that first says another epoch or a number that was never given", async () => {
    for (const first of [
      { epoch: EPOCH, upTo: 2 },
      { epoch: OURS, upTo: 500 },
    ]) {
      const w = await telling(150)
      w.hub.onHistory = (r) => {
        if (rowsIn(r)?.length === 0) w.hub.onHistory = null
        return answered(r, first)
      }
      expect(seqsIn(await w.go()).map((s) => s && [s.length, s[0]])).toEqual([
        null,
        [0, undefined],
        [100, 1],
        [50, 101],
      ])
      expect(w.hub.sessionRows.size).toBe(150)
    }
  })
  it("doesn't go in a circle with a hub that always says another epoch", async () => {
    const w = await telling(150)
    w.hub.onHistory = (r) => answered(r, { epoch: EPOCH, upTo: 100 })
    expect(seqsIn(await w.go()).map((s) => s?.length)).toEqual([undefined, 0, 100])
    expect(w.t.sessionsFault().orNull()).toBe("the hub kept none of them")
    expect(await w.go(MINUTE)).toEqual([])
  })
  it("goes on after the last that was sent, and not after a higher number that the hub says", async () => {
    const w = await telling(150)
    const isFirst = { now: true }
    w.hub.onHistory = (r) => {
      if (r.sessions === undefined) return answered(r)
      const upTo = isFirst.now ? 0 : 1000
      isFirst.now = false
      return answered(r, { epoch: OURS, upTo })
    }
    expect(seqsIn(await w.go()).map((s) => s && [s[0], s.at(-1)])).toEqual([
      null,
      [undefined, undefined],
      [1, 100],
      [101, 150],
    ])
    expect(await w.go(MINUTE)).toEqual([])
  })
  it("waits an hour for a hub that says nothing of them, keeps none or refuses them, says so once, and tells it the rest", async () => {
    const bad: ReadonlyArray<readonly [string, (r: HistoryRequest) => unknown]> = [
      ["the hub doesn't take the sessions", (r) => answered(r)],
      ["the hub doesn't take the sessions", (r) => answered(r, "kept")],
      ["the hub doesn't take the sessions", (r) => answered(r, { epoch: "x", upTo: 1 })],
      ["the hub kept none of them", (r) => answered(r, { epoch: OURS, upTo: 0 })],
      ["the hub answered 413", () => 413],
      ["the hub's answer is about another history", (r) => ({ ...answered(r), epoch: OURS })],
    ]
    for (const [why, answer] of bad) {
      const w = await telling(1)
      w.hub.onHistory = (r) => (r.sessions === undefined ? answered(r) : answer(r))
      await w.go()
      expect([w.t.sessionsFault().orNull(), w.t.fault().isNone()]).toEqual([why, true])
      w.samples.push({ seq: 1 })
      // The samples go as if nothing was.
      expect((await w.go(MINUTE)).map((r) => [r.samples.length, "sessions" in r])).toEqual([[1, false]])
      w.hub.onHistory = null
      expect(seqsIn(await w.go(HOUR)).slice(-1)).toEqual([[1]])
      expect([w.t.sessionsFault().isNone(), w.warn.mock.calls.flat()]).toEqual([
        true,
        [`the sessions were not told: ${why}`],
      ])
    }
  })
  it("tries again after the next samples when the hub broke, and not at each sync", async () => {
    const w = await telling(1)
    w.hub.onHistory = (r) => (r.sessions === undefined ? answered(r) : 502)
    await w.go()
    expect(w.t.sessionsFault().orNull()).toBe("the hub answered 502")
    expect(await w.go(10_000)).toEqual([])
    // It is tried again, and the same fault is told only once.
    expect(seqsIn(await w.go(50_000))).toEqual([[]])
    expect(w.warn).toHaveBeenCalledTimes(1)
    w.hub.onHistory = null
    expect(seqsIn(await w.go(MINUTE))).toEqual([[], [1]])
  })
  it("is cut off when the samples are due, which go at once, and goes on after them", async () => {
    const w = await telling(150)
    w.hub.onHistory = (r) =>
      r.sessions === undefined || rowsIn(r)!.length === 0 ? answered(r, { epoch: OURS, upTo: 0 }) : null
    w.start()
    await vi.waitFor(() => expect(seqsIn(w.hub.histories).at(-1)).toHaveLength(100), PATIENT)
    w.samples.push({ seq: 1 })
    // Not due yet, so nothing is cut off.
    w.start(MINUTE - 1)
    expect(w.hub.histories).toHaveLength(3)
    w.hub.onHistory = null
    // If it were not cut off, this would wait for its whole limit of 10 seconds.
    const began = Date.now()
    const said = await w.go(1)
    expect(Date.now() - began).toBeLessThan(9500)
    expect(said.map((r) => [r.samples.length, rowsIn(r)?.length ?? null])).toEqual([
      [1, null],
      [0, 100],
      [0, 50],
    ])
    expect([w.t.sessionsFault().isNone(), w.warn.mock.calls]).toEqual([true, []])
  })
  it("tells a row again that changed while it was told", async () => {
    const w = await telling(2)
    w.hub.onHistory = (r) => {
      if (rowsIn(r)?.length !== 2) return answered(r, { epoch: OURS, upTo: 0 })
      w.hub.onHistory = null
      w.index.rows = [rowAt(2), { ...rowAt(3, "s-1"), asked: 9 }]
      w.index.last = 3
      w.hub.sessionsUpTo.set(OURS, 2)
      return answered(r, { epoch: OURS, upTo: 2 })
    }
    expect(seqsIn(await w.go())).toEqual([null, [], [1, 2], [3]])
    expect(w.hub.sessionRows.get("claude/s-1")?.asked).toBe(9)
  })
  it("tells none when they are off, nor when the rest was not told", async () => {
    const w = await telling(2)
    w.index.isOn = false
    expect(seqsIn(await w.go())).toEqual([null])
    w.index.isOn = true
    w.samples.push({ seq: 1 })
    w.hub.onHistory = () => 500
    expect(seqsIn(await w.go(MINUTE))).toEqual([null])
  })
  it("says so when they can't be read, and tells the rest", async () => {
    const w = await telling(1)
    await w.go()
    w.index.last = 2
    Object.defineProperty(w.index, "rows", { get: () => [].at(0)!["x"] })
    w.samples.push({ seq: 1 })
    expect(seqsIn(await w.go(MINUTE))).toEqual([null])
    expect(w.t.sessionsFault().isSome()).toBe(true)
    await w.go(MINUTE)
    expect(w.warn).toHaveBeenCalledTimes(1)
  })
  it("sends at most so many bytes in one request, and a hub takes each row that is as long as it can be", async () => {
    const w = await telling(0)
    const big = 1e15
    const tokens = Array.from({ length: 16 }, () => ({
      ...{ model: "m".repeat(100), input: big, output: big, cacheRead: big },
      ...{ cacheWrite5m: big, cacheWrite1h: big, cacheWrite: big },
    }))
    w.index.rows = Array.from({ length: 120 }, (_, i) => ({
      ...{ ...rowAt(i + 1, `${i}`.padStart(100, "0")), agent: "a".repeat(63), project: "p".repeat(63), tokens },
      ...{ startedAt: Number.MAX_SAFE_INTEGER, lastAt: Number.MAX_SAFE_INTEGER, replies: Number.MAX_SAFE_INTEGER },
    }))
    w.index.last = 120
    const sizes: Array<number> = []
    for (const r of await w.go()) sizes.push(Buffer.byteLength(JSON.stringify(r)))
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MOST_SESSION_BYTES)
    // They are filled, and not cut too soon.
    expect(Math.max(...sizes)).toBeGreaterThan(MOST_SESSION_BYTES * 0.9)
    expect(MOST_SESSION_BYTES).toBeLessThan(MOST_BODY_BYTES)
    expect(w.hub.sessionRows.size).toBe(120)
  })
})

const ON = { sessionIndex: true, tellSessions: true }
const sessionsHere = (p: Places) =>
  (JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus).inventory?.agentSessions?.here
const toldTo = (hub: FakeHub) => hub.histories.filter((r) => "sessions" in r)
const status = async (w: Awaited<ReturnType<typeof node>>) =>
  (await call(w.p, "status")).out.split("\n").filter((l) => /^(told|ignored)/.test(l))

describe("a node that tells its sessions", () => {
  it("tells them only with both keys on, and no folder, branch, name or word of them", async () => {
    for (const [more, why] of [
      [{}, "off: the hub is told of no session by itself"],
      [{ sessionIndex: true }, "off: the hub is told of no session by itself"],
      [{ tellSessions: true }, "off: it needs sessionIndex, inventory and agentSessions"],
      [{ ...ON, inventory: false }, "off: it needs sessionIndex, inventory and agentSessions"],
    ] as const) {
      const w = await node(FILES, more)
      const n = w.open({ indexMs: 0 })
      await someSyncs(n)
      await n.close()
      expect([toldTo(w.hub), await status(w)]).toEqual([[], [`told      ${why}`]])
    }
    const w = await node(FILES, ON)
    const n = w.open({ indexMs: 0 })
    await until(n, () => expect(w.hub.sessionRows.size).toBe(2))
    await until(n, async () =>
      expect(await status(w)).toEqual([
        "told      on, the hub has 2, waiting: 0, projects named: 0, left out: 1 with no time of their own",
      ]),
    )
    await someSyncs(n)
    await n.close()
    expect(w.hub.sessionRows.get("claude/one")).toMatchObject({ asked: 1, replies: 1, tokens: [{ output: 10 }] })
    const said = JSON.stringify([w.hub.histories, w.hub.seen])
    for (const no of [SECRET, "srv", "shop", "bakery", "branch-1", "project", w.home]) expect(said).not.toContain(no)
  })
  it("tells none of a session that is read only in part, since its numbers are too low", async () => {
    const lines = Array.from({ length: 40 }, (_, i) => typed("one", i)).join("")
    const w = await node({ [fileOf("one")]: lines }, ON)
    const bytes = Math.ceil(lines.length / 8)
    const n = w.open({ indexMs: 0, indexSoonMs: 0, index: { ...INDEX_LIMITS, bytes, block: 1024 } })
    await until(n, () => expect(w.hub.sessionRows.size).toBe(1))
    await n.close()
    // One that was cut off is told again.
    expect(new Set(toldTo(w.hub).flatMap((r) => rowsIn(r)!.map((s) => s.asked)))).toEqual(new Set([40]))
  })
  it("sends the same requests with the key off, byte for byte, with the index on and off", async () => {
    const sent = async (more: object) => {
      const w = await node(FILES, more)
      const n = openNode({
        ...{ places: w.p, systemDirs: [], processes: noProcesses(), now: () => NOW },
        read: (host) => Promise.resolve({ ...reading(host), at: NOW }),
        limits: { tellMs: 0, firstLookMs: 0, clonesMs: 0, indexMs: 0 },
      })
      // All is looked at before anything is told, or what the first request has in it would be a matter of time.
      w.hub.answer = (_, res) => res.writeHead(500).end()
      await until(n, () => {
        expect(sessionsHere(w.p)).toBe(3)
        expect(hasSystem(w.p)).toBe(true)
        expect(existsSync(dbPath(w.p, "sessions.db"))).toBe("sessionIndex" in more)
      })
      w.hub.answer = null
      await until(n, () => expect(w.hub.histories.some((h) => h.counts?.rows.some((r) => r.total === 3))).toBe(true))
      await someSyncs(n)
      await n.close()
      // The name of a history is a made-up one, and how many requests there are is a matter of time.
      return [...new Set(w.hub.histories.map((h) => JSON.stringify({ ...h, epoch: "" })))].toSorted()
    }
    const before = await sent({})
    expect(before.join()).not.toContain('sessions":{')
    for (const more of [{ sessionIndex: true }, { sessionIndex: true, tellSessions: false, projects: [SHOP] }])
      expect(await sent(more)).toEqual(before)
  })
  it("names only the projects that are listed, and tells a row again without the name once it is not", async () => {
    const w = await node(FILES, { ...ON, projects: [SHOP, { name: "No", path: "/srv/bakery" }] })
    const first = w.open({ indexMs: 0 })
    await until(first, () => expect(w.hub.sessionRows.size).toBe(2))
    expect(w.hub.sessionRows.get("claude/one")?.project).toBe("shop")
    expect(w.hub.sessionRows.get("claude/two")).not.toHaveProperty("project")
    expect(JSON.stringify(w.hub.histories)).not.toContain("bakery")
    await until(first, async () =>
      expect(await status(w)).toEqual([
        "ignored   in projects of local.json: projects[1]: its name must be 1 to 63 small letters, digits and dashes",
        "told      on, the hub has 2, waiting: 0, projects named: 1, left out: 1 with no time of their own",
      ]),
    )
    await first.close()
    w.settings(ON)
    w.hub.histories.length = 0
    // Not even the row that waits since before the start may have the name.
    w.hub.sessionsUpTo.clear()
    const second = w.open({ indexMs: 0 })
    await until(second, () => expect(w.hub.sessionRows.get("claude/one")).not.toHaveProperty("project"))
    await second.close()
    expect(JSON.stringify(w.hub.histories)).not.toContain("shop")
  })
  it("tells nothing anew when it was off for a while, and all once sessions.db is another", async () => {
    const w = await node(FILES, ON)
    const run = async (more: object, holds: () => void) => {
      w.settings(more)
      w.hub.histories.length = 0
      const n = w.open({ indexMs: 0 })
      await until(n, holds)
      await someSyncs(n)
      await n.close()
      // One that was cut off is told again.
      return [...new Set(toldTo(w.hub).flatMap((r) => rowsIn(r)!.map((s) => s.id)))]
    }
    expect((await run(ON, () => expect(w.hub.sessionRows.size).toBe(2))).toSorted()).toEqual(["one", "two"])
    expect(await run({ sessionIndex: true }, () => undefined)).toEqual([])
    expect(await run(ON, () => expect(toldTo(w.hub).length).toBeGreaterThan(0))).toEqual([])
    // Off, this takes the file away.
    expect(await run({}, () => expect(existsSync(dbPath(w.p, "sessions.db"))).toBe(false))).toEqual([])
    // The hub knows of the new file once it is asked how far it is, and that is before it has a row of it.
    const isTold = () => expect([...w.hub.sessionsUpTo.values()].map((at) => at > 0)).toEqual([true, true])
    expect((await run(ON, isTold)).toSorted()).toEqual(["one", "two"])
  })
  it("says in `status` that the hub doesn't take them, and tells it the rest", async () => {
    const w = await node(FILES, ON)
    w.hub.takesSessions = false
    const n = w.open({ indexMs: 0 })
    await until(n, async () =>
      expect(await status(w)).toEqual([
        "told      on, the hub has not said yet how many it has, waiting: 2, projects named: 0, left out: 1 with no time of their own. Not told to the hub: the hub doesn't take the sessions",
      ]),
    )
    const before = toldTo(w.hub).length
    expect(before).toBeGreaterThan(0)
    await someSyncs(n)
    await n.close()
    expect(toldTo(w.hub)).toHaveLength(before)
  })
  it("prints just what the hub would get, also before it is turned on", async () => {
    const w = await node(FILES, { sessionIndex: true })
    const n = w.open({ indexMs: 0 })
    await until(n, () => expect(readTellable(w.p, []).orThrow().rows).toHaveLength(2))
    await n.close()
    w.settings({ sessionIndex: true, projects: [SHOP] })
    const { code, out, err } = await call(w.p, "sessions", "--told")
    expect([code, err]).toEqual([0, expect.stringContaining("the hub is told none of these")])
    w.settings({ ...ON, projects: [SHOP] })
    const on = await call(w.p, "sessions", "--told")
    expect(on).toMatchObject({ code: 0, out, err: "" })
    const again = w.open({ indexMs: 0 })
    await until(again, () => expect(w.hub.sessionRows.size).toBe(2))
    await again.close()
    // One that was cut off is told again.
    const got = new Set(toldTo(w.hub).flatMap((r) => rowsIn(r)!.map(({ seq: _, ...row }) => JSON.stringify(row))))
    const shown = JSON.parse(out) as { rows: ReadonlyArray<object> }
    expect(shown).toMatchObject({ toldVersion: 1, leftOut: { noTime: 1, sameId: 0, odd: 0 } })
    expect(shown.rows.map((r) => JSON.stringify(r))).toEqual([...got])
  })
  it("takes no wrong words for the command, and needs the index", async () => {
    const w = await node(FILES)
    for (const words of [
      ["sessions", "--told", "--limit", "3"],
      ["inventory", "--told"],
      ["status", "--told"],
    ])
      expect((await call(w.p, ...words)).code).toBe(2)
    expect((await call(w.p, "sessions", "--told")).err).toContain("no session is opened here")
    put(join(w.p.config, "local.json"), "{")
    expect((await call(w.p, "sessions", "--told")).err).toContain("local.json can't be used")
  })
})
