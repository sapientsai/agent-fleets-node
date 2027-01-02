/** A history or an inventory that throws, which the real ones never should. The node goes on as if it had none. */
import { readFileSync } from "node:fs"

import { None } from "functype"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { History } from "../src/history"
import type { Keeper } from "../src/inventory"
import { type NodeStatus, openNode, statusPath } from "../src/node"
import {
  fakeHub,
  HOLDS,
  jobOrder,
  joined,
  noProcesses,
  PATIENT,
  places,
  reading,
  refresh,
  writePolicy,
} from "./fixture"

const bad = vi.hoisted(() => ({ calls: new Set<string>(), asked: [] as Array<string> }))
vi.mock("../src/history", async (load) => {
  const real = await load<typeof import("../src/history")>()
  const call = <T>(name: string, value: T): T => {
    bad.asked.push(name)
    if (bad.calls.has(name)) throw new Error(`made up in ${name}`)
    return value
  }
  const openHistory = (): History => {
    call("open", 0)
    return {
      take: () => call("take", undefined),
      state: () => call("state", { kept: 1, off: None<string>() }),
      close: () => call("close", undefined),
      get epoch() {
        return call("epoch", "7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27")
      },
      after: () => call("after", []),
    }
  }
  return { ...real, openHistory }
})
vi.mock("../src/inventory", async (load) => {
  const real = await load<typeof import("../src/inventory")>()
  const call = <T>(name: string, value: T): T => {
    bad.asked.push(name)
    if (bad.calls.has(name)) throw new Error(`made up in ${name}`)
    return value
  }
  const openInventory = (): Keeper => {
    call("openInventory", 0)
    return {
      saw: () => call("saw", undefined),
      sawClones: () => call("sawClones", undefined),
      sawSetup: () => call("sawSetup", undefined),
      forgetSetup: () => call("forgetSetup", undefined),
      sawSessions: () => call("sawSessions", undefined),
      forgetSessions: () => call("forgetSessions", undefined),
      sawRunning: () => call("sawRunning", undefined),
      forgetRunning: () => call("forgetRunning", undefined),
      runs: () => call("runs", undefined),
      toTell: () => call("toTell", None()),
      toCount: () => call("toCount", None()),
      state: () =>
        call("stateOfIt", {
          kept: 0,
          changedAt: None<number>(),
          here: 0,
          clones: 0,
          clonesFault: None<string>(),
          setup: 0,
          setupFault: None<string>(),
          sessions: 0,
          sessionsFault: None<string>(),
          running: 0,
          runningFault: None<string>(),
          off: None<string>(),
          notTold: None<string>(),
          countsNotTold: None<string>(),
        }),
      close: () => call("closeIt", undefined),
    }
  }
  return { ...real, openInventory }
})
beforeEach(() => {
  bad.calls.clear()
  bad.asked.splice(0)
})

const OF_INVENTORY = [
  "openInventory",
  "saw",
  "sawClones",
  "sawSetup",
  "sawSessions",
  "sawRunning",
  "runs",
  "toTell",
  "toCount",
  "stateOfIt",
  "closeIt",
]
const OF_LOOKS = OF_INVENTORY.filter((name) => name.startsWith("saw"))
describe("a history or an inventory that throws", () => {
  it.each(["open", "take", "state", "close", "epoch", "after", ...OF_INVENTORY])(
    "in `%s` costs no sync, no order and no stop",
    async (name) => {
      bad.calls.add(name)
      const hub = await fakeHub()
      const p = joined(places(), hub.url)
      writePolicy(p, { long: HOLDS })
      const node = openNode({
        places: p,
        read: (host) => Promise.resolve(reading(host)),
        processes: noProcesses(),
        limits: { tellMs: 0, firstLookMs: 0, clonesMs: 0 },
      })
      // Before any job, because it looks at the tools only while none runs.
      await node.sync()
      // The looks come one after the other, and nobody says how long each takes.
      if (OF_LOOKS.includes(name)) await vi.waitFor(() => expect(bad.asked).toContain(name), PATIENT)
      if (OF_INVENTORY.includes(name)) await vi.waitFor(() => expect(hub.histories.length).toBeGreaterThan(0), PATIENT)
      const [first, long] = [refresh(), jobOrder("long")]
      hub.orders.push(first, long)
      await node.sync()
      await node.sync()
      expect(JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus).toMatchObject({
        why: null,
        reading: "kept",
      })
      expect(hub.results.map((r) => [r.id, r.state])).toContainEqual([first.id, "done"])
      // The job that runs is still ended, and that is written down.
      await node.close()
      expect(readFileSync(`${p.state}/outbox.json`, "utf8")).toContain(long.id)
      expect(bad.asked).toContain(name)
      // One that throws costs the other nothing.
      expect(bad.asked).toContain(OF_INVENTORY.includes(name) ? "close" : "closeIt")
    },
  )
})
