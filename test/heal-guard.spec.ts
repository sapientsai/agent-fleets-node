/** Rules that throw, which the real ones never should. The node goes on as if it had none. */
import { readFileSync } from "node:fs"

import { beforeEach, describe, expect, it, vi } from "vitest"

import type { Healing, HealingOptions } from "../src/heal"
import { type NodeStatus, openNode, statusPath } from "../src/node"
import type { Job } from "../src/policy"
import { fakeHub, jobOrder, joined, places, reading, refresh, script, writePolicy } from "./fixture"

const bad = vi.hoisted(() => ({ call: "", asked: [] as Array<string> }))
vi.mock("../src/heal", async (load) => {
  const real = await load<typeof import("../src/heal")>()
  const call = <T>(name: string, value: T): T => {
    bad.asked.push(name)
    if (bad.call === name) throw new Error(`made up in ${name}`)
    return value
  }
  const check: Job = { program: process.execPath, args: ["-e", "0"], cwd: "/", timeoutSec: 5 }
  const openHealing = (o: HealingOptions): Healing => {
    call("open", 0)
    return {
      next: () => {
        call("next", undefined)
        if (bad.call === "ended" && !bad.asked.includes("ended")) o.run(check, () => call("ended", undefined))
      },
      states: () => call("states", []),
    }
  }
  return { ...real, openHealing }
})
beforeEach(() => {
  bad.asked.splice(0)
})

describe("rules that throw", () => {
  it.each(["open", "next", "states", "ended"])("in `%s` cost no sync, no order and no stop", async (name) => {
    bad.call = name
    const hub = await fakeHub()
    const p = joined(places(), hub.url)
    writePolicy(p, { long: script("setInterval(() => {}, 1000)") })
    const node = openNode({ places: p, read: (host) => Promise.resolve(reading(host)), limits: { tellMs: 0 } })
    await node.sync()
    await node.idle()
    const [first, long] = [refresh(), jobOrder("long")]
    hub.orders.push(first, long)
    await node.sync()
    await node.sync()
    const status = JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
    expect(status).toMatchObject({ why: null, reading: "kept", history: { off: null } })
    expect(status.heal?.off).toMatch(/^they (broke|could not)/)
    expect(hub.results.map((r) => [r.id, r.state])).toContainEqual([first.id, "done"])
    // The job that runs is still ended, and that is written down.
    await node.close()
    expect(readFileSync(`${p.state}/outbox.json`, "utf8")).toContain(long.id)
    expect(bad.asked).toContain(name)
  })
})
