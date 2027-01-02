/** One sample a minute, from readings with made-up times. */
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as wait } from "node:timers/promises"

import type { HostReading } from "fleet-collector"
import { None, Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { PROGRAM_VERSION } from "../src/about"
import { type Sample, sampleIn } from "../src/contract"
import type { Places } from "../src/files"
import { openHistory, sampleOf, WRITE_EVERY_MS } from "../src/history"
import { loadLocal, localPath } from "../src/local"
import { type Limits, type NodeStatus, openNode, statusPath } from "../src/node"
import { pointerPath } from "../src/pointer"
import { storePath } from "../src/store"
import {
  call,
  fakeHub,
  jobOrder,
  joined,
  PATIENT,
  places,
  program,
  put,
  reading,
  refresh,
  script,
  tempHome,
  writePolicy,
} from "./fixture"

const T = 29_000_000 * 60_000
const LONG = 60 * 60_000
const at = (ms: number, percent = 50): HostReading => ({
  ...reading("box-a"),
  at: T + ms,
  ram: { usedBytes: percent, totalBytes: 100 },
})
const kept = (p: Places): ReadonlyArray<readonly [number, unknown]> => {
  const db = new DatabaseSync(storePath(p), { readOnly: true })
  try {
    return db
      .prepare("SELECT sample FROM sample ORDER BY seq")
      .all()
      .map((r) => JSON.parse(String(r.sample)) as { readonly at: number; readonly ram: unknown })
      .map((s) => [s.at - T, s.ram])
  } finally {
    db.close()
  }
}
const world = (p = places(), everyMs = LONG) => {
  const warn = vi.fn<(text: string) => void>()
  return { p, warn, history: openHistory(p, everyMs, warn) }
}
const card = (busyPercent: number | null, used: number | null, total: number | null) => ({
  ...{ name: null, memoryTotalBytes: total, memoryUsedBytes: used, busyPercent },
})

describe("a sample", () => {
  it("has the five shares with one decimal, and the highest among the cards", () => {
    const cpu = {
      ...{ threads: 1, cores: null, model: null, clockMhz: null, clockBasis: null },
      busyPercent: 12.3,
      busyAt: 1,
    }
    const r: HostReading = {
      ...at(0),
      ...{ cpu, ram: { usedBytes: 1, totalBytes: 3 }, disk: { usedBytes: 2, totalBytes: 3 } },
      gpu: { devices: [card(10, 1, 4), card(90, null, 4), card(null, 3, 4)] },
    }
    expect(sampleOf(r)).toEqual({ at: T, cpu: 12.3, ram: 33.3, disk: 66.7, gpu: 90, vram: 75 })
    expect(sampleIn({ seq: 1, ...sampleOf(r) }).isRight()).toBe(true)
  })
  it("has null for what is not known, and never a share of nothing or over 100", () => {
    const none = { at: T, cpu: null, ram: null, disk: null, gpu: null, vram: null }
    expect(sampleOf({ ...at(0), ram: null })).toEqual(none)
    expect(sampleOf({ ...at(0), ram: null, gpu: { devices: [card(null, null, 4), card(null, 1, 0)] } })).toEqual(none)
    expect(sampleOf(at(0, 104)).ram).toBe(100)
  })
})
describe("the history", () => {
  it("keeps the last reading of each minute, and at a stop the one that is not over", () => {
    const { p, history } = world()
    for (const [ms, n] of [
      [0, 1],
      [10_000, 2],
      [59_999, 3],
      [60_000, 4],
      [180_000, 5],
      [190_000, 6],
    ] as const)
      history.take(at(ms, n))
    expect(kept(p)).toEqual([])
    history.close()
    expect(kept(p)).toEqual([
      [59_999, 3],
      [60_000, 4],
      [190_000, 6],
    ])
  })
  it("writes every five minutes, in one go", () => {
    expect(WRITE_EVERY_MS).toBe(5 * 60_000)
    const clock = vi.spyOn(performance, "now").mockReturnValue(0)
    const { p, history } = world(places(), WRITE_EVERY_MS)
    const step = (ms: number) => {
      clock.mockReturnValue(ms)
      history.take(at(ms))
    }
    for (const ms of [0, 60_000, 120_000, 299_000]) step(ms)
    expect([kept(p).length, history.state().kept]).toEqual([0, 0])
    step(300_000)
    expect(kept(p).map(([ms]) => ms)).toEqual([0, 60_000, 120_000, 299_000])
    step(599_999)
    expect([kept(p).length, history.state().kept]).toEqual([4, 4])
    step(600_000)
    clock.mockRestore()
    expect(kept(p)).toHaveLength(6)
    history.close()
  })
  it("doesn't add a minute twice when the node starts again in it", () => {
    const { p, history } = world()
    history.take(at(1000, 1))
    history.close()
    const again = world(p).history
    again.take(at(2000, 2))
    again.take(at(60_000, 3))
    again.close()
    expect(kept(p)).toEqual([
      [1000, 1],
      [60_000, 3],
    ])
  })
  it("turns itself off when a write fails, says so once, and goes on taking readings", () => {
    const { p, warn, history } = world(places(), 0)
    const other = new DatabaseSync(storePath(p))
    other.exec("CREATE TRIGGER no BEFORE INSERT ON sample BEGIN SELECT raise(ABORT, 'no'); END")
    other.close()
    for (const ms of [0, 60_000, 120_000]) history.take(at(ms))
    history.close()
    const why = "history.db can't be written: SQLite error 19"
    expect(warn.mock.calls).toEqual([[`no history is kept until the next start: ${why}`]])
    expect([history.state().kept, history.state().off.orNull()]).toEqual([0, why])
    expect(kept(p)).toEqual([])
  })
  it("turns itself off when it can't be read, and says so once", () => {
    const { p, warn, history } = world(places(), 0)
    history.take(at(0))
    history.take(at(60_000))
    expect(history.after(0, 9).map((s) => s.at - T)).toEqual([0])
    const other = new DatabaseSync(storePath(p))
    other.exec("DROP TABLE sample")
    other.close()
    expect([history.after(0, 9), history.after(0, 9)]).toEqual([[], []])
    expect(warn.mock.calls).toEqual([
      ["no history is kept until the next start: history.db can't be read: SQLite error 1"],
    ])
  })
  it("is off, and says so once, when there is no store", () => {
    const none = vi.spyOn(process, "getBuiltinModule").mockReturnValue(undefined)
    const { p, warn, history } = world()
    none.mockRestore()
    for (const ms of [0, 60_000]) history.take(at(ms))
    history.close()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(history.state().off.orNull()).toBe("history.db can't be used: this Node has no SQLite")
    expect(existsSync(storePath(p))).toBe(false)
  })
})

const TRIAL = { version: PROGRAM_VERSION, id: "0b8f5a52-6c1e-4d3a-9f27-000000000001", startedAt: 1, crashes: 0 }
const pointAt = (p: Places, trial: object | null): void => {
  const plain = { updateVersion: 1, current: PROGRAM_VERSION, previous: null, pending: null, last: null }
  mkdirSync(p.state, { recursive: true, mode: 0o700 })
  put(pointerPath(p), JSON.stringify({ ...plain, trial }))
}
const node = async (launcher = None<number>(), local = "", limits: Partial<Limits> = {}) => {
  const hub = await fakeHub()
  const p = joined(places(), hub.url)
  writePolicy(p)
  if (local !== "") put(localPath(p), local)
  // With tools on, only made-up ones may be on the PATH.
  const isAsked = loadLocal(p).fold(
    () => false,
    (l) => l.tools,
  )
  if (isAsked && !process.env.PATH?.startsWith(tmpdir())) throw new Error("this test would ask the real tools")
  const minute = { now: 0 }
  const read = (host: string) => Promise.resolve({ ...at(minute.now * 60_000), host })
  const open = () => openNode({ systemDirs: [], places: p, read, launcher, limits: { historyMs: 0, ...limits } })
  const statusIs = () => JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
  return { hub, p, open, minute, statusIs }
}
describe("a node that keeps a history", () => {
  it("adds a sample of each minute, also while the hub is away, and writes the last at a stop", async () => {
    const w = await node()
    const n = w.open()
    await n.sync()
    w.minute.now = 1
    w.hub.close()
    await n.sync()
    expect(w.statusIs()).toMatchObject({ why: expect.any(String), history: { kept: 1, off: null } })
    await n.close()
    expect(kept(w.p).map(([ms]) => ms)).toEqual([0, 60_000])
    expect((await call(w.p, "status")).out).toContain("history   samples kept on this machine: 1")
  })
  it("makes nothing while its version is on trial, and starts once the trial is over", async () => {
    const w = await node(Option(1))
    pointAt(w.p, TRIAL)
    const n = w.open()
    await n.sync()
    expect([existsSync(w.p.data), "history" in w.statusIs()]).toEqual([false, false])
    expect((await call(w.p, "status")).out).toContain("history   none yet")
    pointAt(w.p, null)
    await n.sync()
    expect(w.statusIs().history).toEqual({ kept: 0, off: null, notTold: null })
    await n.close()
    expect(kept(w.p)).toHaveLength(1)
  })
  it("goes on when it is another version that is on trial", async () => {
    const w = await node(Option(1))
    pointAt(w.p, { ...TRIAL, version: "9.9.9" })
    await w.open().sync()
    expect(w.statusIs().history).toEqual({ kept: 0, off: null, notTold: null })
  })
  it("makes nothing while it can't tell whether it is on trial", async () => {
    const w = await node(Option(1))
    mkdirSync(w.p.state, { recursive: true, mode: 0o700 })
    put(pointerPath(w.p), "{")
    await w.open().sync()
    expect(existsSync(w.p.data)).toBe(false)
  })
  it.each([
    ["it is turned off", `{"localVersion":1,"history":false,"tools":false}`, "local.json turns it off"],
    ["local.json is no good", `{`, "local.json can't be used: "],
  ])("makes nothing when %s, and still syncs and takes orders", async (_, local, why) => {
    const w = await node(None(), local)
    const order = refresh()
    w.hub.orders.push(order)
    const n = w.open()
    await n.sync()
    await n.sync()
    expect(w.hub.results.map((r) => [r.id, r.state])).toEqual([[order.id, "done"]])
    expect(existsSync(storePath(w.p))).toBe(false)
    expect(w.statusIs().history?.off).toContain(why)
    expect((await call(w.p, "status")).out).toContain(`history   off: ${why}`)
  })
  it("syncs and takes orders when the store can't be made", async () => {
    const w = await node()
    mkdirSync(join(w.p.data, ".."), { recursive: true })
    put(w.p.data, "")
    const order = refresh()
    w.hub.orders.push(order)
    const n = w.open()
    await n.sync()
    await n.sync()
    expect(w.hub.results.map((r) => r.state)).toEqual(["done"])
    expect(w.statusIs()).toMatchObject({ why: null, history: { kept: 0, off: expect.any(String) } })
  })
  it("names in `status` what it doesn't know in local.json, and says when the file is no good", async () => {
    const w = await node(None(), `{"localVersion":1,"tools":false,"later":1}`)
    expect((await call(w.p, "status")).out).toContain("ignored   later in local.json (this version doesn't know it)")
    put(localPath(w.p), "{")
    expect((await call(w.p, "status")).out).toContain(
      "local     nothing is done of its own accord: local.json can't be used",
    )
  })
})

const FAST = { tellMs: 0 }
const TOOLS_ON = `{"localVersion":1}`
/** One made-up tool on the PATH, which writes down that it ran. */
const oneTool = () => {
  const dir = tempHome()
  program(join(dir, "git"), `echo x >>'${dir}/ran'; echo git version 2.43.0`)
  vi.stubEnv("PATH", dir)
  vi.stubEnv("HOME", tempHome())
  return () => (existsSync(join(dir, "ran")) ? readFileSync(join(dir, "ran"), "utf8").length / 2 : 0)
}
describe("a node that tells its history", () => {
  afterEach(() => void vi.unstubAllEnvs())
  it("tells the hub its samples and what the machine has, with the epoch of its database", async () => {
    const ran = oneTool()
    const w = await node(None(), TOOLS_ON, FAST)
    const n = w.open()
    await vi.waitFor(async () => {
      w.minute.now += 1
      await n.sync()
      expect(w.hub.histories.flatMap((r) => r.samples).length).toBeGreaterThan(1)
      expect(w.hub.histories.some((r) => r.inventory !== null)).toBe(true)
    }, PATIENT)
    await n.close()
    expect(w.hub.histories[0]?.samples).toEqual([])
    const seqs = w.hub.histories.flatMap((r) => r.samples).map((s) => (s as Sample).seq)
    expect(seqs).toEqual(seqs.map((_, i) => i + 1))
    const has = w.hub.histories.flatMap((r) => (r.inventory === null ? [] : [r.inventory]))
    expect(has).toEqual([
      { at: expect.any(Number), osRelease: expect.any(String), tools: [{ name: "git", version: "2.43.0" }] },
    ])
    expect(ran()).toBe(1)
    const db = new DatabaseSync(storePath(w.p), { readOnly: true })
    expect(new Set(w.hub.histories.map((r) => r.epoch))).toEqual(
      new Set([db.prepare("SELECT epoch FROM about").get()?.epoch]),
    )
    db.close()
  })
  it("never lets a sync wait for it, nor a stop", async () => {
    const w = await node(None(), "", FAST)
    w.hub.onHistory = () => null
    const n = w.open()
    // The hub never answers the history, so each of them would wait for its whole limit of 10 seconds.
    const began = performance.now()
    await n.sync()
    await vi.waitFor(() => expect(w.hub.histories).toHaveLength(1), PATIENT)
    for (let i = 0; i < 2; i += 1) await n.sync()
    await n.close()
    expect(performance.now() - began).toBeLessThan(9500)
    expect([w.hub.seen.length, w.hub.histories.length]).toEqual([3, 1])
  })
  it("tells nothing while on trial, or while the hub doesn't take its syncs", async () => {
    const ran = oneTool()
    const w = await node(Option(1), TOOLS_ON, FAST)
    pointAt(w.p, TRIAL)
    const n = w.open()
    await n.sync()
    pointAt(w.p, null)
    w.hub.answer = (_, res) => res.writeHead(500).end()
    await n.sync()
    // Time enough for a request that should not have been made.
    await wait(300)
    await n.close()
    expect([w.hub.histories, ran()]).toEqual([[], 0])
  })
  it("asks no tool while a job runs, and asks once it has ended", async () => {
    const ran = oneTool()
    const w = await node(None(), TOOLS_ON, FAST)
    const dir = tempHome()
    writePolicy(w.p, {
      wait: script(
        `setTimeout(process.exit, 180000); setInterval(() => require("fs").existsSync("${dir}/go") && process.exit(0), 20)`,
        180,
      ),
    })
    w.hub.orders.push(jobOrder("wait"))
    const n = w.open()
    await n.sync()
    await n.sync()
    expect(ran()).toBe(0)
    put(join(dir, "go"), "")
    await vi.waitFor(async () => {
      await n.sync()
      expect(ran()).toBe(1)
    }, PATIENT)
    await n.close()
  })
  it("says in `status` why the hub hasn't got it, and goes on with the rest", async () => {
    const w = await node(None(), "", FAST)
    w.hub.onHistory = () => 404
    const n = w.open()
    await vi.waitFor(async () => {
      await n.sync()
      expect(w.statusIs()).toMatchObject({ why: null, history: { off: null, notTold: "the hub takes no history" } })
    }, PATIENT)
    await n.close()
    expect((await call(w.p, "status")).out).toContain(
      "history   samples kept on this machine: 0. Not told to the hub: the hub takes no history",
    )
  })
  it("still tells what the machine has when it keeps no history", async () => {
    oneTool()
    const w = await node(None(), `{"localVersion":1,"history":false}`, FAST)
    const n = w.open()
    await vi.waitFor(async () => {
      await n.sync()
      expect(w.hub.histories.some((r) => r.inventory !== null)).toBe(true)
    }, PATIENT)
    await n.close()
    expect(w.hub.histories.flatMap((r) => r.samples)).toEqual([])
  })
})
