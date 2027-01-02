/**
 * A whole update, with the program as it is built, a launcher that is the real one but for its times, a made-up hub and a
 * registry on this machine. Each ends with the right version running, and one result.
 */
import { type ChildProcess, spawnSync } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { beforeAll, describe, expect, it, vi } from "vitest"

import { PROGRAM_VERSION } from "../src/about"
import { readAudit } from "../src/audit"
import type { OrderResult } from "../src/contract"
import { type Places, placesIn } from "../src/files"
import { pointerPath } from "../src/pointer"
import { approveAll, command, fakeHub, HANGS, high, joined, put, spawnGroup, tempHome, textOf } from "./fixture"
import { laterThan, packageOf, type Packed, registry, versionOf } from "./registry"

const [OLD, NEXT] = [PROGRAM_VERSION, laterThan(PROGRAM_VERSION)]
const PLAIN = { updateVersion: 1, current: OLD, previous: null, pending: null, trial: null, last: null }
/** The program as it is published, by version. Only the number in it is another. */
const real = (version: string): string => {
  const parts = built.split(`=\`${OLD}\``)
  expect(parts).toHaveLength(2)
  return parts.join(`=\`${version}\``)
}
let built = ""
beforeAll(() => {
  const dist = tempHome()
  const run = spawnSync("node_modules/.bin/tsdown", ["--out-dir", dist], {
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: "production" },
  })
  expect(run.status).toBe(0)
  built = readFileSync(join(dist, "cli.js"), "utf8")
}, 120_000)

/** A machine that runs this version under its launcher, and can get these versions. `after` is this test's own, since they run side by side. */
const world = async (after: (f: () => void) => void, packed: Readonly<Record<string, Packed>>) => {
  const [hub, npm, home] = [await fakeHub(), await registry(packed), tempHome()]
  const p: Places = joined(placesIn(home), hub.url)
  approveAll(p)
  const dir = join(p.code, "versions", OLD)
  mkdirSync(join(dir, "dist"), { recursive: true, mode: 0o700 })
  put(join(dir, "package.json"), JSON.stringify(packageOf(OLD)))
  put(join(dir, "dist/cli.js"), real(OLD))
  mkdirSync(p.state, { recursive: true, mode: 0o700 })
  put(pointerPath(p), JSON.stringify(PLAIN))
  const said: Array<string> = []
  const start = (): ChildProcess => {
    const { child, endAll } = spawnGroup(["--import", "tsx", "test/quick-launch.ts"], {
      env: { PATH: process.env.PATH, HOME: home, FLEET_NODE_REGISTRY: npm.url },
      stdio: ["ignore", "ignore", "pipe"],
    })
    child.stderr!.on("data", (b: Buffer) => void said.push(b.toString("utf8")))
    after(endAll)
    return child
  }
  const order = (version: string, { integrity }: Packed) => {
    const o = high("update-node", { args: { version, integrity } })
    hub.orders.push(o)
    return o
  }
  const pointer = () => JSON.parse(textOf(pointerPath(p))) as Record<string, unknown>
  const seen = () => hub.seen.map((s) => s.body.node as { programVersion: string; update: { state: string } | null })
  /** Waits until the hub has the result, and a while more, in which no other may come. */
  const only = async (): Promise<OrderResult> => {
    await vi.waitFor(() => expect(hub.results).not.toEqual([]), { timeout: 60_000, interval: 100 })
    const from = hub.seen.length
    await vi.waitFor(() => expect(hub.seen.length).toBeGreaterThan(from), { timeout: 60_000, interval: 100 })
    const told = readAudit(p)
      .orThrow()
      .filter((l) => l.event === "result")
    expect([hub.results.length, told.length]).toEqual([1, 1])
    return hub.results[0]!
  }
  /** The version that runs now, as the hub hears it. */
  const running = () => seen().at(-1)
  return { hub, npm, p, said, start, order, pointer, seen, only, running }
}
type World = Awaited<ReturnType<typeof world>>
const rolledBack = (w: World, why: string) => {
  expect(w.running()).toMatchObject({ programVersion: OLD, update: null })
  expect(w.pointer()).toMatchObject({ ...PLAIN, last: { version: NEXT, outcome: "rolled back", why } })
}

describe.concurrent("an update, from the order to its one result", { timeout: 150_000 }, () => {
  it("goes to a good version, which then does what it is told", async ({ onTestFinished }) => {
    const next = versionOf(NEXT, real(NEXT))
    const w = await world(onTestFinished, { [NEXT]: next })
    const { id } = w.order(NEXT, next)
    w.start()
    expect(await w.only()).toMatchObject({ id, state: "done", why: null, exitCode: null })
    expect(w.running()).toMatchObject({ programVersion: NEXT, update: null })
    expect(w.pointer()).toMatchObject({ ...PLAIN, current: NEXT, previous: OLD, last: { id, outcome: "done" } })
    const states = w.seen().map((n) => `${n.programVersion} ${n.update?.state ?? "-"}`)
    expect(states.filter((s, i) => s !== states[i - 1])).toEqual([
      `${OLD} -`,
      `${OLD} staged`,
      `${NEXT} trial`,
      `${NEXT} -`,
    ])
    expect(w.npm.asked).toHaveLength(1)
    // Its folder is the last thing that a program could have changed, so it still works after that.
    const more = command("exit 0")
    w.hub.orders.push(more)
    await vi.waitFor(() => expect(w.hub.results.at(-1)).toMatchObject({ id: more.id, state: "done" }), 60_000)
  })
  it("stays with the old one when the hash is wrong", async ({ onTestFinished }) => {
    const w = await world(onTestFinished, { [NEXT]: versionOf(NEXT, real(NEXT)) })
    w.order(NEXT, versionOf(NEXT, "what was approved"))
    w.start()
    expect(await w.only()).toMatchObject({ state: "failed", why: "the file is not the one that was approved" })
    expect([w.running()?.programVersion, w.pointer()]).toEqual([OLD, PLAIN])
  })
  it("goes back from one that crashes at its start", async ({ onTestFinished }) => {
    const bad = versionOf(NEXT, "process.exit(7)")
    const w = await world(onTestFinished, { [NEXT]: bad })
    w.order(NEXT, bad)
    w.start()
    const why = "it ended 3 times before it worked (exit 7)"
    expect(await w.only()).toMatchObject({ state: "failed", why: `rolled back: ${why}` })
    rolledBack(w, why)
  })
  it("goes back from one that hangs, also when it doesn't listen to SIGTERM", async ({ onTestFinished }) => {
    const bad = versionOf(NEXT, `process.on("SIGTERM", () => {}); ${HANGS}`)
    const w = await world(onTestFinished, { [NEXT]: bad })
    w.order(NEXT, bad)
    w.start()
    const why = "no good sync came within 0.2 minutes"
    expect(await w.only()).toMatchObject({ state: "failed", why: `rolled back: ${why}` })
    rolledBack(w, why)
  })
  it("goes back from a good one that the hub never answers, and tells the hub when it is there again", async ({
    onTestFinished,
  }) => {
    const next = versionOf(NEXT, real(NEXT))
    const w = await world(onTestFinished, { [NEXT]: next })
    w.order(NEXT, next)
    // From the first word of the new one on. Who waits for it to be staged, and only then turns the hub off, may come too late.
    w.hub.answer = (_, res) => {
      if (w.seen().some((n) => n.programVersion === NEXT)) res.writeHead(500).end()
      else res.end(JSON.stringify({ reading: "kept", orders: w.hub.orders }))
    }
    w.start()
    await vi.waitFor(() => expect(w.pointer().last).not.toBeNull(), { timeout: 60_000, interval: 50 })
    expect(w.seen().some((n) => n.programVersion === NEXT)).toBe(true)
    w.hub.answer = null
    const why = "no good sync came within 0.2 minutes"
    expect(await w.only()).toMatchObject({ state: "failed", why: `rolled back: ${why}` })
    rolledBack(w, why)
  })
  it("goes back when the power was cut during the trial", async ({ onTestFinished }) => {
    const bad = versionOf(NEXT, HANGS)
    const w = await world(onTestFinished, { [NEXT]: bad })
    w.order(NEXT, bad)
    const first = w.start()
    await vi.waitFor(() => expect(w.pointer().trial).not.toBeNull(), { timeout: 60_000, interval: 20 })
    const gone = new Promise((done) => first.once("exit", done))
    first.kill("SIGKILL")
    await gone
    expect(w.pointer().trial).not.toBeNull()
    w.start()
    const why = "the launcher was started again during the trial"
    expect(await w.only()).toMatchObject({ state: "failed", why: `rolled back: ${why}` })
    rolledBack(w, why)
  })
  it("refuses a version that is older", async ({ onTestFinished }) => {
    const old = versionOf("0.0.9", real("0.0.9"))
    const w = await world(onTestFinished, { "0.0.9": old })
    w.order("0.0.9", old)
    w.start()
    expect(await w.only()).toMatchObject({ state: "refused", why: `it runs ${OLD}, and only a newer version is taken` })
    expect([w.running()?.programVersion, w.pointer(), w.npm.asked]).toEqual([OLD, PLAIN, []])
  })
  it("waits for a command that runs, which then has its own result", async ({ onTestFinished }) => {
    const next = versionOf(NEXT, real(NEXT))
    const w = await world(onTestFinished, { [NEXT]: next })
    const first = command("sleep 1", { issuedAt: Date.now() - 9 })
    w.hub.orders.push(first)
    const { id } = w.order(NEXT, next)
    w.start()
    await vi.waitFor(() => expect(w.hub.results).toHaveLength(2), { timeout: 60_000, interval: 100 })
    expect(w.hub.results).toMatchObject([
      { id: first.id, state: "done" },
      { id, state: "done" },
    ])
    expect(w.running()?.programVersion).toBe(NEXT)
  })
  it("starts nothing when somebody else could have changed the program", async ({ onTestFinished }) => {
    const w = await world(onTestFinished, {})
    spawnSync("chmod", ["g+w", join(w.p.code, "versions")])
    const code = await new Promise((done) => w.start().once("exit", done))
    expect([code, w.hub.seen]).toEqual([1, []])
    expect(w.said.join("")).toContain("others can write to")
    expect(readdirSync(w.p.state)).toEqual(["update.json"])
  })
})
