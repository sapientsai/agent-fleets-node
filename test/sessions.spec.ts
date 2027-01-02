/** How many sessions the agent programs have, in the inventory. No file of a session is ever opened, in any test here. */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync } from "node:fs"
import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as wait } from "node:timers/promises"

import { None, Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { PROGRAM_VERSION } from "../src/about"
import { dbPath } from "../src/database"
import { MOST_FACTS, openFacts, readFacts, readItems, SESSIONS } from "../src/facts"
import type { Places } from "../src/files"
import { keeperIn } from "../src/inventory"
import { localIn } from "../src/local"
import { type NodeStatus, statusPath } from "../src/node"
import { pointerPath } from "../src/pointer"
import { lookAtSessions, SESSION_LIMITS, type SessionLook, type Sessions, type SessionFile } from "../src/sessions"
import { besidesCounts, call, jobOrder, places, put, script, writePolicy } from "./fixture"
import { type Files, homeWith, node, someSyncs, until, write } from "./home"

const seen = vi.hoisted(() => ({
  opened: [] as Array<string>,
  paths: [] as Array<string>,
  hold: null as Promise<void> | null,
}))
/** Fails whoever opens a session's file, in any way that there is. */
const guarded = vi.hoisted(() => (real: object): object => {
  const OPENS =
    /^(open|openSync|openAsBlob|readFile|readFileSync|createReadStream|copyFile|copyFileSync|cp|cpSync|ReadStream)$/
  return Object.fromEntries(
    Object.entries(real).map(([name, f]) => [
      name,
      OPENS.test(name)
        ? (...args: ReadonlyArray<unknown>) => {
            if (String(args[0]).endsWith(".jsonl") && !String(args[0]).endsWith("audit.jsonl")) {
              seen.opened.push(`${name} ${String(args[0])}`)
              throw new Error("a session's file was opened")
            }
            return (f as (...a: ReadonlyArray<unknown>) => unknown)(...args)
          }
        : f,
    ]),
  )
})
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>()
  return { ...guarded(real), default: guarded(real) }
})
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>()
  const noted =
    <A extends ReadonlyArray<never>, R>(f: (...args: A) => R) =>
    (...args: A): R => {
      seen.paths.push(String(args[0]))
      // Held up, so that a test can put something in between.
      if (seen.hold !== null && String(args[0]).endsWith("/projects")) return seen.hold.then(() => f(...args)) as R
      return f(...args)
    }
  const all = {
    ...guarded(real),
    lstat: noted(real.lstat as never),
    stat: noted(real.stat as never),
    opendir: noted(real.opendir as never),
  }
  return { ...all, default: all }
})
afterEach(() => {
  vi.unstubAllEnvs()
  expect(seen.opened.splice(0)).toEqual([])
})

const ME = process.getuid!()
const never = new AbortController().signal
type More = Parameters<typeof lookAtSessions>[4]
const lookIn = async (home: string, more: More = {}) =>
  (await lookAtSessions(1, home, () => true, never, more).look).orThrow()
const countsOf = ({ found }: SessionLook) => Object.fromEntries(found.map((s) => [s.name, s.count]))
const theirs =
  (...paths: ReadonlyArray<string>) =>
  async (path: string) => {
    const s = await lstat(path)
    if (paths.includes(path)) s.uid = ME + 1
    return s
  }
const P = ".claude/projects"
const DAY = ".codex/sessions/2026/01/02"
const SECRET = "hush-hush"
const FULL: Files = {
  [`${P}/-srv-a/one.jsonl`]: `${SECRET} 1`,
  [`${P}/-srv-a/two.jsonl`]: SECRET,
  [`${P}/-srv-a/notes.txt`]: "no session",
  [`${P}/-srv-a/one/subagents/agent-1.jsonl`]: "below",
  [`${P}/-srv-a/memory/x.jsonl`]: "below",
  [`${P}/-srv-b/three.jsonl`]: SECRET,
  [`${P}/-srv-none/memory/MEMORY.md`]: "no session",
  [`${P}/loose.jsonl`]: "in no project",
  [`${DAY}/rollout-a.jsonl`]: SECRET,
  [`${DAY}/rollout-b.jsonl`]: SECRET,
  [`${DAY}/other.jsonl`]: "no session",
  [`${DAY}/deep/rollout-c.jsonl`]: "4 down",
  ".codex/sessions/rollout-d.jsonl": SECRET,
}
const COUNTS = { "claude/-srv-a": 2, "claude/-srv-b": 1, "codex/sessions": 3 }

describe("a look at the sessions of the agent programs", () => {
  it("counts them by the names of files, with their size and times, and opens none", async () => {
    const home = homeWith(FULL)
    utimesSync(join(home, `${P}/-srv-a/one.jsonl`), 1000, 1000.0006)
    utimesSync(join(home, `${P}/-srv-a/two.jsonl`), 3000, 2000)
    utimesSync(join(home, `${P}/-srv-a/notes.txt`), 9000, 9000)
    const look = await lookIn(home)
    expect(countsOf(look)).toEqual(COUNTS)
    expect(look.found.find((s) => s.name === "claude/-srv-a")).toEqual({
      ...{ name: "claude/-srv-a", count: 2, bytes: 2 * SECRET.length + 2, firstAt: 1_000_000, lastAt: 2_000_000 },
    })
    expect([look.at, look.why.orNull(), look.whole]).toEqual([1, null, ["claude", "codex"]])
    // The guard itself works.
    expect(() => readFileSync(join(home, `${P}/-srv-a/one.jsonl`))).toThrow("was opened")
    expect(seen.opened.splice(0)).toHaveLength(1)
  })
  it("counts no helper, also when they are asked for, and gives each with its session", async () => {
    const dir = ".claude/projects/-srv-shop"
    const home = homeWith({
      ...{ [`${dir}/one.jsonl`]: "x", [`${dir}/one/subagents/agent-1.jsonl`]: "y" },
      ...{ [`${dir}/one/subagents/a/b/c/agent-2.jsonl`]: "y", [`${dir}/one/subagents/a/b/c/d/agent-3.jsonl`]: "y" },
      ...{ [`${dir}/one/subagents/run.jsonl`]: "y", [`${dir}/one/agent-4.jsonl`]: "y" },
    })
    const files: Array<unknown> = []
    const lookWith = async (more: object) =>
      (await lookAtSessions(1, home, () => true, new AbortController().signal, more).look).orThrow()
    const plain = await lookWith({})
    const sawHelper = ({ agent, path, helps }: SessionFile) => files.push([agent, path, helps])
    const withThem = await lookWith({ sawHelper })
    expect(withThem.found).toEqual(plain.found)
    expect(plain.found).toMatchObject([{ name: "claude/-srv-shop", count: 1, bytes: 1 }])
    const top = `${home}/${dir}/one`
    expect(files.toSorted()).toEqual([
      ["claude", `${top}/subagents/a/b/c/agent-2.jsonl`, `${top}.jsonl`],
      ["claude", `${top}/subagents/agent-1.jsonl`, `${top}.jsonl`],
    ])
  })
  it("finds none in a home with none, and knows that well", async () => {
    for (const files of [{}, { ".claude/CLAUDE.md": "" }, { [P]: "", ".codex/sessions": "" }]) {
      const look = await lookIn(homeWith(files))
      expect([look.found, look.why.orNull(), look.whole]).toEqual([[], null, ["claude", "codex"]])
    }
  })
  it("follows a link only for the folder that holds them all", async () => {
    const away = homeWith({
      "all/-srv-a/a.jsonl": "",
      "all/-srv-a/b.jsonl": "",
      "p/x.jsonl": "",
      "s/rollout-a.jsonl": "",
    })
    const home = homeWith({ ".claude/a": "", ".codex/a": "" })
    symlinkSync(join(away, "all"), join(home, P))
    symlinkSync(join(away, "s"), join(home, ".codex/sessions"))
    symlinkSync(join(away, "p"), join(away, "all/-srv-link"))
    symlinkSync(join(away, "p/x.jsonl"), join(away, "all/-srv-a/link.jsonl"))
    symlinkSync(join(away, "p"), join(away, "s/2026"))
    expect(countsOf(await lookIn(home))).toEqual({ "claude/-srv-a": 2, "codex/sessions": 1 })
    const linked = homeWith({})
    symlinkSync(join(away, "all"), join(linked, ".claude"))
    const look = await lookIn(linked)
    expect([look.found, look.why.orNull(), look.whole]).toEqual([[], ".claude: it is a link", ["codex"]])
  })
  it("passes over what another user owns", async () => {
    const home = homeWith(FULL)
    const lookAt = theirs(
      ...[join(home, `${P}/-srv-a/one.jsonl`), join(home, `${P}/-srv-b`), join(home, ".codex/sessions/2026")],
    )
    const look = await lookIn(home, { lookAt })
    expect(countsOf(look)).toEqual({ "claude/-srv-a": 1, "codex/sessions": 1 })
    expect([look.why.orNull(), look.whole]).toEqual([null, ["claude", "codex"]])
    const follow = theirs(join(home, P))
    const whole = await lookIn(home, { follow })
    expect([whole.why.orNull(), whole.whole]).toEqual([`${P}: another user owns it`, ["codex"]])
    expect(countsOf(whole)).toEqual({ "codex/sessions": 3 })
  })
  it.runIf(ME !== 0)("counts nothing of a folder that it could not read whole, and goes on with the rest", async () => {
    const home = homeWith(FULL)
    const shut = [`${P}/-srv-a`, ".codex/sessions/2026"].map((dir) => join(home, dir))
    shut.forEach((dir) => chmodSync(dir, 0))
    const look = await lookIn(home)
    shut.forEach((dir) => chmodSync(dir, 0o700))
    expect([countsOf(look), look.why.orNull(), look.whole]).toEqual([
      ...[{ "claude/-srv-b": 1 }, `${P}/-srv-a: EACCES`, []],
    ])
    const bad = (path: string) => (path.endsWith("one.jsonl") ? Promise.reject(new Error("x")) : lstat(path))
    const second = await lookIn(home, { lookAt: bad })
    expect([countsOf(second), second.whole]).toEqual([{ "claude/-srv-b": 1, "codex/sessions": 3 }, ["codex"]])
  })
  it("stops at each limit, says which, and counts no half", async () => {
    expect(SESSION_LIMITS).toEqual({ folders: 2000, files: 50_000, ms: 10_000 })
    const home = homeWith(FULL)
    const most = (limits: object) => lookIn(home, { limits: { ...SESSION_LIMITS, ...limits } })
    // Three folders and six files are here.
    expect((await most({ folders: 3, files: 6 })).why.isNone()).toBe(true)
    const folders = await most({ folders: 2 })
    expect([folders.why.orNull(), folders.whole]).toEqual(["there are over 2 project folders", []])
    const files = await most({ files: 5 })
    expect([files.why.orNull(), files.whole]).toEqual(["there are over 5 session files", ["claude"]])
    expect(countsOf(files)).toEqual({ "claude/-srv-a": 2, "claude/-srv-b": 1 })
  })
  it("ends in time also when the disk never answers", async () => {
    const lookAt = (path: string) => (path.includes("rollout") ? new Promise<never>(() => undefined) : lstat(path))
    const { look, over } = lookAtSessions(1, homeWith(FULL), () => true, never, {
      ...{ lookAt, limits: { ...SESSION_LIMITS, ms: 3000 } },
    })
    const { found, why, whole } = (await look).orThrow()
    expect([found.length, why.orNull(), whole]).toEqual([2, "it took over 3 seconds", ["claude"]])
    expect(await Promise.race([over.then(() => true), wait(50, false)])).toBe(false)
    // And one that answers slowly is asked no more once the time is up.
    let asked = 0
    const slow = async (path: string) => {
      asked += 1
      await wait(40)
      return lstat(path)
    }
    const late = lookAtSessions(1, homeWith(FULL), () => true, never, {
      ...{ lookAt: slow, limits: { ...SESSION_LIMITS, ms: 60 } },
    })
    expect((await late.look).orThrow().whole).toEqual([])
    const before = asked
    await late.over
    expect(asked).toBe(before)
  })
  it("gives nothing when something else begins, or the node stops", async () => {
    const home = homeWith(FULL)
    let asked = 0
    const begun = lookAtSessions(1, home, () => (asked += 1) < 5, never)
    expect((await begun.look).isNone()).toBe(true)
    await begun.over
    const stop = new AbortController()
    const stopped = lookAtSessions(1, home, () => true, stop.signal, {
      // Or its own time would end it, and not the stop.
      limits: { ...SESSION_LIMITS, ms: 180_000 },
      follow: () => new Promise<never>(() => undefined),
    })
    await wait(20)
    stop.abort()
    expect((await stopped.look).isNone()).toBe(true)
  })
})

const world = () => {
  const p = places()
  const warn = vi.fn<(text: string) => void>()
  const store = openFacts(p, warn).orThrow()
  return { p, store, keeper: keeperIn(store, warn) }
}
const facts = (p: Places) =>
  readFacts(p)
    .orThrow()
    .toReversed()
    .filter((f) => f.kind === SESSIONS)
    .map((f) => [f.at, f.name, f.value, f.there])
const items = (p: Places) =>
  readItems(p)
    .map((all) => all.filter((i) => i.kind === SESSIONS).map((i) => [i.name, i.value]))
    .getOrElse(() => [])
const some = (name: string, count = 1, lastAt = 5, bytes = 10): Sessions => ({ name, count, bytes, firstAt: 2, lastAt })
const saw = (at: number, found: ReadonlyArray<Sessions>, more: Partial<SessionLook> = {}): SessionLook => ({
  ...{ at, found, why: None(), whole: ["claude", "codex"], ...more },
})

describe("the sessions as they are kept", () => {
  it("have a fact when they come and when they go, and none for a count or a time", () => {
    const { p, keeper, store } = world()
    keeper.sawSessions(saw(1, [some("claude/a", 1), some("codex/sessions", 7)]))
    keeper.sawSessions(saw(2, [some("claude/a", 12, 99), some("codex/sessions", 7)]))
    expect(items(p)).toEqual([
      ["claude/a", "12"],
      ["codex/sessions", "7"],
    ])
    expect(
      readItems(p)
        .orThrow()
        .find((i) => i.name === "claude/a"),
    ).toMatchObject({
      ...{ since: 1, seenAt: 2, detail: { bytes: 10, firstAt: 2, lastAt: 99 } },
    })
    expect(keeper.state().sessions).toBe(19)
    // Not read whole: nothing of it is gone.
    keeper.sawSessions(saw(3, [], { whole: ["codex"], why: Option("x") }))
    expect([items(p).map(([n]) => n), keeper.state().sessionsFault.orNull()]).toEqual([["claude/a"], "x"])
    keeper.sawSessions(saw(4, []))
    keeper.sawSessions(saw(5, []))
    expect(items(p)).toEqual([])
    expect(facts(p)).toEqual([
      ...[
        [1, "claude/a", null, true],
        [1, "codex/sessions", null, true],
        [3, "codex/sessions", null, false],
        [4, "claude/a", null, false],
      ],
    ])
    store.close()
  })
  it("leave all else alone, when they go and when nobody looks any more", () => {
    const { p, keeper, store } = world()
    keeper.runs("1.0.0", 1)
    keeper.sawSetup({
      ...{ at: 1, why: None(), whole: [{ agent: "claude", kind: "agent-rule" }] },
      found: [{ kind: "agent-rule", name: "claude/CLAUDE.md", value: Option("a"), detail: {} }],
    })
    keeper.sawSessions(saw(2, [some("claude/a")]))
    keeper.sawSessions(saw(3, [some("claude/b")]))
    keeper.forgetSessions()
    expect(
      readItems(p)
        .orThrow()
        .map((i) => i.kind),
    ).toEqual(["agent-rule", "program"])
    expect(facts(p)).toHaveLength(3)
    keeper.sawSessions(saw(4, [some("claude/b", 3)]))
    expect([facts(p).length, items(p)]).toEqual([3, [["claude/b", "3"]]])
    keeper.forgetSetup()
    expect(items(p)).toEqual([["claude/b", "3"]])
    store.close()
  })
  it("are dropped with the oldest once they went away", () => {
    const { p, keeper, store } = world()
    keeper.sawSessions(saw(1, [some("claude/gone"), some("claude/here")]))
    keeper.sawSessions(saw(2, [some("claude/here")]))
    const db = new DatabaseSync(dbPath(p, "inventory.db"))
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MOST_FACTS})
      INSERT INTO fact (at, kind, name, value, there) SELECT 3, 'tool', 'git', i, 1 FROM n`)
    db.close()
    keeper.runs("1.0.0", 4)
    expect(facts(p)).toEqual([[1, "claude/here", null, true]])
    store.close()
  })
  it("keep their own reason when they can't be written, also when another look is", () => {
    const { p, keeper, store } = world()
    const db = new DatabaseSync(dbPath(p, "inventory.db"))
    db.exec(`CREATE TRIGGER no BEFORE INSERT ON item WHEN new.kind = '${SESSIONS}' BEGIN SELECT raise(ABORT, 'x'); END`)
    keeper.sawSessions(saw(1, [some("claude/a")]))
    keeper.sawSetup({ at: 2, found: [], why: None(), whole: [] })
    expect(keeper.state().off.isSome()).toBe(true)
    db.exec("DROP TRIGGER no")
    db.close()
    keeper.sawSessions(saw(3, [some("claude/a")]))
    expect(keeper.state().off.isNone()).toBe(true)
    store.close()
  })
  it("are never among what the hub is told", () => {
    const { keeper, store } = world()
    keeper.runs("1.0.0", 1)
    keeper.sawSessions(saw(2, [some("claude/a"), some("plain")]))
    for (const hasTools of [true, false])
      expect(
        keeper
          .toTell(hasTools)
          .orThrow()
          .map((c) => c.name),
      ).toEqual(["fleet-node"])
    store.close()
  })
})

const statusIn = (p: Places) => JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
const ALL = Object.entries(COUNTS).map(([name, count]) => [name, String(count)])
const inHome = (home: string) => seen.paths.filter((path) => path.startsWith(home))

describe("a node that looks at the sessions", () => {
  it("does so with no word in local.json, keeps nothing of what is in one, and tells the hub no more of it than how many", async () => {
    const w = await node(FULL)
    const n = w.open()
    await until(n, () => expect(items(w.p)).toEqual(ALL))
    await n.close()
    const before = w.hub.histories.length
    const again = w.open()
    await until(again, () => expect(w.hub.histories.slice(before).some((r) => r.changes !== null)).toBe(true))
    await again.close()
    const said = JSON.stringify([w.hub.histories, w.hub.seen])
    for (const no of ["claude/", "codex/", "-srv-", SECRET]) expect(said).not.toContain(no)
    for (const no of [SESSIONS, "claude", "codex"]) expect(besidesCounts(w.hub)).not.toContain(no)
    const files = ["inventory.db", "inventory.db-wal"].map((f) => join(w.p.data, f)).filter((f) => existsSync(f))
    const kept = files.map((f) => readFileSync(f, "latin1")).join("")
    expect(kept).toContain("claude/-srv-a")
    for (const no of [SECRET, "one.jsonl", "rollout"]) expect(kept).not.toContain(no)
    expect((await call(w.p, "status")).out).toMatch(/^sessions {2}sessions of agent programs here now: 6$/m)
  })
  it("is turned off by its own switch, which takes them out and keeps their facts, and on again", async () => {
    const w = await node(FULL, { agentSetup: false })
    const first = w.open()
    await until(first, () => expect(items(w.p)).toEqual(ALL))
    await first.close()
    const before = facts(w.p)
    w.settings({ agentSetup: false, agentSessions: false })
    seen.paths.splice(0)
    const off = w.open()
    await someSyncs(off)
    await off.close()
    expect([items(w.p), facts(w.p), inHome(w.home)]).toEqual([[], before, []])
    expect((await call(w.p, "status")).out).not.toContain("sessions of")
    w.settings({ inventory: false })
    const none = w.open()
    await someSyncs(none)
    await none.close()
    expect(inHome(w.home)).toEqual([])
    w.settings({})
    const on = w.open()
    await until(on, () => expect(items(w.p)).toEqual(ALL))
    await on.close()
  })
  it("doesn't look while its version is on trial, or while a job runs", async () => {
    const w = await node(FULL, {}, Option(1))
    mkdirSync(w.p.state, { recursive: true, mode: 0o700 })
    const trial = { version: PROGRAM_VERSION, id: "0b8f5a52-6c1e-4d3a-9f27-000000000001", startedAt: 1, crashes: 0 }
    const plain = { updateVersion: 1, current: PROGRAM_VERSION, previous: null, pending: null, last: null }
    put(pointerPath(w.p), JSON.stringify({ ...plain, trial }))
    const n = w.open()
    await someSyncs(n)
    await n.close()
    expect(inHome(w.home)).toEqual([])
    const busy = await node(FULL)
    busy.hub.orders.push(jobOrder("long"))
    const m = busy.open()
    await someSyncs(m)
    expect(items(busy.p)).toEqual([])
    await m.close()
  })
  it("is put off by a job that comes between, and then only this is done again", async () => {
    const w = await node(FULL)
    writePolicy(w.p, { short: script("setTimeout(() => {}, 200)") })
    const times = (name: string) => inHome(w.home).filter((path) => path === join(w.home, name)).length
    const held = Promise.withResolvers<void>()
    seen.hold = held.promise
    const n = w.open({ clonesMs: 60 * 60_000 })
    await until(n, () => expect(times(P)).toBeGreaterThan(0))
    w.hub.orders.push(jobOrder("short"))
    await n.sync()
    seen.hold = null
    held.resolve()
    await wait(20)
    expect(items(w.p)).toEqual([])
    const [setup, sessions] = [times(".claude/rules"), times(P)]
    // It began once the look before it was done.
    const order = inHome(w.home)
    expect(order).toContain(join(w.home, ".codex/config.toml"))
    expect(order.indexOf(join(w.home, P))).toBeGreaterThan(order.lastIndexOf(join(w.home, ".codex/config.toml")))
    await until(n, () => expect(items(w.p)).toEqual(ALL))
    // And with an hour between, not again.
    const done = times(P)
    await someSyncs(n)
    await n.close()
    expect(setup).toBeGreaterThan(0)
    expect(times(".claude/rules")).toBe(setup)
    expect(done).toBeGreaterThan(sessions)
    expect(times(P)).toBe(done)
  })
  it("needs no hub, and says in `status` why the last look could not finish", async () => {
    const w = await node({ [`${P}/a/a.jsonl`]: "", "real/a": "" })
    symlinkSync(join(w.home, "real"), join(w.home, ".codex"))
    w.hub.close()
    const n = w.open()
    await until(n, () =>
      expect(statusIn(w.p).inventory?.agentSessions).toEqual({ here: 1, why: ".codex: it is a link" }),
    )
    await n.close()
    expect((await call(w.p, "status")).out).toContain(
      "sessions of agent programs here now: 1. The last look could not finish: .codex: it is a link",
    )
  })
  it("syncs and keeps the rest when this can't be written", async () => {
    const w = await node({ ...FULL, ".claude/CLAUDE.md": "a" })
    openFacts(w.p, () => undefined)
      .orThrow()
      .close()
    const db = new DatabaseSync(dbPath(w.p, "inventory.db"))
    db.exec(`CREATE TRIGGER no BEFORE INSERT ON item WHEN new.kind = '${SESSIONS}' BEGIN SELECT raise(ABORT, 'x'); END`)
    db.close()
    const n = w.open()
    await until(n, () =>
      expect(
        readItems(w.p)
          .orThrow()
          .some((i) => i.kind === "agent-rule"),
      ).toBe(true),
    )
    await until(n, () => expect(statusIn(w.p).inventory?.off).toEqual(expect.any(String)))
    await someSyncs(n)
    await n.close()
    expect(statusIn(w.p)).toMatchObject({ why: null, history: { off: null } })
    expect(items(w.p)).toEqual([])
    rmSync(w.home, { recursive: true })
  })
})

describe("`agentSessions` in local.json", () => {
  it("is on when left out, and must be true or false", () => {
    expect(localIn({ localVersion: 1 }).orThrow().agentSessions).toBe(true)
    const off = localIn({ localVersion: 1, agentSessions: false }).orThrow()
    expect(off).toMatchObject({ agentSessions: false, agentSetup: true, unknown: [] })
    const bad = localIn({ localVersion: 1, agentSessions: "no" })
    expect(
      bad.fold(
        (e) => e.message,
        () => "",
      ),
    ).toBe("agentSessions must be true or false")
  })
})

describe("fleet-node inventory with the sessions", () => {
  const T = (s: number) => Date.UTC(2026, 0, 2, 0, 0, s)
  it("shows how many, when last active and how large, the newest first", async () => {
    const { p, keeper, store } = world()
    keeper.runs("1.0.0", T(0))
    keeper.sawSessions(
      saw(T(9), [
        ...[some("claude/-a\u001b[2J", 1, T(1), 999), some("claude/-b", 20, T(3), 1500)],
        ...[some("claude/-c", 3, T(2), 2_340_000), some("codex/sessions", 4, T(4), 7_100_000_000)],
      ]),
    )
    store.close()
    const rows = (text: string) =>
      text
        .trimEnd()
        .split("\n")
        .map((l) => l.split(/ {2,}/))
    const table = [
      ["agent-sessions", "codex/sessions", "4 sessions", "last active 2026-01-02T00:00:04Z", "7.1 GB"],
      ["agent-sessions", "claude/-b", "20 sessions", "last active 2026-01-02T00:00:03Z", "1.5 kB"],
      ["agent-sessions", "claude/-c", "3 sessions", "last active 2026-01-02T00:00:02Z", "2.3 MB"],
      ["agent-sessions", "claude/-a?[2J", "1 session", "last active 2026-01-02T00:00:01Z", "999 bytes"],
    ]
    expect(rows((await call(p, "inventory", "--kind", SESSIONS)).out)).toEqual(table)
    expect(rows((await call(p, "inventory")).out).slice(1)).toEqual(table)
    const asJson = await call(p, "inventory", "--json", "--kind", SESSIONS)
    expect(asJson.out).toContain('"firstAt"')
    expect((await call(p, "inventory", "--changes", "--kind", SESSIONS)).out).toMatch(/codex\/sessions +came/)
  })
})
