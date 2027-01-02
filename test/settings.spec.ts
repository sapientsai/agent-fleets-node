/** What `status` says when `local.json` is another one than the node started with: what the running node does, and not the file. */
import { chmodSync, readFileSync, rmSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { localPath } from "../src/local"
import { type NodeStatus, statusPath } from "../src/node"
import { call, put } from "./fixture"
import { node, someSyncs, until } from "./home"

const CHANGED =
  "settings  local.json changed since the node started. It counts once the node is started again, and not before"
const CLONES = "clones    git clones here now"
const LOOKS = [CLONES, "agents    rule files", "sessions  sessions of", "running   agent programs"]
type World = Awaited<ReturnType<typeof node>>
const lines = async ({ p }: World) => (await call(p, "status")).out.split("\n")
const has = (all: ReadonlyArray<string>, start: string) => all.some((line) => line.startsWith(start))
const statusIn = ({ p }: World) => JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
const started = async (w: World) => {
  const n = w.open({ indexMs: 0 })
  await someSyncs(n)
  return n
}

describe("status, when local.json changed since the node started", () => {
  it("says so first, and that what was turned on is still off, until the node is started again", async () => {
    const w = await node({})
    const n = await started(w)
    expect((await lines(w))[0]).toMatch(/^joined/)
    w.settings({ sessionIndex: true })
    // The node doesn't read it while it runs.
    await someSyncs(n)
    const now = await lines(w)
    expect(now[0]).toBe(CHANGED)
    expect(now[1]).toMatch(/^joined/)
    expect(now).toContain("index     off: no session is opened")
    await n.close()
    const again = await started(w)
    await until(again, async () => expect(await lines(w)).toContain("index     on, files read: 0 of 0"))
    expect((await lines(w))[0]).toMatch(/^joined/)
    await again.close()
  })
  it("still shows what the running node does when that was turned off", async () => {
    const w = await node({}, { repoDirs: ["/srv/none"], sessionIndex: true })
    const n = await started(w)
    for (const off of [
      { inventory: false },
      { agentSetup: false, agentSessions: false, agentRunning: false, repoDirs: [] },
    ]) {
      w.settings(off)
      const now = await lines(w)
      expect(now[0]).toBe(CHANGED)
      for (const look of LOOKS) expect(has(now, look)).toBe(true)
      expect(has(now, "index     on")).toBe(true)
    }
    await n.close()
    const again = await started(w)
    const then = await lines(w)
    for (const look of [CHANGED, ...LOOKS, "index     on"]) expect(has(then, look)).toBe(false)
    // Turned on again in the file, they are still off.
    w.settings({ repoDirs: ["/srv/none"], sessionIndex: true })
    const last = await lines(w)
    expect(last[0]).toBe(CHANGED)
    for (const look of [...LOOKS, "index     on"]) expect(has(last, look)).toBe(false)
    await again.close()
  })
  it("shows none of the looks that need the inventory when that is off", async () => {
    const w = await node({}, { inventory: false, repoDirs: ["/srv/none"] })
    const n = await started(w)
    const now = await lines(w)
    expect(has(now, CHANGED)).toBe(false)
    for (const look of LOOKS) expect(has(now, look)).toBe(false)
    await n.close()
  })
  it("says it of a file that came, went away, is no good or can't be read, and not of the same one", async () => {
    const w = await node({})
    const path = localPath(w.p)
    const text = readFileSync(path, "utf8")
    const first = async () => (await lines(w))[0] === CHANGED
    const n = await started(w)
    put(path, "{")
    expect(await lines(w)).toContain(
      "local     nothing is done of its own accord once it is started again: local.json can't be used: it is not JSON",
    )
    expect(await first()).toBe(true)
    put(path, text)
    expect(await first()).toBe(false)
    chmodSync(path, 0o666)
    expect(await first()).toBe(true)
    rmSync(path)
    expect(await first()).toBe(true)
    await n.close()
    const none = await started(w)
    expect(await first()).toBe(false)
    for (const other of [text, "{"]) {
      put(path, other)
      expect(await first()).toBe(true)
    }
    await none.close()
    chmodSync(path, 0o666)
    const unread = await started(w)
    expect(await first()).toBe(false)
    rmSync(path)
    expect(await first()).toBe(true)
    await unread.close()
  })
  it("says what a node does that started with one that was no good", async () => {
    const w = await node({})
    put(localPath(w.p), "{")
    const n = await started(w)
    const bad = "local     nothing is done of its own accord: local.json can't be used: it is not JSON"
    expect(await lines(w)).toContain(bad)
    expect(statusIn(w).settings?.isOn).toBeNull()
    w.settings({ sessionIndex: true })
    const now = await lines(w)
    expect(now[0]).toBe(CHANGED)
    expect(now).toContain("index     off: no session is opened")
    expect(now).toContain("inventory off: local.json is no good")
    await n.close()
  })
  it("goes by the file when the node doesn't say what it started with", async () => {
    const w = await node({})
    const n = await started(w)
    await n.close()
    const { settings: _, ...before } = statusIn(w)
    put(statusPath(w.p), JSON.stringify(before))
    w.settings({ sessionIndex: true })
    const now = await lines(w)
    expect(now[0]).toMatch(/^joined/)
    expect(now).toContain("index     on, and none is read yet")
  })
  it("keeps nothing of what is in the file", async () => {
    const w = await node({}, { later: "hush-hush" })
    const n = await started(w)
    expect(statusIn(w).settings).toEqual({ mark: expect.stringMatching(/^[0-9a-f]{64}$/), isOn: expect.any(Object) })
    expect(readFileSync(statusPath(w.p), "utf8")).not.toContain("hush-hush")
    await n.close()
  })
})
