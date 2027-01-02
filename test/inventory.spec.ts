/** What a machine has and when that changed: in the store, in a node, and as `fleet-node inventory` tells it. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as wait } from "node:timers/promises"

import { Map as FMap, None, Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { PROGRAM_VERSION } from "../src/about"
import { type Change, changesIn, type HistoryRequest, type Inventory, MOST_CHANGES } from "../src/contract"
import type { Places } from "../src/files"
import { dbPath } from "../src/database"
import { type Fact, MOST_FACTS, openFacts, readFacts, readItems } from "../src/facts"
import { keeperIn, openInventory } from "../src/inventory"
import { localPath } from "../src/local"
import { type Limits, type NodeStatus, openNode, statusPath } from "../src/node"
import { pointerPath } from "../src/pointer"
import { openStore, storePath } from "../src/store"
import type { Look } from "../src/tools"
import {
  call,
  fakeHub,
  joined,
  noProcesses,
  PATIENT,
  places,
  program,
  put,
  reading,
  refresh,
  tempHome,
  textOf,
  writePolicy,
} from "./fixture"
import { until } from "./home"

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const T = Date.UTC(2026, 0, 2, 3, 4, 5)
const ID = "0b8f5a52-6c1e-4d3a-9f27-000000000001"
const SAMPLE = { at: 60_000, cpu: 1.5, ram: null, disk: 3, gpu: null, vram: null }
const factsPath = (p: Places): string => dbPath(p, "inventory.db")
const withDb = <T>(path: string, use: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(path)
  try {
    return use(db)
  } finally {
    db.close()
  }
}
const world = (p = places()) => {
  const warn = vi.fn<(text: string) => void>()
  const store = openFacts(p, warn).orThrow()
  return { p, warn, store, keeper: keeperIn(store, warn) }
}
const lookWith = (inventory: Inventory, dir = "/srv/bin"): Look => ({
  inventory,
  paths: FMap((inventory.tools ?? []).map(({ name }) => [name, `${dir}/${name}`] as const)),
})
const look = (
  at: number,
  tools: Readonly<Record<string, string | null>> | null,
  osRelease = "6.1",
  dir = "/srv/bin",
): Look =>
  lookWith(
    {
      ...{ at, osRelease },
      tools: tools === null ? null : Object.entries(tools).map(([name, version]) => ({ name, version })),
    },
    dir,
  )
/** All rows, the oldest first, without the kind. */
const rows = (p: Places) =>
  readFacts(p)
    .orThrow()
    .toReversed()
    .map((f) => [f.at, f.name, f.there ? f.value : "gone"])

describe("the changes of what a machine has", () => {
  it("begin with all that the first look found, with its time", () => {
    const { p, keeper, store } = world()
    keeper.runs("1.0.0", T - 1)
    keeper.saw(look(T, { node: "24.1", uv: null }))
    expect(readFacts(p).orThrow().toReversed()).toEqual([
      { at: T - 1, kind: "program", name: "fleet-node", value: "1.0.0", there: true },
      { at: T, kind: "os", name: "release", value: "6.1", there: true },
      { at: T, kind: "tool", name: "node", value: "24.1", there: true },
      { at: T, kind: "tool", name: "uv", value: null, there: true },
    ])
    const { kept, changedAt, off } = keeper.state()
    expect([kept, changedAt.orNull(), off.orNull()]).toEqual([4, T, null])
    store.close()
  })
  it("get a row only for what differs, also after a start", () => {
    const { p, keeper, store } = world()
    keeper.runs("1.0.0", T)
    keeper.saw(look(T + 1, { git: "2.1", uv: null }))
    keeper.saw(look(T + 2, { git: "2.1", uv: null }))
    store.close()
    const again = world(p)
    again.keeper.runs("1.0.0", T + 3)
    again.keeper.saw(look(T + 4, { git: "2.1", uv: null }))
    expect(rows(p)).toHaveLength(4)
    again.keeper.runs("1.1.0", T + 5)
    again.keeper.saw(look(T + 6, { git: "2.2", uv: "0.9" }, "6.2"))
    expect(rows(p).slice(4)).toEqual([
      [T + 5, "fleet-node", "1.1.0"],
      [T + 6, "release", "6.2"],
      [T + 6, "git", "2.2"],
      [T + 6, "uv", "0.9"],
    ])
    again.store.close()
  })
  it("say that a tool is gone only after two looks in a row, once, and again when it is back", () => {
    const { p, keeper, store } = world()
    const see = (at: number, tools: Readonly<Record<string, string>>) => {
      keeper.saw(look(at, { node: "24.1", ...tools }))
      return rows(p).filter(([, name]) => name === "git")
    }
    expect(see(1, { git: "2.1" })).toEqual([[1, "git", "2.1"]])
    expect(see(2, {})).toHaveLength(1)
    // Found again, so the count starts anew.
    expect(see(3, { git: "2.1" })).toHaveLength(1)
    expect(see(4, {})).toHaveLength(1)
    const gone = [
      [1, "git", "2.1"],
      [5, "git", "gone"],
    ]
    expect(see(5, {})).toEqual(gone)
    expect([see(6, {}), see(7, {})]).toEqual([gone, gone])
    expect(see(8, { git: "2.1" })).toEqual([...gone, [8, "git", "2.1"]])
    store.close()
  })
  it("say that a tool is back also when it never gave a version", () => {
    const { p, keeper, store } = world()
    const seen = [{ uv: null }, {}, {}, { uv: null }]
    seen.forEach((tools, i) => keeper.saw(look(i + 1, tools)))
    expect(rows(p).filter(([, name]) => name === "uv")).toEqual([
      [1, "uv", null],
      [3, "uv", "gone"],
      [4, "uv", null],
    ])
    store.close()
  })
  it("say nothing of tools while they are turned off, and no miss is counted then", () => {
    const { p, keeper, store } = world()
    keeper.saw(look(1, { git: "2.1" }))
    keeper.saw(look(2, {}))
    for (const at of [3, 4, 5]) keeper.saw(look(at, null, "6.2"))
    expect(rows(p)).toEqual([
      [1, "release", "6.1"],
      [1, "git", "2.1"],
      [3, "release", "6.2"],
    ])
    store.close()
  })
  it("say nothing of a release that is not known", () => {
    const { p, keeper, store } = world()
    keeper.saw(look(1, {}))
    keeper.saw(lookWith({ at: 2, osRelease: null, tools: [] }))
    keeper.saw(lookWith({ at: 3, osRelease: null, tools: [] }))
    expect(rows(p)).toEqual([[1, "release", "6.1"]])
    store.close()
  })
  it("are at most 10,000, and the newest of a name is never dropped", () => {
    const { p, store } = world()
    const fact = (at: number, name: string, value = String(at)): Fact => ({
      at,
      kind: "tool",
      name,
      value,
      there: true,
    })
    store.add([fact(1, "old"), fact(2, "twice"), fact(3, "twice")]).orThrow()
    store.add(Array.from({ length: MOST_FACTS }, (_, i) => fact(i + 10, "busy"))).orThrow()
    expect([MOST_FACTS, store.count().kept]).toEqual([10_000, 10_000])
    const left = rows(p)
    expect(left.slice(0, 3)).toEqual([
      [1, "old", "1"],
      [3, "twice", "3"],
      [12, "busy", "12"],
    ])
    expect(left.at(-1)).toEqual([MOST_FACTS + 9, "busy", String(MOST_FACTS + 9)])
    store.add([fact(20_000, "busy")]).orThrow()
    expect(rows(p).slice(0, 3)).toEqual([left[0], left[1], [13, "busy", "13"]])
    store.close()
  })
  it("are written all or not at all, and tried again at the next look", () => {
    const { p, keeper, warn } = world()
    withDb(factsPath(p), (db) =>
      db.exec("CREATE TRIGGER no BEFORE INSERT ON fact WHEN new.name = 'uv' BEGIN SELECT raise(ABORT, 'secret'); END"),
    )
    keeper.saw(look(1, { git: "2.1", uv: "0.9" }))
    keeper.saw(look(2, { git: "2.1", uv: "0.9" }))
    const why = "inventory.db: SQLite error 19"
    expect(warn.mock.calls).toEqual([[`a change of what this machine has is not kept: ${why}`]])
    expect([rows(p), keeper.state().off.orNull()]).toEqual([[], why])
    withDb(factsPath(p), (db) => db.exec("DROP TRIGGER no"))
    keeper.saw(look(3, { git: "2.1", uv: "0.9" }))
    expect(rows(p).map(([at]) => at)).toEqual([3, 3, 3])
    expect(keeper.state().off.isNone()).toBe(true)
    keeper.close()
    // A look that ends after the stop is nobody's fault.
    keeper.saw(look(4, { git: "9.9" }))
    expect([rows(p).length, warn.mock.calls.length]).toEqual([3, 1])
  })
  it("are only said to be lost when the keeping of them breaks", () => {
    const { store, warn } = world()
    const broken = {
      ...store,
      newest: () => {
        throw new Error("secret")
      },
    }
    const keeper = keeperIn(broken, warn)
    expect(() => keeper.runs("1.0.0", 1)).not.toThrow()
    expect(warn.mock.calls.flat().join()).toContain("is not kept: inventory.db: it broke")
    expect(warn.mock.calls.flat().join()).not.toContain("secret")
    store.close()
  })
  it.each([
    ["is no database", (p: Places) => writeFileSync(factsPath(p), "some text ".repeat(500))],
    ["has no table for them", (p: Places) => withDb(factsPath(p), (db) => db.exec("DROP TABLE fact"))],
    ["is over 64 MB", (p: Places) => truncateSync(factsPath(p), 65 * 1024 * 1024)],
  ])("go with a file that %s, begin again, and take no sample with them", (_, harm) => {
    const { p, keeper, store } = world()
    const history = openStore(p, () => undefined).orThrow()
    history.add([SAMPLE]).orThrow()
    history.close()
    const before = readFileSync(storePath(p))
    keeper.saw(look(1, { git: "2.1" }))
    store.close()
    harm(p)
    const again = world(p)
    expect(again.warn.mock.calls.flat().join()).toContain("inventory.db is thrown away and made again")
    again.keeper.saw(look(9, { git: "2.1" }))
    expect(rows(p).map(([at]) => at)).toEqual([9, 9])
    again.store.close()
    expect(readFileSync(storePath(p)).equals(before)).toBe(true)
  })
  it("stay when it is history.db that is broken", () => {
    const { p, keeper, store } = world()
    keeper.saw(look(1, { git: "2.1" }))
    store.close()
    writeFileSync(storePath(p), "some text ".repeat(500), { mode: 0o600 })
    const warn = vi.fn<(text: string) => void>()
    openStore(p, warn).orThrow().close()
    expect(warn.mock.calls.flat().join()).toContain("history.db is thrown away")
    expect(rows(p)).toHaveLength(2)
  })
  it("are left as they are when a newer version wrote them, and the machine goes on without", () => {
    const { p, store } = world()
    store.close()
    withDb(factsPath(p), (db) => db.exec("PRAGMA user_version = 2"))
    const before = readFileSync(factsPath(p))
    const warn = vi.fn<(text: string) => void>()
    const keeper = openInventory(p, warn)
    keeper.runs("1.0.0", 1)
    keeper.close()
    const why = "inventory.db can't be used: a newer version wrote it"
    expect(warn.mock.calls).toEqual([[`no inventory is kept until the next start: ${why}`]])
    expect(keeper.state().off.orNull()).toBe(why)
    expect(readFileSync(factsPath(p)).equals(before)).toBe(true)
  })
})

/** As 0.3.0 made it, with the text that it used. */
const OLD = `
  CREATE TABLE fact (
    seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, value TEXT, there INTEGER NOT NULL
  ) STRICT;
  PRAGMA user_version = 1;
  INSERT INTO fact (at, kind, name, value, there) VALUES
    (1, 'os', 'release', '6.1', 1), (1, 'tool', 'git', '2.1', 1), (1, 'tool', 'uv', NULL, 1), (1, 'tool', 'bun', '1.0', 1),
    (5, 'tool', 'git', '2.2', 1), (6, 'tool', 'bun', NULL, 0);
`
const items = (p: Places) =>
  readItems(p)
    .orThrow()
    .map((i) => [i.name, i.value, i.since, i.seenAt])
describe("what is here now", () => {
  it("has a row for each thing, with where it is and when it was last seen", () => {
    const { p, keeper, store } = world()
    keeper.runs("1.0.0", 1)
    keeper.saw(look(2, { claude: "2.1", git: "2.1", uv: null }))
    keeper.saw(look(3, { claude: "2.1", git: "2.2", uv: null }, "6.1", "/opt/other"))
    const at = (name: string) => ({ path: `/opt/other/${name}` })
    expect(readItems(p).orThrow()).toEqual([
      { kind: "os", name: "release", value: "6.1", detail: {}, since: 2, seenAt: 3 },
      { kind: "program", name: "fleet-node", value: "1.0.0", detail: {}, since: 1, seenAt: 3 },
      { kind: "tool", name: "claude", value: "2.1", detail: { ...at("claude"), agent: true }, since: 2, seenAt: 3 },
      { kind: "tool", name: "git", value: "2.2", detail: at("git"), since: 3, seenAt: 3 },
      { kind: "tool", name: "uv", value: null, detail: at("uv"), since: 2, seenAt: 3 },
    ])
    expect(keeper.state().here).toBe(5)
    // Another folder is no change that is worth a date.
    expect(rows(p).filter(([, name]) => name === "claude")).toEqual([[2, "claude", "2.1"]])
    expect(JSON.stringify(readFacts(p).orThrow())).not.toContain("/opt")
    store.close()
  })
  it("keeps a tool that was missed once as it was, loses it at the second miss, and has it anew when it is back", () => {
    const { p, keeper, store } = world()
    const git = (at: number, tools: Readonly<Record<string, string>>) => {
      keeper.saw(look(at, tools))
      return items(p).filter(([name]) => name === "git")
    }
    expect(git(1, { git: "2.1" })).toEqual([["git", "2.1", 1, 1]])
    expect(git(2, { git: "2.1" })).toEqual([["git", "2.1", 1, 2]])
    expect(git(3, {})).toEqual([["git", "2.1", 1, 2]])
    expect(git(4, {})).toEqual([])
    expect(git(5, {})).toEqual([])
    expect(git(6, { git: "2.1" })).toEqual([["git", "2.1", 6, 6]])
    store.close()
  })
  it("leaves the tools as they were while they are turned off", () => {
    const { p, keeper, store } = world()
    keeper.saw(look(1, { git: "2.1" }))
    for (const at of [2, 3, 4]) keeper.saw(look(at, null))
    expect(items(p)).toEqual([
      ["release", "6.1", 1, 4],
      ["git", "2.1", 1, 1],
    ])
    store.close()
  })
  it("is written with the changes, or neither is", () => {
    const { p, keeper, store } = world()
    keeper.saw(look(1, { git: "2.1", uv: "0.9" }))
    withDb(factsPath(p), (db) =>
      db.exec("CREATE TRIGGER no BEFORE UPDATE ON item WHEN new.name = 'uv' BEGIN SELECT raise(ABORT, 'secret'); END"),
    )
    const before = [items(p), rows(p)]
    keeper.saw(look(2, { git: "2.2", uv: "0.9" }))
    expect([items(p), rows(p)]).toEqual(before)
    expect(keeper.state().off.orNull()).toBe("inventory.db: SQLite error 19")
    store.close()
  })
  it("comes from the changes in a file of 0.3.0, which stays one that 0.3.0 can use", () => {
    const p = places()
    mkdirSync(p.data, { recursive: true, mode: 0o700 })
    withDb(factsPath(p), (db) => db.exec(OLD))
    chmodSync(factsPath(p), 0o600)
    const before = rows(p)
    const w = world(p)
    expect(w.warn).not.toHaveBeenCalled()
    const from = [
      ["release", "6.1", 1, 1],
      ["git", "2.2", 5, 5],
      ["uv", null, 1, 1],
    ]
    expect([items(p), rows(p)]).toEqual([from, before])
    w.store.close()
    expect(withDb(factsPath(p), (db) => db.prepare("PRAGMA user_version").get()?.user_version)).toBe(1)
    // A version of before notes a change, and doesn't know of the items. A later one kept a thing that this one doesn't know.
    withDb(factsPath(p), (db) =>
      db.exec(`INSERT INTO fact (at, kind, name, value, there) VALUES
        (7, 'tool', 'git', '2.3', 1), (7, 'tool', 'uv', NULL, 0), (7, 'tool', 'gh', '1.1', 1);
        INSERT INTO item VALUES ('later', 'thing', 'x', '{"a":1}', 3, 4)`),
    )
    const again = world(p)
    expect(items(p)).toEqual([
      ["thing", "x", 3, 4],
      ["release", "6.1", 1, 1],
      ["gh", "1.1", 7, 7],
      ["git", "2.3", 7, 7],
    ])
    again.store.close()
  })
  it("goes by the changes that a version of before noted, whatever they have in common with what was here", () => {
    const { p, keeper, store } = world()
    keeper.saw(look(1, { git: "2.1", uv: null, gh: "1.0", bun: null }))
    store.close()
    withDb(factsPath(p), (db) =>
      db.exec(`INSERT INTO fact (at, kind, name, value, there) VALUES
        (6, 'tool', 'git', NULL, 0), (7, 'tool', 'git', '2.1', 1), (1, 'tool', 'gh', '1.1', 1), (1, 'tool', 'bun', NULL, 0),
        (8, 'later', 'thing', 'x', 1)`),
    )
    const again = world(p)
    // One is back with the same version, two changed with no time between, and one is of a kind that only a later version knows.
    expect(items(p)).toEqual([
      ["release", "6.1", 1, 1],
      ["gh", "1.1", 1, 1],
      ["git", "2.1", 7, 7],
      ["uv", null, 1, 1],
    ])
    again.store.close()
  })
  it("keeps what is known of a thing over a start", () => {
    const { p, keeper, store } = world()
    keeper.saw(look(1, { git: "2.1" }))
    keeper.saw(look(2, { git: "2.1" }))
    const before = readItems(p)
      .orThrow()
      .map((i) => JSON.stringify([i.detail, i.since, i.seenAt]))
    store.close()
    const again = world(p)
    expect(
      readItems(p)
        .orThrow()
        .map((i) => JSON.stringify([i.detail, i.since, i.seenAt])),
    ).toEqual(before)
    again.store.close()
  })
  it("goes on with a detail that is broken", () => {
    const { p, keeper, store } = world()
    keeper.saw(look(1, { git: "2.1", uv: "1.0" }))
    withDb(factsPath(p), (db) =>
      db.exec("UPDATE item SET detail = 'x' WHERE name = 'git'; UPDATE item SET detail = '[1]' WHERE name = 'uv'"),
    )
    expect(
      readItems(p)
        .orThrow()
        .map((i) => i.detail),
    ).toEqual([{}, {}, {}])
    store.close()
  })
})

const TRIAL = { version: PROGRAM_VERSION, id: ID, startedAt: 1, crashes: 0 }
const pointAt = (p: Places, trial: object | null): void => {
  const plain = { updateVersion: 1, current: PROGRAM_VERSION, previous: null, pending: null, last: null }
  mkdirSync(p.state, { recursive: true, mode: 0o700 })
  put(pointerPath(p), JSON.stringify({ ...plain, trial }))
}
const statusIn = (p: Places) => JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
const node = async (launcher = None<number>(), local = `{"localVersion":1,"tools":false}`) => {
  const hub = await fakeHub()
  const p = joined(places(), hub.url)
  writePolicy(p)
  put(localPath(p), local)
  // A clock of its own, that stands still: a sample is kept for each minute, and a real one can end at any time.
  const at = Date.now()
  const read = (host: string) => Promise.resolve({ ...reading(host), at })
  const open = (limits: Partial<Limits> = { toolsMs: 0 }) =>
    openNode({ places: p, read, launcher, systemDirs: [], processes: noProcesses(), limits: { tellMs: 0, ...limits } })
  return { hub, p, open }
}
/** The changes of each request that told some. */
const toldIn = (histories: ReadonlyArray<HistoryRequest>) =>
  histories.flatMap(({ changes }) => (changes === null ? [] : [changes as ReadonlyArray<Change>]))
/** Only the tools of this folder are on the PATH. */
const toolFolder = () => {
  const dir = tempHome()
  vi.stubEnv("PATH", dir)
  // Nor are those of whoever runs the tests.
  vi.stubEnv("HOME", tempHome())
  return dir
}
const git = (p: Places) =>
  rows(p)
    .filter(([, name]) => name === "git")
    .map(([, , v]) => v)
describe("a node that keeps what the machine has", () => {
  afterEach(() => void vi.unstubAllEnvs())
  it("makes no file while its version is on trial, and starts once that has proven itself", async () => {
    const w = await node(Option(1))
    pointAt(w.p, TRIAL)
    const n = w.open({ firstLookMs: 0 })
    await n.sync()
    await n.sync()
    expect([existsSync(w.p.data), "inventory" in statusIn(w.p)]).toEqual([false, false])
    // Nor does it touch one that an earlier version left.
    const left = world(w.p)
    left.keeper.runs("0.0.1", 1)
    left.store.close()
    const before = readFileSync(factsPath(w.p))
    await n.sync()
    expect(readdirSync(w.p.data)).toEqual(["inventory.db"])
    expect(readFileSync(factsPath(w.p)).equals(before)).toBe(true)
    pointAt(w.p, null)
    await n.sync()
    await n.close()
    expect(rows(w.p).slice(0, 2)).toEqual([
      [1, "fleet-node", "0.0.1"],
      [expect.any(Number), "fleet-node", PROGRAM_VERSION],
    ])
  })
  it("asks no tool while its version is on trial, however long the hub is away", async () => {
    const dir = toolFolder()
    program(join(dir, "git"), `echo x >>'${dir}/ran'; echo git version 2.1`)
    const w = await node(Option(1), `{"localVersion":1}`)
    w.hub.answer = (_, res) => res.writeHead(500).end()
    pointAt(w.p, TRIAL)
    const n = w.open({ firstLookMs: 0 })
    await n.sync()
    await n.sync()
    await wait(300)
    expect([existsSync(join(dir, "ran")), existsSync(w.p.data)]).toEqual([false, false])
    pointAt(w.p, null)
    await n.sync()
    await vi.waitFor(() => expect(git(w.p)).toEqual(["2.1"]), PATIENT)
    await n.close()
  })
  it("keeps nothing, and says why, when local.json is no good", async () => {
    const w = await node(None(), "{")
    const n = w.open()
    await n.sync()
    await n.close()
    expect(existsSync(w.p.data)).toBe(false)
    expect(statusIn(w.p).inventory).toEqual({
      kept: 0,
      changedAt: null,
      here: 0,
      clones: { here: 0, why: null },
      agentSetup: { here: 0, why: null },
      agentSessions: { here: 0, why: null },
      agentRunning: { here: 0, why: null },
      counts: { notTold: null },
      off: "local.json is no good",
      notTold: null,
    })
  })
  it("looks at itself a minute after its start when no hub answers, then every 6 hours, and tells it later", async () => {
    const dir = toolFolder()
    program(join(dir, "git"), `echo x >>'${dir}/ran'; echo git version 2.1`)
    const ran = () => textOf(join(dir, "ran")).length / 2
    const w = await node(None(), `{"localVersion":1}`)
    w.hub.answer = (_, res) => res.writeHead(500).end()
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000)
    try {
      const n = w.open({})
      const at = async (ms: number, times: number) => {
        clock.mockReturnValue(1000 + ms)
        await n.sync()
        if (times > 0) await vi.waitFor(() => expect([ran(), git(w.p)]).toEqual([times, ["2.1"]]), PATIENT)
        // Time enough for a look that should not have begun.
        await wait(150)
        expect(ran()).toBe(times)
      }
      await at(0, 0)
      await at(59_999, 0)
      await at(60_000, 1)
      await at(60_000 + 6 * HOUR - 1, 1)
      await at(60_000 + 6 * HOUR, 2)
      expect([w.hub.histories, statusIn(w.p).why]).toEqual([[], expect.any(String)])
      w.hub.answer = null
      await vi.waitFor(async () => {
        await n.sync()
        expect(w.hub.histories.some((r) => r.inventory !== null)).toBe(true)
      }, PATIENT)
      expect(ran()).toBe(2)
      await n.close()
    } finally {
      clock.mockRestore()
    }
  })
  it("writes a tool that comes, changes and goes, and tells the hub each change with its date", async () => {
    const dir = toolFolder()
    const w = await node(None(), `{"localVersion":1}`)
    const n = w.open()
    const until = (is: ReadonlyArray<string>) =>
      vi.waitFor(async () => {
        await n.sync()
        expect(git(w.p)).toEqual(is)
      }, PATIENT)
    program(join(dir, "git"), "echo git version 2.1")
    await until(["2.1"])
    program(join(dir, "git"), "echo git version 2.2")
    await until(["2.1", "2.2"])
    rmSync(join(dir, "git"))
    await until(["2.1", "2.2", "gone"])
    await vi.waitFor(async () => {
      await n.sync()
      expect(toldIn(w.hub.histories).at(-1)?.at(-1)).toMatchObject({ name: "git", there: false })
    }, PATIENT)
    expect((await call(w.p, "inventory")).out).not.toContain("git")
    await n.close()
    // Both the inventory of now and the changes, each time that there was something new.
    const told = toldIn(w.hub.histories)
    expect(told.map((t) => t.filter((c) => c.name === "git").map((c) => c.value))).toEqual(
      expect.arrayContaining([["2.1"], ["2.1", "2.2"], ["2.1", "2.2", null]]),
    )
    expect(told.at(-1)).toEqual(readFacts(w.p).orThrow().toReversed())
    for (const r of w.hub.histories) {
      expect(Object.keys(r).toSorted()).toEqual([
        "changes",
        "counts",
        "epoch",
        "heal",
        "historyVersion",
        "inventory",
        "samples",
      ])
      if (r.inventory !== null) expect(Object.keys(r.inventory as object)).toEqual(["at", "osRelease", "tools"])
    }
    expect(Object.keys(w.hub.seen[0]!.body).toSorted()).toEqual(["node", "reading", "results", "syncVersion"])
  })
  it("writes the release and its own version, and no tool, with the tools turned off", async () => {
    program(join(toolFolder(), "git"), "echo 1.0")
    const w = await node()
    const n = w.open()
    await vi.waitFor(async () => {
      await n.sync()
      expect(rows(w.p).map(([, name]) => name)).toEqual(["fleet-node", "release"])
    }, PATIENT)
    await n.close()
  })
  it("syncs, takes orders and keeps samples when the inventory can't be kept", async () => {
    const w = await node()
    mkdirSync(factsPath(w.p), { recursive: true, mode: 0o700 })
    const order = refresh()
    w.hub.orders.push(order)
    const n = w.open()
    await n.sync()
    await n.sync()
    expect(w.hub.results.map((r) => [r.id, r.state])).toEqual([[order.id, "done"]])
    expect(statusIn(w.p)).toMatchObject({ why: null, history: { off: null }, inventory: { kept: 0 } })
    expect((await call(w.p, "status")).out).toContain("inventory off: inventory.db can't be used: it is not a file")
    await n.close()
    expect(withDb(storePath(w.p), (db) => db.prepare("SELECT count(*) AS n FROM sample").get()?.n)).toBe(1)
  })
  it.each([
    ["inventory", "history.db", "history"],
    ["history", "inventory.db", "inventory"],
  ] as const)("turns off only its %s when the owner says so", async (off, made, on) => {
    const w = await node(None(), `{"localVersion":1,"tools":false,"${off}":false}`)
    const n = w.open()
    await n.sync()
    await n.close()
    expect(readdirSync(w.p.data)).toEqual([made])
    const status = statusIn(w.p)
    expect([status[off]?.off, status[on]?.off]).toEqual(["local.json turns it off", null])
    expect((await call(w.p, "status")).out).toMatch(new RegExp(`^${off} +off: local.json turns it off$`, "m"))
  })
  it("says in `status` how many are kept and when the last was", async () => {
    const w = await node()
    expect((await call(w.p, "status")).out).not.toContain("inventory")
    const n = w.open({ toolsMs: DAY })
    await n.sync()
    await n.close()
    expect((await call(w.p, "status")).out).toMatch(
      /^inventory things here now: 1, changes kept on this machine: 1, the last \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/m,
    )
  })
})

describe("the changes that the hub is told", () => {
  const told = (k: ReturnType<typeof world>["keeper"], hasTools = true) => k.toTell(hasTools).orNull()
  it("are all of them, the oldest first, or those that are not of a tool when the tools are turned off", () => {
    const { p, keeper, store } = world()
    expect(told(keeper)).toBeNull()
    keeper.runs("1.0.0", T)
    keeper.saw(look(T + 1, { git: "2.1", uv: null }))
    // The clock was set back.
    keeper.saw(look(5, { git: "2.2", uv: null }))
    expect(told(keeper)).toEqual(readFacts(p).orThrow().toReversed())
    expect(told(keeper)?.map((c) => [c.at, c.name])).toEqual([
      [T, "fleet-node"],
      [T + 1, "release"],
      [T + 1, "git"],
      [T + 1, "uv"],
      [5, "git"],
    ])
    expect(told(keeper, false)?.map((c) => c.name)).toEqual(["fleet-node", "release"])
    store.close()
  })
  it("are the last 100, and the newest of each other thing", () => {
    const { keeper, store } = world()
    keeper.saw(look(1, { uv: "0.9", git: "1" }))
    keeper.saw(look(2, { uv: null, git: "1" }))
    for (let i = 3; i < 153; i++) keeper.runs(`1.0.${i}`, i)
    const all = told(keeper)!
    expect(all.slice(0, 4).map((c) => [c.at, c.name])).toEqual([
      [1, "release"],
      [1, "git"],
      [2, "uv"],
      [53, "fleet-node"],
    ])
    expect([all.length, all.at(-1)?.value]).toEqual([103, "1.0.152"])
    // Rows of tools don't take the place of the others.
    for (let i = 200; i < 320; i++) keeper.saw(look(i, { uv: null, git: `${i}` }))
    expect(told(keeper, false)).toHaveLength(101)
    expect(
      told(keeper)
        ?.map((c) => c.name)
        .slice(0, 4),
    ).toEqual(["release", "uv", "fleet-node", "git"])
    store.close()
  })
  it("are always a list that the contract takes, whatever a later version left in the file", () => {
    const { keeper, store } = world()
    const row = (i: number) => ({ at: i, kind: "tool", name: `thing-${i}`, value: "1", there: true })
    store
      .add([
        { ...row(0), name: "/no/plain/name" },
        { ...row(0), value: "x".repeat(65) },
      ])
      .orThrow()
    keeper.runs("1.0.0", 1)
    expect(told(keeper)).toHaveLength(1)
    // Nor of a kind that is not on the list, though the contract would take it.
    store.add([{ ...row(1), kind: "later" }]).orThrow()
    expect(told(keeper)).toHaveLength(1)
    store.add(Array.from({ length: 300 }, (_, i) => row(i + 2))).orThrow()
    expect(changesIn(told(keeper)).orThrow()).toHaveLength(MOST_CHANGES)
    expect(told(keeper)?.at(-1)?.name).toBe("thing-301")
    store.close()
  })
  it("are not told when they can't be read, and why is said once", () => {
    const { p, keeper, store, warn } = world()
    keeper.runs("1.0.0", T)
    withDb(factsPath(p), (db) => db.exec("ALTER TABLE fact RENAME TO other"))
    expect([told(keeper), told(keeper)]).toEqual([null, null])
    expect(keeper.state().notTold.orNull()).toMatch(/^inventory\.db: /)
    expect(warn.mock.calls.filter(([t]) => t.startsWith("the hub is not told of the changes"))).toHaveLength(1)
    withDb(factsPath(p), (db) => db.exec("ALTER TABLE other RENAME TO fact"))
    expect(told(keeper)).toHaveLength(1)
    expect(keeper.state().notTold.isNone()).toBe(true)
    // After the stop there is nothing to read, and that is nobody's fault.
    keeper.close()
    expect([told(keeper), keeper.state().notTold.orNull(), warn.mock.calls.length]).toEqual([null, null, 1])
  })
})
describe("a node that tells its changes", () => {
  afterEach(() => void vi.unstubAllEnvs())
  const names = (histories: ReadonlyArray<HistoryRequest>) => toldIn(histories).map((t) => t.map((c) => c.name))
  const syncs = async (n: ReturnType<typeof openNode>, times: number) => {
    for (let i = 0; i < times; i++) {
      await n.sync()
      await wait(30)
    }
  }
  it("tells them once after each start, and not again when nothing changed", async () => {
    const w = await node()
    const first = w.open()
    await until(first, () => expect(names(w.hub.histories).at(-1)).toEqual(["fleet-node", "release"]))
    await first.close()
    w.hub.histories.length = 0
    const second = w.open()
    await until(second, () => expect(names(w.hub.histories).length).toBeGreaterThan(0))
    await syncs(second, 6)
    await second.close()
    expect(names(w.hub.histories)).toEqual([["fleet-node", "release"]])
  })
  it("says in `status` that the hub doesn't take them, and goes on with the rest", async () => {
    const w = await node()
    w.hub.takesChanges = false
    const n = w.open({ toolsMs: 0 })
    await until(n, () => expect(statusIn(w.p).inventory?.notTold).toBe("the hub doesn't take the changes"))
    await until(n, () => expect(w.hub.histories.some((r) => r.inventory !== null)).toBe(true))
    await until(n, () => expect(rows(w.p)).toHaveLength(2))
    await syncs(n, 6)
    expect(toldIn(w.hub.histories)).toHaveLength(1)
    expect(statusIn(w.p)).toMatchObject({ why: null, history: { off: null, notTold: null }, inventory: { off: null } })
    expect((await call(w.p, "status")).out).toMatch(
      /^inventory things here now: 2, changes .*\. Not told to the hub: the hub doesn't take the changes$/m,
    )
    await n.close()
  })
  it("finds a tool that isn't on its PATH, keeps where it is, and tells the hub only its version", async () => {
    toolFolder()
    const bin = join(process.env.HOME!, ".local", "bin")
    const mine = tempHome()
    mkdirSync(bin, { recursive: true, mode: 0o755 })
    program(join(bin, "claude"), "echo 2.1.0")
    program(join(mine, "aider"), "echo aider 0.86.2")
    const w = await node(None(), JSON.stringify({ localVersion: 1, toolDirs: [mine, "no/full/path"] }))
    const n = w.open()
    await vi.waitFor(async () => {
      await n.sync()
      expect(
        toldIn(w.hub.histories)
          .at(-1)
          ?.map((c) => c.name),
      ).toEqual(expect.arrayContaining(["claude", "aider"]))
    }, PATIENT)
    await n.close()
    const here = readItems(w.p)
      .orThrow()
      .filter((i) => i.kind === "tool")
    expect(here.map((i) => [i.name, i.detail])).toEqual([
      ["aider", { path: join(mine, "aider"), agent: true }],
      ["claude", { path: join(bin, "claude"), agent: true }],
    ])
    const said = JSON.stringify([w.hub.histories, w.hub.seen])
    for (const no of [bin, mine, "claude/", "/claude", "detail", '"agent', "seenAt"]) expect(said).not.toContain(no)
    const status = (await call(w.p, "status")).out
    expect(status).toContain("ignored   in toolDirs of local.json: toolDirs[1]: it is not a full path")
    expect(status).toMatch(/^inventory things here now: 4, changes kept/m)
    expect(status).not.toContain(mine)
    chmodSync(mine, 0o777)
    expect((await call(w.p, "status")).out).toContain(`toolDirs of local.json: ${mine}: everybody can write to it`)
  })
  it("tells nothing of a tool once they are turned off, also of those that it kept before", async () => {
    program(join(toolFolder(), "git"), "echo 1.0")
    const w = await node()
    const left = world(w.p)
    left.keeper.saw(look(1, { git: "2.1" }))
    left.store.close()
    const n = w.open()
    await until(n, () =>
      expect(names(w.hub.histories).at(-1)).toEqual(expect.arrayContaining(["release", "fleet-node"])),
    )
    await syncs(n, 5)
    await n.close()
    expect(names(w.hub.histories).flat()).not.toContain("git")
    expect(git(w.p)).toEqual(["2.1"])
  })
  it("tells none with the inventory turned off, or while its version is on trial", async () => {
    const off = await node(None(), `{"localVersion":1,"tools":false,"inventory":false}`)
    const left = world(off.p)
    left.keeper.runs("0.0.1", 1)
    left.store.close()
    const n = off.open()
    await until(n, () => expect(off.hub.histories.some((r) => r.inventory !== null)).toBe(true))
    await syncs(n, 4)
    await n.close()
    expect(toldIn(off.hub.histories)).toEqual([])
    const trial = await node(Option(1))
    pointAt(trial.p, TRIAL)
    const t = trial.open()
    await syncs(t, 3)
    expect(trial.hub.histories).toEqual([])
    pointAt(trial.p, null)
    await until(t, () => expect(names(trial.hub.histories).length).toBeGreaterThan(0))
    await t.close()
    expect(names(trial.hub.histories)[0]).toEqual(["fleet-node"])
  })
  it("tells the samples and the inventory of now when the changes can't be read, and says so in `status`", async () => {
    const w = await node()
    const left = world(w.p)
    left.keeper.runs(PROGRAM_VERSION, 1)
    left.store.close()
    const n = w.open()
    // Before the first request is over, and so before anything was told.
    w.hub.answer = (_, res) => {
      withDb(factsPath(w.p), (db) => db.exec("ALTER TABLE fact RENAME TO other"))
      w.hub.answer = null
      res.end(JSON.stringify({ reading: "kept", orders: [] }))
    }
    await until(n, () => expect(w.hub.histories.some((r) => r.inventory !== null)).toBe(true))
    await until(n, () => expect(statusIn(w.p).inventory?.notTold).toMatch(/^inventory\.db: /))
    expect(toldIn(w.hub.histories)).toEqual([])
    expect(statusIn(w.p)).toMatchObject({ why: null, history: { off: null, notTold: null } })
    expect((await call(w.p, "status")).out).toMatch(/^inventory .*\. Not told to the hub: inventory\.db: /m)
    await n.close()
    expect(withDb(storePath(w.p), (db) => db.prepare("SELECT count(*) AS n FROM sample").get()?.n)).toBe(1)
  })
})

describe("fleet-node inventory", () => {
  /** A tool that changed, one that went away and one with no version, with the store still open as in a node that runs. */
  const running = () => {
    const w = world()
    const now = Date.now()
    w.keeper.runs("1.0.0", T)
    w.keeper.saw(look(T, { git: "2.1", uv: null, bun: "1.0" }))
    w.keeper.saw(look(now - 3 * DAY, { git: "2.2", uv: null }))
    w.keeper.saw(look(now - DAY, { git: "2.2", uv: null }))
    return { ...w, now }
  }
  const T_TEXT = "2026-01-02T03:04:05Z"
  const iso = (at: number) => new Date(at).toISOString().replace(/\.\d+Z/, "Z")
  it("tells what is here and since when, while a node holds the file", async () => {
    const { p, store, now } = running()
    const { code, out, err } = await call(p, "inventory")
    expect([code, err]).toEqual([0, ""])
    const seen = `seen ${iso(now - DAY)}`
    expect(out.split("\n")).toEqual([
      `os       release     6.1              since ${T_TEXT}  ${seen}`,
      `program  fleet-node  1.0.0            since ${T_TEXT}  ${seen}`,
      `tool     git         2.2              since ${iso(now - 3 * DAY)}  ${seen}  /srv/bin/git`,
      `tool     uv          gave no version  since ${T_TEXT}  ${seen}  /srv/bin/uv`,
    ])
    const seenAt = now - DAY
    expect(JSON.parse((await call(p, "inventory", "--json")).out)).toEqual({
      inventoryVersion: 1,
      here: [
        { kind: "os", name: "release", value: "6.1", since: T, detail: {}, seenAt },
        { kind: "program", name: "fleet-node", value: "1.0.0", since: T, detail: {}, seenAt },
        { kind: "tool", name: "git", value: "2.2", since: now - 3 * DAY, detail: { path: "/srv/bin/git" }, seenAt },
        { kind: "tool", name: "uv", value: null, since: T, detail: { path: "/srv/bin/uv" }, seenAt },
      ],
    })
    // The node goes on writing.
    store.add([]).orThrow()
    store.close()
  })
  it("shows a path with no sign in it that a terminal would act on", async () => {
    const { p, keeper, store } = world()
    keeper.saw(look(1, { git: "2.1" }, "6.1", "/srv/\u001b[2J"))
    expect((await call(p, "inventory")).out).toMatch(/ {2}\/srv\/\?\[2J\/git$/)
    store.close()
  })
  it("works out what is here from the changes in a file of 0.3.0, and makes no table in it", async () => {
    const p = places()
    mkdirSync(p.data, { recursive: true, mode: 0o700 })
    withDb(factsPath(p), (db) => db.exec(OLD))
    chmodSync(factsPath(p), 0o600)
    const before = readFileSync(factsPath(p))
    expect((await call(p, "inventory")).out.split("\n")).toEqual([
      "os    release  6.1              since 1970-01-01T00:00:00Z",
      "tool  git      2.2              since 1970-01-01T00:00:00Z",
      "tool  uv       gave no version  since 1970-01-01T00:00:00Z",
    ])
    const { here } = JSON.parse((await call(p, "inventory", "--json")).out) as { here: ReadonlyArray<unknown> }
    expect(here[1]).toEqual({ kind: "tool", name: "git", value: "2.2", since: 5, detail: {}, seenAt: null })
    expect([readFileSync(factsPath(p)).equals(before), readdirSync(p.data)]).toEqual([true, ["inventory.db"]])
  })
  it("tells the changes, the newest first, and only those of so many days", async () => {
    const { p, store, now } = running()
    const { code, out } = await call(p, "inventory", "--changes")
    expect(code).toBe(0)
    const lines = out.split("\n")
    expect(lines).toHaveLength(7)
    expect(lines.slice(0, 2)).toEqual([
      `${iso(now - DAY)}  tool     bun         went away`,
      `${iso(now - 3 * DAY)}  tool     git         2.2`,
    ])
    expect(lines.at(-1)).toBe(`${T_TEXT}  program  fleet-node  1.0.0`)
    const since = async (days: string) =>
      (JSON.parse((await call(p, "inventory", "--changes", "--since", days, "--json")).out) as { changes: unknown })
        .changes
    const gone = { at: now - DAY, kind: "tool", name: "bun", value: null, there: false }
    expect(await since("2")).toEqual([gone])
    expect(await since("4")).toEqual([
      gone,
      { at: now - 3 * DAY, kind: "tool", name: "git", value: "2.2", there: true },
    ])
    store.close()
    const none = places()
    const w = world(none)
    w.keeper.runs("1.0.0", T)
    w.store.close()
    expect(await call(none, "inventory", "--changes", "--since", "1")).toMatchObject({ code: 0, out: "no changes" })
  })
  it("reads the file of a node that was stopped, and leaves nothing beside it", async () => {
    const { p, store } = running()
    store.close()
    const before = readFileSync(factsPath(p))
    expect((await call(p, "inventory")).out).toContain("git")
    expect(readdirSync(p.data)).toEqual(["inventory.db"])
    expect(readFileSync(factsPath(p)).equals(before)).toBe(true)
  })
  it("gives 1 and says why when there is nothing to read, and makes nothing", async () => {
    const p = places()
    expect(await call(p, "inventory")).toMatchObject({
      ...{ code: 1, out: "" },
      err: expect.stringContaining("inventory.db can't be read: it is not there"),
    })
    expect(existsSync(p.data)).toBe(false)
    const old = places()
    mkdirSync(old.data, { recursive: true, mode: 0o700 })
    put(factsPath(old), "")
    expect(await call(old, "inventory")).toMatchObject({
      ...{ code: 1, err: expect.stringContaining("there is nothing in it yet") },
    })
    withDb(factsPath(old), (db) => db.exec("PRAGMA user_version = 2"))
    expect(await call(old, "inventory", "--json")).toMatchObject({
      ...{ code: 1, out: "" },
      err: expect.stringContaining("a newer version wrote it"),
    })
    writeFileSync(factsPath(old), "some text ".repeat(500))
    expect(await call(old, "inventory")).toMatchObject({ code: 1, err: expect.stringContaining("SQLite error 26") })
    expect(readFileSync(factsPath(old), "utf8")).toContain("some text")
  })
  it.each([
    ["days without the changes", ["inventory", "--since", "3"]],
    ["no number of days", ["inventory", "--changes", "--since", "soon"]],
    ["no days at all", ["inventory", "--changes", "--since", "0"]],
    ["a word too many", ["inventory", "git"]],
    ["its flags with another command", ["status", "--json"]],
    ["the changes of another command", ["status", "--changes"]],
  ])("gives 2 for %s", async (_, argv) => {
    const { p, store } = running()
    store.close()
    expect(await call(p, ...argv)).toMatchObject({ code: 2, out: "" })
  })
})
