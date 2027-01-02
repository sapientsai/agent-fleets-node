/** A whole node that mends its machine, with real jobs, a real log and a made-up hub. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

import { None, Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { PROGRAM_VERSION } from "../src/about"
import { append, auditPath } from "../src/audit"
import type { HealState } from "../src/contract"
import type { Places } from "../src/files"
import type { Rule } from "../src/heal"
import { localPath } from "../src/local"
import { type NodeStatus, openNode, statusPath } from "../src/node"
import { pointerPath } from "../src/pointer"
import { storePath } from "../src/store"
import {
  auditOf,
  call,
  fakeHub,
  HOLDS,
  jobOrder,
  joined,
  PATIENT,
  places,
  put,
  reading,
  script,
  tempHome,
  textOf,
  writePolicy,
} from "./fixture"
import { until } from "./home"

const MINUTE = 60_000
const rule: Rule = {
  ...{ name: "web", check: "web-up", fix: "web-restart" },
  ...{ everyMinutes: 1, failures: 1, cooldownMinutes: 5, mostPerDay: 2 },
}
const ID = "0b8f5a52-6c1e-4d3a-9f27-000000000001"
/** The check passes once `good` is there, and the fix makes it when `mends` is there. Both say that they ran. */
const world = async (heal: unknown = [rule], launcher = None<number>()) => {
  const hub = await fakeHub()
  const p = joined(places(), hub.url)
  const dir = tempHome()
  const at = (name: string): string => join(dir, name)
  const node = `const fs = require("fs"), at = (n) => ${JSON.stringify(dir)} + "/" + n;`
  const jobs = {
    "web-up": script(`${node} fs.appendFileSync(at("ran"), "check "); process.exit(fs.existsSync(at("good")) ? 0 : 3)`),
    "web-restart": script(
      `${node} fs.appendFileSync(at("ran"), "fix "); if (fs.existsSync(at("mends"))) fs.writeFileSync(at("good"), ""); if (fs.existsSync(at("slow"))) setTimeout(() => {}, 180000)`,
      180,
    ),
  }
  // A rule needs no word that lets a hub run jobs.
  writePolicy(p, jobs, "deny")
  put(localPath(p), JSON.stringify({ localVersion: 1, tools: false, heal }))
  const clock = { off: 0 }
  // A test may make two of these, and a clock on top of the other's would ask itself.
  vi.restoreAllMocks()
  const real = performance.now.bind(performance)
  vi.spyOn(performance, "now").mockImplementation(() => real() + clock.off)
  const wall = { off: 0 }
  const open = () =>
    openNode({
      ...{ places: p, read: (host: string) => Promise.resolve(reading(host)), launcher },
      now: () => Date.now() + wall.off,
    })
  /** So much later, one sync, and then all that comes of it. */
  const later = async (n: ReturnType<typeof open>, ms = MINUTE) => {
    clock.off += ms
    wall.off += ms
    await n.sync()
    await n.idle()
  }
  const lines = () => auditOf(p).filter((l) => String(l.event).startsWith("heal-"))
  const statusIs = () => JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
  return { hub, p, at, jobs, open, later, lines, statusIs, ran: () => textOf(at("ran")).trim() }
}
const pointAt = (p: Places, trial: object | null): void => {
  const plain = { updateVersion: 1, current: PROGRAM_VERSION, previous: null, pending: null, last: null }
  mkdirSync(p.state, { recursive: true, mode: 0o700 })
  put(pointerPath(p), JSON.stringify({ ...plain, trial }))
}
afterEach(() => void vi.restoreAllMocks())

describe("a node with a rule", () => {
  it("runs the fix after a failed check, writes it down first, and tells the hub how it is doing", async () => {
    const w = await world()
    put(w.at("mends"), "")
    const told = () => w.hub.histories.flatMap((r) => (r.heal === null ? [] : [r.heal as ReadonlyArray<HealState>]))
    const hears = (times: number) => until(n, () => expect(told()).toHaveLength(times))
    const n = w.open()
    await hears(1)
    await w.later(n)
    expect(w.ran()).toBe("check fix")
    expect(w.lines()).toEqual([
      { event: "heal-failing", rule: "web", at: expect.any(Number) },
      { event: "heal-fix", rule: "web", job: "web-restart", at: expect.any(Number) },
      { event: "heal-fixed", rule: "web", exitCode: 0, why: null, at: expect.any(Number) },
    ])
    await w.later(n)
    expect(w.ran()).toBe("check fix check")
    await hears(2)
    await w.later(n)
    await hears(3)
    await n.close()
    const how = { name: "web", failures: 0, ranToday: 1, lastRanAt: expect.any(Number) }
    expect(told()).toEqual([[], [{ ...how, state: "failing" }], [{ ...how, state: "ok" }]])
    expect(JSON.stringify(w.hub.histories)).not.toContain("web-")
    expect((await call(w.p, "status")).out).toContain(
      "heal      web: ok, failed checks in a row: 0, fixes in the last 24 hours: 1",
    )
  })
  it("goes on while the hub is away", async () => {
    const w = await world()
    w.hub.close()
    const n = w.open()
    await n.sync()
    await w.later(n)
    await n.close()
    expect(w.ran()).toBe("check fix")
  })
  it("gets no more fixes from a new database, or from starting again", async () => {
    const w = await world()
    for (let i = 0; i < 6; i += 1) {
      const n = w.open()
      await n.sync()
      await w.later(n, 6 * MINUTE)
      await n.close()
      rmSync(w.p.data, { recursive: true, force: true })
    }
    expect(w.ran().match(/fix/g)).toHaveLength(2)
    expect(w.lines().filter((l) => l.event === "heal-gave-up")).toHaveLength(1)
    expect(existsSync(storePath(w.p))).toBe(false)
  })
  it("runs nothing with an audit log that can't be read", async () => {
    const w = await world()
    append(w.p, { event: "started", at: 1 }).orThrow()
    appendFileSync(
      auditPath(w.p),
      `{"event":"heal-fix","rule":"web","job":"web-restart"}\n{"event":"started","at":1}\n`,
    )
    const n = w.open()
    await n.sync()
    await w.later(n)
    await n.close()
    expect(w.ran()).toBe("")
  })
  it("runs nothing while its version is on trial, and starts once the trial is over", async () => {
    const w = await world([rule], Option(1))
    pointAt(w.p, { version: PROGRAM_VERSION, id: ID, startedAt: 1, crashes: 0 })
    const n = w.open()
    await w.later(n)
    await w.later(n)
    expect([w.ran(), "heal" in w.statusIs()]).toEqual(["", false])
    pointAt(w.p, null)
    await w.later(n)
    await w.later(n)
    await n.close()
    expect(w.ran()).toBe("check fix")
  })
  it("lets an order wait while a fix runs, and a stop ends the fix and writes that down", async () => {
    const w = await world()
    put(w.at("slow"), "")
    const n = w.open()
    await n.sync()
    vi.mocked(performance.now).mockReturnValue(1e12)
    await n.sync()
    await vi.waitFor(() => expect(w.ran()).toBe("check fix"), PATIENT)
    writePolicy(w.p, w.jobs)
    const order = jobOrder("web-up")
    w.hub.orders.push(order)
    await n.sync()
    expect(auditOf(w.p).some((l) => l.id === order.id)).toBe(false)
    vi.restoreAllMocks()
    await n.close()
    expect(w.lines().at(-1)).toMatchObject({
      event: "heal-fixed",
      exitCode: null,
      why: "the node was stopped, and ended it",
    })
    expect(w.ran()).toBe("check fix")
  })
  it("starts no check while an order's job runs", async () => {
    const w = await world()
    writePolicy(w.p, { ...w.jobs, long: HOLDS })
    w.hub.orders.push(jobOrder("long"))
    const n = w.open()
    await n.sync()
    vi.mocked(performance.now).mockReturnValue(1e12)
    await n.sync()
    // Time enough for a check that should not have been started.
    await wait(300)
    vi.restoreAllMocks()
    await n.close()
    expect(w.ran()).toBe("")
  })
  it("never takes one from policy.json, and says why none counts when one is no good", async () => {
    const w = await world([{ ...rule, failures: 0 }])
    const n = w.open()
    await n.sync()
    await w.later(n)
    expect(w.ran()).toBe("")
    const why = "the failures of rule 1 of heal must be 1 to 10"
    expect(w.statusIs()).toMatchObject({ why: null, history: { off: null }, heal: { off: why, rules: [] } })
    expect((await call(w.p, "status")).out).toContain(`heal      off: ${why}`)
    await n.close()
    const v = await world([])
    const policy = JSON.parse(readFileSync(join(v.p.config, "policy.json"), "utf8")) as object
    put(join(v.p.config, "policy.json"), JSON.stringify({ ...policy, heal: [rule] }))
    const m = v.open()
    await m.sync()
    await v.later(m)
    await m.close()
    expect([v.ran(), v.statusIs().heal]).toEqual(["", { off: null, rules: [] }])
    expect((await call(v.p, "status")).out).toContain("heal      no rules")
  })
  it("says in `status` which one is off, and why", async () => {
    const w = await world([rule, { ...rule, name: "disk", check: "gone" }])
    const n = w.open()
    await n.sync()
    expect((await call(w.p, "status")).out).toContain("heal      web: not checked yet")
    await w.later(n)
    await w.later(n, 10_000)
    await n.sync()
    await n.close()
    expect((await call(w.p, "status")).out).toContain("heal      disk: off, policy.json has no job gone")
  })
})
