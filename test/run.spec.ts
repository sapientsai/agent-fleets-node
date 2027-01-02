/** The node against a made-up hub on loopback. */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { None, Option } from "functype"
import { describe, expect, it, vi } from "vitest"

import { aboutNode } from "../src/about"
import { append, auditPath, claim, claims } from "../src/audit"
import { configPath } from "../src/config"
import { MOST_BODY_BYTES, type OrderResult, resultIn } from "../src/contract"
import type { Places } from "../src/files"
import { ask } from "../src/hub"
import { bodyFrom, type FleetNode, type NodeStatus, openNode, runNode, statusPath } from "../src/node"
import { outboxPath } from "../src/outbox"
import {
  auditOf,
  CREDENTIAL,
  events,
  type FakeHub,
  fakeHub,
  holding,
  HOLDS,
  HOST_NAME,
  jobOrder,
  joined,
  PATIENT,
  places,
  reading,
  refresh,
  script,
  tempHome,
  writePolicy,
} from "./fixture"
import { until } from "./home"

const ABOUT = aboutNode(places(), None(), None())
const read = (host: string) => Promise.resolve(reading(host))
const setUp = async (jobs = {}, word = "allow") => {
  const hub = await fakeHub()
  const p = joined(places(), hub.url)
  writePolicy(p, jobs, word)
  return { hub, p, node: openNode({ places: p, read }) }
}
const statusOf = (p: Places) => JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
/** Syncs until the hub has this many results. */
const syncUntil = async (node: FleetNode, hub: FakeHub, n: number): Promise<void> =>
  vi.waitFor(
    async () => {
      await node.sync()
      expect(hub.results.length).toBeGreaterThanOrEqual(n)
    },
    { ...PATIENT, interval: 30 },
  )
/** Long enough for a job that should not have been started to leave its mark. */
const aWhile = () => new Promise((go) => setTimeout(go, 600))
/** A job that adds a line to a file each time it runs. */
const marker = (more = "") => {
  const file = join(tempHome(), "ran")
  const runs = (): number => (existsSync(file) ? readFileSync(file, "utf8").length : 0)
  return { file, runs, job: script(`require("fs").appendFileSync(${JSON.stringify(file)}, "x"); ${more}`) }
}

describe("a sync", () => {
  it("sends the reading with the credential, and says that all is well", async () => {
    const { hub, p, node } = await setUp()
    await node.sync()
    expect(hub.seen).toHaveLength(1)
    expect(hub.seen[0]).toMatchObject({ path: "/v1/sync", auth: `Bearer ${CREDENTIAL}` })
    expect(hub.seen[0]!.body).toMatchObject({ syncVersion: 1, reading: { host: HOST_NAME }, results: [] })
    expect(statusOf(p)).toMatchObject({ why: null, reading: "kept", ordersOff: null })
    expect(events(p)).toEqual(["started"])
  })
  it("goes on without a reading when none can be taken", async () => {
    const { hub, p } = await setUp()
    hub.orders.push(refresh())
    const node = openNode({ places: p, read: () => Promise.reject(new Error("no")) })
    await syncUntil(node, hub, 1)
    expect(hub.seen[0]!.body.reading).toBeNull()
    expect(hub.results[0]).toMatchObject({ state: "failed", why: "a reading could not be taken" })
  })
  it("takes a reading and sends it at once when it is asked to", async () => {
    const { hub, p, node } = await setUp()
    hub.orders.push(refresh())
    await node.sync()
    expect(hub.seen).toHaveLength(2)
    expect(hub.seen[1]!.body.reading).toMatchObject({ host: HOST_NAME })
    expect(hub.results).toMatchObject([{ state: "done", why: null }])
    expect(events(p)).toEqual(["started", "taken", "result"])
  })
  it.each([
    ["a refusal", 401, "the hub refused this node (401)"],
    ["a fault", 500, "the hub answered 500"],
  ])("keeps its results through %s, and runs nothing", async (_, code, why) => {
    const { hub, p, node } = await setUp({}, "deny")
    hub.orders.push(refresh())
    await node.sync()
    hub.answer = (_req, res) => void res.writeHead(code).end(JSON.stringify({ reading: "none", orders: [refresh()] }))
    await node.sync()
    await node.sync()
    expect(hub.seen.at(-1)!.body.results).toHaveLength(1)
    expect(statusOf(p).why).toBe(why)
    expect(auditOf(p).filter((l) => l.event === "result")).toHaveLength(1)
    hub.answer = null
    await node.sync()
    await node.sync()
    expect(hub.seen.at(-1)!.body.results).toEqual([])
    expect(statusOf(p).why).toBeNull()
  })
  it.each([
    ["no JSON", "hello"],
    ["another shape", '{"ok":true}'],
    ["too much", `"${"x".repeat(MOST_BODY_BYTES)}"`],
  ])("keeps its results when a 200 holds %s", async (_, text) => {
    const { hub, p, node } = await setUp({}, "deny")
    hub.orders.push(refresh())
    await node.sync()
    hub.answer = (_req, res) => void res.end(text)
    await node.sync()
    expect(statusOf(p).why).toMatch(/^the hub's answer is /)
    hub.answer = null
    await node.sync()
    expect(hub.results).toHaveLength(1)
  })
  it("follows no redirect, so the credential goes nowhere else", async () => {
    const [{ hub, p, node }, elsewhere] = [await setUp(), await fakeHub()]
    for (const code of [301, 302, 307, 308]) {
      hub.answer = (_req, res) => void res.writeHead(code, { location: `${elsewhere.url}v1/sync` }).end()
      await node.sync()
      expect(statusOf(p).why).toBe(`the hub answered ${code}`)
    }
    expect(elsewhere.seen).toEqual([])
  })
  it("gives up on a hub that doesn't answer, or isn't there", async () => {
    const hub = await fakeHub()
    hub.answer = () => undefined
    const o = { hub: hub.url, path: "v1/sync", body: "{}", credential: None<string>() } as const
    const why = async (more: object) =>
      (await ask({ ...o, ...more })).fold(
        (e) => e.message,
        () => "it answered",
      )
    expect(await why({ limitMs: 100 })).toBe("the hub did not answer in time")
    expect(await why({ hub: "http://127.0.0.1:1/" })).toMatch(/^the hub could not be reached \(/)
  })
  it("asks nothing with a node.json that isn't safe, and goes on when it is good again", async () => {
    const { hub, p, node } = await setUp()
    chmodSync(configPath(p), 0o644)
    await node.sync()
    expect([hub.seen.length, statusOf(p).why]).toEqual([0, "node.json can't be used: others can read it"])
    chmodSync(configPath(p), 0o600)
    await node.sync()
    expect(hub.seen).toHaveLength(1)
  })
  it("sends the oldest results that fit, and one in any case", () => {
    const result = (n: number, tail: string): OrderResult => ({
      ...{ id: `0b8f5a52-6c1e-4d3a-9f27-${String(n).padStart(12, "0")}`, state: "done", why: null },
      ...{ exitCode: 0, startedAt: 1, endedAt: 2, tail },
    })
    // One such byte takes six in JSON.
    const big = Array.from({ length: 40 }, (_, i) => result(i, "\u0001".repeat(2000)))
    const some = bodyFrom(Option(reading(HOST_NAME)), big, ABOUT)
    expect(Buffer.byteLength(some.body)).toBeLessThan(MOST_BODY_BYTES)
    expect(some.sent).toEqual(big.slice(0, some.sent.length).map((r) => r.id))
    expect(some.sent.length).toBeGreaterThan(15)
    expect(some.sent.length).toBeLessThan(32)
    expect(
      bodyFrom(
        None(),
        big.map((r) => ({ ...r, tail: "" })),
        ABOUT,
      ).sent,
    ).toHaveLength(32)
    expect(bodyFrom(None(), [], ABOUT).sent).toEqual([])
  })
  it("counts all of the body, and fills it as far as it goes", () => {
    const one = (n: number): OrderResult => ({
      ...{ id: `0b8f5a52-6c1e-4d3a-9f27-${String(n).padStart(12, "0")}`, state: "done", why: null },
      ...{ exitCode: 0, startedAt: 1, endedAt: 2, tail: "" },
    })
    const rest = Array.from({ length: 29 }, (_, i) => ({ ...one(i + 1), tail: "\u0001".repeat(1400) }))
    const from = (n: number) => bodyFrom(None(), [{ ...one(0), tail: "x".repeat(n) }, ...rest], ABOUT)
    // As much as fits beside the others, to the byte.
    const most = MOST_BODY_BYTES - 1 - Buffer.byteLength(from(0).body)
    expect([Buffer.byteLength(from(most).body), from(most).sent.length]).toEqual([MOST_BODY_BYTES - 1, 30])
    expect(from(most + 1).sent).toHaveLength(29)
  })
})

describe("an order", () => {
  it("runs its job once, though it is sent on every sync until the result is there", async () => {
    const held = holding()
    const m = marker(held.js)
    const { hub, p, node } = await setUp({ tests: m.job })
    hub.orders.push(jobOrder("tests"))
    for (const _ of [1, 2, 3, 4]) await node.sync()
    expect(hub.results).toEqual([])
    held.letGo()
    await syncUntil(node, hub, 1)
    // The hub lost it, and asks again.
    hub.results.length = 0
    await node.sync()
    await node.sync()
    expect(hub.results).toEqual([])
    expect(m.runs()).toBe(1)
    expect(events(p)).toEqual(["started", "taken", "result"])
  })
  it("never runs again after a restart", async () => {
    const m = marker()
    const { hub, p, node } = await setUp({ tests: m.job })
    hub.orders.push(jobOrder("tests"))
    await syncUntil(node, hub, 1)
    hub.results.length = 0
    rmSync(join(p.state, "claims"), { recursive: true })
    const next = openNode({ places: p, read })
    await next.sync()
    await next.sync()
    await aWhile()
    await next.close()
    expect([m.runs(), hub.results]).toEqual([1, []])
    expect(events(p)).toEqual(["started", "taken", "result", "started"])
  })
  it("is written down before it runs", async () => {
    const { hub, p } = await setUp()
    const file = join(tempHome(), "log")
    writePolicy(p, {
      look: script(`require("fs").copyFileSync(${JSON.stringify(auditPath(p))}, ${JSON.stringify(file)})`),
    })
    const order = jobOrder("look")
    hub.orders.push(order)
    await syncUntil(openNode({ places: p, read }), hub, 1)
    expect(hub.results).toMatchObject([{ state: "done" }])
    expect(readFileSync(file, "utf8")).toContain(`"event":"taken","id":"${order.id}"`)
  })
  it.each([
    ["denied", "deny", {}, "this machine's policy denies run-job"],
    [
      "for a job that isn't there",
      "allow",
      { args: { job: "other" } },
      "this machine's policy has no job of that name",
    ],
    ["for another host", "allow", { target: "box-b" }, "it is for another host"],
    ["expired", "allow", { issuedAt: 1, expiresAt: 2 }, "it has expired"],
    ["of an action that isn't known", "allow", { action: "shutdown" }, /^it is not a good order: action must be/],
    ["of another version", "allow", { actionVersion: 2 }, "it is not a good order: actionVersion is not 1"],
  ])("is refused and written down when it is %s", async (_, word, more, why) => {
    const m = marker()
    const { hub, p, node } = await setUp({ tests: m.job }, word)
    hub.orders.push(jobOrder("tests", more))
    await node.sync()
    await node.sync()
    await node.close()
    expect(hub.results).toMatchObject([
      { state: "refused", why: typeof why === "string" ? why : expect.stringMatching(why) },
    ])
    expect(resultIn(hub.results[0]).isRight()).toBe(true)
    expect([m.runs(), events(p)]).toEqual([0, ["started", "result"]])
  })
  it("finds the policy as it is now", async () => {
    const { hub, p, node } = await setUp({}, "deny")
    writePolicy(p)
    hub.orders.push(refresh())
    await node.sync()
    chmodSync(join(p.config, "policy.json"), 0o666)
    hub.orders.push(refresh())
    await node.sync()
    await node.sync()
    expect(hub.results.map((r) => r.state)).toEqual(["done", "refused"])
  })
  it("doesn't hold up the others when it is bad, and is only written down when it has no good id", async () => {
    const { hub, p, node } = await setUp()
    hub.orders.push(null, { ...refresh(), id: "../../x" }, refresh())
    await node.sync()
    await node.sync()
    expect(hub.results).toMatchObject([{ state: "done" }])
    // Each once, however often it is sent.
    expect(events(p).filter((e) => e === "bad-order")).toHaveLength(2)
    expect(claims(p)).toHaveLength(1)
  })
  it("waits with no line while a job runs, and the syncs and a refresh do not", async () => {
    const m = marker()
    const { hub, p, node } = await setUp({ long: HOLDS, tests: m.job })
    const [long, late] = [jobOrder("long", { issuedAt: Date.now() - 9 }), jobOrder("tests")]
    // The older one goes first, whatever the sequence that they came in.
    hub.orders.push(late, long)
    await node.sync()
    expect(auditOf(p).at(-1)).toMatchObject({ event: "taken", id: long.id })
    hub.orders.push(refresh())
    await node.sync()
    expect(hub.results).toHaveLength(1)
    expect(JSON.stringify(auditOf(p))).not.toContain(late.id)
    expect(claims(p)).not.toContain(late.id)
    await node.close()
    expect(auditOf(p).at(-1)).toMatchObject({ result: { state: "failed", why: "the node was stopped, and ended it" } })
    // The next one tells it, and then takes the one that waited.
    const next = openNode({ places: p, read })
    await syncUntil(next, hub, 3)
    expect(hub.results.map((r) => r.id)).toEqual([hub.results[0]!.id, long.id, late.id])
    expect(m.runs()).toBe(1)
  })
  it("that expired while it waited is refused when its turn comes", async () => {
    const m = marker()
    const { hub, node } = await setUp({ long: script("setTimeout(() => {}, 700)"), tests: m.job })
    const at = Date.now()
    hub.orders.push(jobOrder("long", { issuedAt: at - 9 }), jobOrder("tests", { issuedAt: at, expiresAt: at + 300 }))
    await syncUntil(node, hub, 2)
    expect(hub.results[1]).toMatchObject({ state: "refused", why: "it has expired" })
    expect(m.runs()).toBe(0)
  })
  it("runs once when two nodes share a folder", async () => {
    const m = marker("setTimeout(() => {}, 300)")
    const { hub, p, node } = await setUp({ tests: m.job })
    const other = openNode({ places: p, read })
    hub.orders.push(jobOrder("tests"), jobOrder("tests"), jobOrder("tests"))
    const both = { sync: async () => void (await Promise.all([node.sync(), other.sync()])) }
    await until(both, () => expect(hub.results.length).toBeGreaterThanOrEqual(3))
    for (const _ of [1, 2, 3]) await both.sync()
    await Promise.all([node.close(), other.close()])
    expect(m.runs()).toBe(3)
  })
})

describe("a node that can't write", () => {
  it("runs nothing, refuses nothing and still sends its reading", async () => {
    const m = marker()
    const { hub, p } = await setUp({ tests: m.job })
    rmSync(auditPath(p))
    mkdirSync(auditPath(p))
    const node = openNode({ places: p, read })
    hub.orders.push(jobOrder("tests"), refresh())
    await node.sync()
    await node.sync()
    await node.close()
    expect([m.runs(), hub.results, claims(p)]).toEqual([0, [], []])
    expect(hub.seen.at(-1)!.body.reading).toMatchObject({ host: HOST_NAME })
    expect(statusOf(p).ordersOff).toMatch(/^the audit log can't be used/)
  })
  it("runs nothing more once a line fails, though the log was good at the start", async () => {
    const m = marker()
    const { hub, p, node } = await setUp({ tests: m.job })
    chmodSync(auditPath(p), 0o400)
    if (process.getuid?.() === 0) return
    hub.orders.push(jobOrder("tests"), refresh())
    await node.sync()
    // With the line written after the start, the job would be under way by now.
    await aWhile()
    chmodSync(auditPath(p), 0o600)
    await node.sync()
    await node.close()
    expect([m.runs(), hub.results, events(p)]).toEqual([0, [], ["started"]])
    expect(statusOf(p).ordersOff).toMatch(/^the audit log can't be written/)
    // The one that it had claimed is given up when it starts again. The other was never touched.
    const next = openNode({ places: p, read })
    await syncUntil(next, hub, 2)
    expect(hub.results.map((r) => [r.state, r.why])).toEqual([
      ["failed", "the node stopped before it ran"],
      ["done", null],
    ])
    expect(m.runs()).toBe(0)
  })
  it("takes no orders over a log with a line that it can't read", async () => {
    const m = marker()
    const { hub, p } = await setUp({ tests: m.job })
    appendFileSync(auditPath(p), "what?\n")
    append(p, { event: "started", at: 1 }).orThrow()
    const node = openNode({ places: p, read })
    hub.orders.push(jobOrder("tests"))
    await node.sync()
    expect([m.runs(), hub.results]).toEqual([0, []])
    expect(statusOf(p).ordersOff).toBe("the audit log can't be used: it has a line that can't be read")
  })
})

describe("whether the node works", () => {
  it("is so once the hub took a sync, and not before", async () => {
    const { hub, node } = await setUp()
    expect(node.isHealthy()).toBe(false)
    hub.answer = (_req, res) => void res.writeHead(500).end()
    await node.sync()
    hub.answer = (_req, res) => void res.end('{"no":"answer"}')
    await node.sync()
    expect(node.isHealthy()).toBe(false)
    hub.answer = null
    await node.sync()
    expect(node.isHealthy()).toBe(true)
  })
  it("is not so while it takes no orders, though it syncs", async () => {
    const { hub, p } = await setUp()
    appendFileSync(auditPath(p), "what?\n")
    append(p, { event: "started", at: 1 }).orThrow()
    const node = openNode({ places: p, read })
    await node.sync()
    expect([hub.seen.length, node.isHealthy()]).toEqual([1, false])
  })
  it("is no longer so once an order can't be written down", async () => {
    const { hub, p, node } = await setUp()
    await node.sync()
    expect(node.isHealthy()).toBe(true)
    rmSync(auditPath(p))
    mkdirSync(auditPath(p))
    hub.orders.push(refresh())
    await node.sync()
    expect(node.isHealthy()).toBe(false)
  })
  it("answers no second order after one that couldn't be written down, not even to refuse it", async () => {
    const { hub, p, node } = await setUp()
    rmSync(auditPath(p))
    mkdirSync(auditPath(p))
    const [first, second] = [refresh({ action: "paint-the-moon" }), refresh({ action: "paint-the-moon" })]
    hub.orders.push(first, second)
    await node.sync()
    await node.sync()
    expect(hub.results.map((r) => r.id)).toEqual([first.id])
  })
})

describe("files that a newer version wrote", () => {
  it("keep an older one neither from its orders nor from its hub", async () => {
    const m = marker()
    const { hub, p } = await setUp({ tests: m.job })
    append(p, { event: "started", at: 1 }).orThrow()
    appendFileSync(auditPath(p), '{"event":"moon","at":2}\n')
    const add = (path: string, more: object) =>
      writeFileSync(path, JSON.stringify({ ...(JSON.parse(readFileSync(path, "utf8")) as object), ...more }))
    add(configPath(p), { moons: 1 })
    add(join(p.config, "policy.json"), {
      actions: { "refresh-reading": "allow", "run-job": "allow", "paint-the-moon": "approve" },
    })
    hub.orders.push(jobOrder("tests"))
    // The log writes each level to stderr.
    const noted = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const node = openNode({ places: p, read })
    await syncUntil(node, hub, 1)
    hub.orders.push(refresh())
    await syncUntil(node, hub, 2)
    const said = noted.mock.calls.flat().map(String)
    noted.mockRestore()
    expect([m.runs(), node.isHealthy(), hub.results.map((r) => r.state)]).toEqual([1, true, ["done", "done"]])
    expect(said.filter((t) => t.includes("paint-the-moon"))).toHaveLength(1)
  })
})

describe("a node that starts again after a crash", () => {
  const left = async () => {
    const { hub, p } = await setUp()
    const order = jobOrder("tests")
    claim(p, order.id).orThrow()
    append(p, { event: "taken", id: order.id, action: "run-job", job: "tests", at: Date.now() }).orThrow()
    return { hub, p, order }
  }
  it("says of a job that ran that it may have gone on, once", async () => {
    const { hub, p, order } = await left()
    const node = openNode({ places: p, read })
    await node.sync()
    await node.sync()
    expect(hub.results).toMatchObject([
      { id: order.id, state: "failed", why: "the node stopped while it ran, and the job may have gone on" },
    ])
    await openNode({ places: p, read }).sync()
    expect(hub.results).toHaveLength(1)
  })
  it("leaves a job alone that another node is still running", async () => {
    const { hub, p, order } = await left()
    writeFileSync(join(p.state, "claims", order.id), String(process.ppid))
    const node = openNode({ places: p, read })
    await node.sync()
    expect(hub.results).toEqual([])
    // It came to its end, and was told by the one that had it.
    writeFileSync(join(p.state, "claims", order.id), "4194999")
    await node.sync()
    expect(hub.results).toHaveLength(1)
  })
  it("closes a line that was cut off, and sends results that never got into the outbox", async () => {
    const { hub, p, node } = await setUp({}, "deny")
    hub.orders.push(refresh())
    await node.sync()
    rmSync(outboxPath(p))
    appendFileSync(auditPath(p), '{"event":"ta')
    await openNode({ places: p, read }).sync()
    expect(hub.results).toHaveLength(1)
    expect(readFileSync(auditPath(p), "utf8")).toContain('"event":"torn"')
    expect(statusOf(p).ordersOff).toBeNull()
  })
})

describe("the loop", () => {
  it("ends at once when it is stopped between two syncs", async () => {
    const { hub, p } = await setUp()
    const stop = new AbortController()
    // The next sync is further away than this test may take.
    const over = runNode({ places: p, read, stop: stop.signal, everyMs: 180_000 })
    await vi.waitFor(() => expect(statusOf(p).why).toBeNull(), PATIENT)
    stop.abort()
    await over
    expect(hub.seen).toHaveLength(1)
  })
  it("asks again and again, and ends its job when it is stopped", async () => {
    const { hub, p } = await setUp({ long: HOLDS })
    hub.orders.push(jobOrder("long"))
    const stop = new AbortController()
    const over = runNode({ places: p, read, stop: stop.signal, everyMs: 50 })
    await vi.waitFor(() => expect(hub.seen.length).toBeGreaterThan(3), PATIENT)
    stop.abort()
    await over
    expect(auditOf(p).at(-1)).toMatchObject({ event: "result", result: { state: "failed" } })
    const n = hub.seen.length
    await new Promise((go) => setTimeout(go, 150))
    expect(hub.seen).toHaveLength(n)
  })
})
