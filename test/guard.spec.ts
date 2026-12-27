/** A history that throws, which the real one never should. The node goes on as if it had none. */
import { readFileSync } from "node:fs"

import { None } from "functype"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { History } from "../src/history"
import { type NodeStatus, openNode, statusPath } from "../src/node"
import { fakeHub, jobOrder, joined, places, reading, refresh, script, writePolicy } from "./fixture"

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
beforeEach(() => {
  bad.calls.clear()
  bad.asked.splice(0)
})

describe("a history that throws", () => {
  it.each(["open", "take", "state", "close", "epoch", "after"])(
    "in `%s` costs no sync, no order and no stop",
    async (name) => {
      bad.calls.add(name)
      const hub = await fakeHub()
      const p = joined(places(), hub.url)
      writePolicy(p, { long: script("setInterval(() => {}, 1000)") })
      const node = openNode({ places: p, read: (host) => Promise.resolve(reading(host)), limits: { tellMs: 0 } })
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
    },
  )
})
