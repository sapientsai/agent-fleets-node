/** An update of this program, up to the switch, and what is told of it after that. The launcher's part is made up here. */
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { None, Option } from "functype"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { PROGRAM_VERSION } from "../src/about"
import { append, auditPath, readAudit } from "../src/audit"
import type { Order } from "../src/contract"
import { readItems, RUNNING } from "../src/facts"
import type { Places } from "../src/files"
import { type Limits, openNode } from "../src/node"
import { loadPointer, pointerPath } from "../src/pointer"
import type { ProcessSource } from "../src/running"
import { REGISTRY_ENV, stage } from "../src/stage"
import { compareVersions, isNodeFor } from "../src/version"
import {
  approveAll,
  command,
  fakeHub,
  high,
  joined,
  noProcesses,
  places,
  put,
  reading,
  refresh,
  tempHome,
} from "./fixture"
import { integrityOf, laterThan, pack, type Packed, packageOf, registry, type Registry, versionOf } from "./registry"

const PLAIN = { updateVersion: 1, current: PROGRAM_VERSION, previous: null, pending: null, trial: null, last: null }
const NEXT = laterThan(PROGRAM_VERSION)
const LATER = laterThan(PROGRAM_VERSION, 2)
const GOOD = versionOf(NEXT, "made up")
const point = (p: Places, more: object = {}): void => {
  mkdirSync(p.state, { recursive: true, mode: 0o700 })
  put(pointerPath(p), JSON.stringify({ ...PLAIN, ...more }))
}
const pointer = (p: Places) => JSON.parse(readFileSync(pointerPath(p), "utf8")) as Record<string, unknown>
/** In no order: as text, 0.10.0 comes before 0.8.0. */
const versionsOf = (p: Places): ReadonlySet<string> => {
  const dir = join(p.code, "versions")
  return new Set(existsSync(dir) ? readdirSync(dir) : [])
}
const updateTo = (version: string, { integrity }: Packed, more: object = {}): Order =>
  high("update-node", { args: { version, integrity }, ...more })
const lines = (p: Places) => readAudit(p).orThrow()
/** What must come, comes: this is only for one that never does. So a machine that is slow for a while fails no test. */
const PATIENT = { timeout: 30_000 }

const kept = process.env[REGISTRY_ENV]
let npm: Registry
beforeEach(async () => {
  npm = await registry({ [NEXT]: GOOD })
  process.env[REGISTRY_ENV] = npm.url
})
afterEach(() => {
  if (kept === undefined) delete process.env[REGISTRY_ENV]
  else process.env[REGISTRY_ENV] = kept
})

/** A node that a launcher started, with its hub. */
const world = async (
  more: {
    readonly pointer?: object
    readonly launcher?: Option<number>
    readonly limits?: Partial<Limits>
    readonly processes?: Partial<ProcessSource>
  } = {},
) => {
  const hub = await fakeHub()
  const p = joined(places(), hub.url)
  approveAll(p)
  point(p, more.pointer)
  const [leave, confirm] = [vi.fn<() => void>(), vi.fn<() => void>()]
  const open = () =>
    openNode({
      ...{ places: p, read: (host: string) => Promise.resolve(reading(host)), leave, confirm },
      ...{ launcher: more.launcher ?? Option(1), limits: more.limits ?? {} },
      processes: more.processes ?? noProcesses(),
    })
  return { hub, p, open, leave, confirm }
}
type World = Awaited<ReturnType<typeof world>>
/** The one result of an order, once the hub has it. */
const resultOf = async ({ hub }: World, node: ReturnType<typeof openNode>, order: Order) => {
  await vi.waitFor(async () => {
    await node.sync()
    expect(hub.results.map((r) => r.id)).toContain(order.id)
  }, PATIENT)
  return hub.results.filter((r) => r.id === order.id)
}

describe("an order to update", () => {
  it("puts the new version in its folder, asks for the switch, tells the hub, and ends this one", async () => {
    const w = await world({ pointer: { previous: "0.0.9", more: 1 } })
    const order = updateTo(NEXT, GOOD)
    const waiting = refresh({ issuedAt: Date.now() + 1 })
    w.hub.orders.push(order)
    const node = w.open()
    await node.sync()
    w.hub.orders.push(waiting)
    await vi.waitFor(() => expect(w.leave).toHaveBeenCalledOnce(), PATIENT)
    expect(npm.asked).toEqual([`/fleet-node/-/fleet-node-${NEXT}.tgz`])
    expect(pointer(w.p)).toEqual({ ...PLAIN, previous: "0.0.9", more: 1, pending: { version: NEXT, id: order.id } })
    const dir = join(w.p.code, "versions", NEXT)
    expect(versionsOf(w.p)).toEqual(new Set([NEXT]))
    expect(readdirSync(dir, { recursive: true }).map(String).toSorted()).toEqual([
      ...["LICENSE", "dist", "dist/cli.js", "package.json"],
    ])
    expect(readFileSync(join(dir, "dist/cli.js"), "utf8")).toBe("made up")
    expect([statSync(dir).mode & 0o777, statSync(join(dir, "dist/cli.js")).mode & 0o777]).toEqual([0o700, 0o600])
    // The last thing that it says. It takes no order any more, not even one that came with the answer.
    expect(w.hub.seen.at(-1)!.body.node).toMatchObject({ update: { state: "staged", version: NEXT } })
    expect(lines(w.p).map((l) => [l.event, "id" in l ? l.id : null])).toEqual([
      ["started", null],
      ["taken", order.id],
    ])
    expect(w.hub.results).toEqual([])
    await node.close()
  })
  it("looks for no running agent once it is about to end", async () => {
    const proc = join(tempHome(), "proc")
    const limits = { firstLookMs: 0, runningMs: 0 }
    const w = await world({ limits, processes: { platform: "linux", proc } })
    const seen = () =>
      readItems(w.p)
        .orThrow()
        .filter((i) => i.kind === RUNNING).length
    const runs = () => {
      mkdirSync(join(proc, "10"), { recursive: true })
      writeFileSync(join(proc, "10/stat"), `10 (claude) S 1 ${"0 ".repeat(17)}1 0`)
    }
    w.hub.orders.push(updateTo(NEXT, GOOD))
    const node = w.open()
    await node.sync()
    await vi.waitFor(() => expect(w.leave).toHaveBeenCalledOnce(), PATIENT)
    // Only now there is one to find.
    runs()
    for (const _ of [1, 2, 3]) {
      await node.sync()
      await new Promise((done) => setTimeout(done, 40))
    }
    expect(seen()).toBe(0)
    await node.close()
    // One that stays finds it.
    point(w.p)
    const next = w.open()
    await vi.waitFor(async () => {
      await next.sync()
      expect(seen()).toBe(1)
    }, PATIENT)
    await next.close()
  })
  it("writes down which version was approved, by whom, and does so before anything is fetched", async () => {
    const w = await world()
    const order = updateTo(NEXT, GOOD)
    const before: Array<unknown> = []
    npm.answer = (_, res) => {
      before.push(...lines(w.p).filter((l) => l.event === "taken"))
      res.writeHead(500).end()
    }
    w.hub.orders.push(order)
    await resultOf(w, w.open(), order)
    expect(before).toEqual([
      {
        ...{ event: "taken", id: order.id, action: "update-node", job: null, at: expect.any(Number) },
        ...{ approval: (order as { approval?: unknown }).approval, version: NEXT, integrity: GOOD.integrity },
      },
    ])
  })
  it("makes the switch also when the hub is away, after one try", async () => {
    // The one try ends after this long. It is long enough to reach the hub from a slow machine.
    const w = await world({ limits: { stagedMs: 2000 } })
    w.hub.orders.push(updateTo(NEXT, GOOD))
    const node = w.open()
    const before: Array<number> = []
    npm.answer = (_, res) => {
      // From now on the hub takes each request and never answers.
      before.push(w.hub.seen.length)
      w.hub.answer = () => undefined
      res.end(GOOD.bytes)
    }
    await node.sync()
    await vi.waitFor(() => expect(w.leave).toHaveBeenCalledOnce(), PATIENT)
    expect([before, w.hub.seen.length]).toEqual([[1], 2])
    expect(pointer(w.p).pending).not.toBeNull()
  })
  it("waits its turn while something else runs, and lets nothing else start meanwhile", async () => {
    const w = await world()
    const at = Date.now()
    // The first runs for as long as this file is there, and the registry holds its answer. So nothing here hangs on how fast it goes.
    const held = join(tempHome(), "held")
    put(held, "")
    const answers: Array<() => void> = []
    const [first, update, last] = [
      command(`while [ -e '${held}' ]; do sleep 0.02; done`, { issuedAt: at - 3 }),
      updateTo(NEXT, versionOf(NEXT, "other"), { issuedAt: at - 2 }),
      command("exit 0", { issuedAt: at - 1 }),
    ]
    npm.answer = (_, res) => void answers.push(() => res.end(GOOD.bytes))
    w.hub.orders.push(first, update)
    const node = w.open()
    await node.sync()
    expect([npm.asked, lines(w.p).filter((l) => "id" in l && l.id === update.id)]).toEqual([[], []])
    rmSync(held)
    await resultOf(w, node, first)
    await vi.waitFor(async () => {
      await node.sync()
      expect(answers).toHaveLength(1)
    }, PATIENT)
    w.hub.orders.push(last)
    await node.sync()
    expect(lines(w.p).filter((l) => "id" in l && l.id === last.id)).toEqual([])
    answers.forEach((letGo) => letGo())
    expect(await resultOf(w, node, update)).toMatchObject([{ state: "failed" }])
    expect(await resultOf(w, node, last)).toMatchObject([{ state: "done" }])
  })
  it.each<readonly [string, string, Parameters<typeof world>[0], string]>([
    ["the version that runs", PROGRAM_VERSION, {}, `it runs ${PROGRAM_VERSION}, and only a newer version is taken`],
    ["an older one", "0.0.9", {}, `it runs ${PROGRAM_VERSION}, and only a newer version is taken`],
    [
      "one before the release",
      `${PROGRAM_VERSION}-next.1`,
      {},
      `it runs ${PROGRAM_VERSION}, and only a newer version is taken`,
    ],
    ["no launcher", NEXT, { launcher: None() }, "no launcher started this program, so nothing could make the switch"],
    [
      ...(["an update that waits", NEXT] as const),
      { pointer: { pending: { version: LATER, id: randomUUID() } } },
      `an update to ${LATER} is under way`,
    ],
    [
      ...(["one on trial", NEXT] as const),
      { pointer: { trial: { version: LATER, id: randomUUID(), startedAt: 1, crashes: 0 } } },
      `an update to ${LATER} is under way`,
    ],
    [
      "an update.json that is no good",
      NEXT,
      { pointer: { current: null } },
      "update.json can't be used: it is not a version 1 update.json",
    ],
  ])("is refused, with nothing fetched: %s", async (_, version, more, why) => {
    const w = await world(more)
    const before = pointer(w.p)
    const order = updateTo(version, GOOD)
    w.hub.orders.push(order)
    expect(await resultOf(w, w.open(), order)).toMatchObject([{ state: "refused", why, startedAt: null }])
    expect([npm.asked, versionsOf(w.p), pointer(w.p), w.leave.mock.calls]).toEqual([[], new Set(), before, []])
  })
  it("is refused when this machine's policy doesn't allow it", async () => {
    const w = await world()
    approveAll(w.p, {}, "deny")
    const order = updateTo(NEXT, GOOD)
    w.hub.orders.push(order)
    expect(await resultOf(w, w.open(), order)).toMatchObject([{ state: "refused" }])
    expect(npm.asked).toEqual([])
  })

  const file = (version = NEXT, more: object = {}) => ({
    ...{ "package.json": JSON.stringify(packageOf(version, more)), "dist/cli.js": "" },
  })
  it.each<readonly [string, Packed, string]>([
    ["another name", pack(file(NEXT, { name: "other" })), `the file is not fleet-node ${NEXT}`],
    ["another version", pack(file(LATER)), `the file is not fleet-node ${NEXT}`],
    [
      "a newer Node",
      pack(file(NEXT, { engines: { node: ">=99.0.0" } })),
      `it can't run on Node ${process.versions.node}`,
    ],
    [
      "a range that isn't known",
      pack(file(NEXT, { engines: { node: "^24" } })),
      `it can't run on Node ${process.versions.node}`,
    ],
    ["no word of Node", pack(file(NEXT, { engines: null })), `it can't run on Node ${process.versions.node}`],
    [
      "a newer launcher",
      pack(file(NEXT, { fleetNode: { launcher: 2 } })),
      "it needs launcher 2, and this one is 1: run fleet-node install by hand",
    ],
    ["no word of a launcher", pack(file(NEXT, { fleetNode: undefined })), "it doesn't say which launcher it needs"],
    ["no program", pack({ "package.json": JSON.stringify(packageOf(NEXT)) }), "it has no program"],
    ["no package.json", pack({ "dist/cli.js": "" }), "its package.json can't be read"],
    ["null for a package.json", pack({ ...file(), "package.json": "null" }), `the file is not fleet-node ${NEXT}`],
    ["a link in it", pack(file(), "link"), "the file holds something that is no plain file"],
    [
      "no archive",
      { bytes: Buffer.from("no"), integrity: integrityOf(Buffer.from("no")) },
      "the file can't be unpacked",
    ],
  ])("fails with one that has %s, and leaves nothing behind", async (_, packed, why) => {
    const w = await world()
    npm.files[`/fleet-node/-/fleet-node-${NEXT}.tgz`] = packed.bytes
    const order = updateTo(NEXT, packed)
    w.hub.orders.push(order)
    const node = w.open()
    expect(await resultOf(w, node, order)).toMatchObject([{ state: "failed", why }])
    expect([versionsOf(w.p), pointer(w.p), w.leave.mock.calls]).toEqual([new Set(), PLAIN, []])
    // It goes on as before.
    const next = command("exit 0")
    w.hub.orders.push(next)
    expect(await resultOf(w, node, next)).toMatchObject([{ state: "done" }])
  })
  it("fails when the file is not the one that was approved, and never unpacks it", async () => {
    const w = await world()
    const order = updateTo(NEXT, versionOf(NEXT, "what was approved"))
    w.hub.orders.push(order)
    expect(await resultOf(w, w.open(), order)).toMatchObject([
      { state: "failed", why: "the file is not the one that was approved" },
    ])
    expect(versionsOf(w.p)).toEqual(new Set())
  })
  /** Why an update fails, on a node that gives the file so long to come. */
  const failing = async (fetchMs: number) => {
    const w = await world({ limits: { fetchMs } })
    const node = w.open()
    return async () => {
      const order = updateTo(NEXT, GOOD)
      w.hub.orders.push(order)
      return (await resultOf(w, node, order))[0]!.why
    }
  }
  it("fails when the registry has no such file, sends too much, or can't be reached", async () => {
    // Long, because 20 MB take a while on a busy machine.
    const why = await failing(PATIENT.timeout)
    npm.answer = (_, res) => res.writeHead(404).end()
    expect(await why()).toBe("the registry answered 404")
    npm.answer = (_, res) => res.writeHead(302, { location: `${npm.url}/elsewhere` }).end()
    expect(await why()).toBe("the registry answered 302")
    expect(npm.asked).not.toContain("/elsewhere")
    npm.answer = (_, res) => res.end(Buffer.alloc(20_000_001))
    expect(await why()).toBe("the file is over 20 MB")
    npm.answer = (req) => void req.socket.destroy()
    expect(await why()).toBe("the registry could not be reached")
    process.env[REGISTRY_ENV] = "file:///tmp"
    expect(await why()).toBe(`${REGISTRY_ENV} is no address`)
  })
  it("fails when the registry is too slow", async () => {
    const why = await failing(700)
    npm.answer = (_, res) => void res.write("a")
    expect(await why()).toBe("the registry did not send the file in time")
  })
  it("takes a file of exactly 20 MB, as far as its size goes", async () => {
    const bytes = Buffer.alloc(20_000_000)
    npm.answer = (_, res) => res.end(bytes)
    const p = places()
    const made = await stage({
      ...{ places: p, args: { version: NEXT, integrity: integrityOf(bytes) }, launcher: 1 },
      ...{ stop: new AbortController().signal, fetchMs: PATIENT.timeout },
    })
    // It got past the size. The tar of macOS then takes these zeros for an empty archive.
    expect(["the file can't be unpacked", "its package.json can't be read"]).toContain(
      made.fold(
        (e) => e.message,
        () => "",
      ),
    )
  })
  it("fails when the node is stopped before the new version is ready, and asks for no switch", async () => {
    const w = await world()
    npm.answer = () => undefined
    const order = updateTo(NEXT, GOOD)
    w.hub.orders.push(order)
    const node = w.open()
    await node.sync()
    await vi.waitFor(() => expect(npm.asked).toHaveLength(1), PATIENT)
    await node.close()
    expect(lines(w.p).at(-1)).toMatchObject({
      result: { state: "failed", why: "the node was stopped before the new version was ready" },
    })
    expect([pointer(w.p), w.leave.mock.calls]).toEqual([PLAIN, []])
  })
  it("takes the place of what an earlier try left", async () => {
    const w = await world()
    const old = join(w.p.code, "versions", NEXT)
    mkdirSync(join(old, "dist"), { recursive: true, mode: 0o700 })
    put(join(old, "stray"), "")
    w.hub.orders.push(updateTo(NEXT, GOOD))
    await w.open().sync()
    await vi.waitFor(() => expect(w.leave).toHaveBeenCalledOnce(), PATIENT)
    expect(existsSync(join(old, "stray"))).toBe(false)
  })
})

describe("after the switch", () => {
  const ID = "0b8f5a52-6c1e-4d3a-9f27-000000000001"
  const COMING = { version: PROGRAM_VERSION, id: ID }
  const taken = (p: Places) =>
    append(p, { event: "taken", id: ID, action: "update-node", job: null, version: "1.0.0", at: 5 }).orThrow()
  const results = (p: Places) => lines(p).flatMap((l) => (l.event === "result" ? [l.result] : []))

  it("the version on trial does nothing with its own order, which the hub sends again, and says that it works", async () => {
    const w = await world({ pointer: { current: "0.0.9", trial: { ...COMING, startedAt: 1, crashes: 0 } } })
    taken(w.p)
    w.hub.orders.push(updateTo(PROGRAM_VERSION, GOOD, { id: ID }))
    const node = w.open()
    expect(w.confirm).not.toHaveBeenCalled()
    await node.sync()
    await node.sync()
    expect(w.confirm).toHaveBeenCalledTimes(2)
    expect([npm.asked, w.hub.results, lines(w.p).filter((l) => "id" in l).length]).toEqual([[], [], 1])
    expect(w.hub.seen[0]!.body.node).toMatchObject({ update: { state: "trial", version: PROGRAM_VERSION } })
  })
  it("tells once that it is done, when the launcher has said so, and takes away what is no longer needed", async () => {
    const w = await world({ pointer: { current: "0.0.9", trial: { ...COMING, startedAt: 1, crashes: 0 } } })
    taken(w.p)
    for (const v of ["0.0.8", "0.0.9", PROGRAM_VERSION, ".unpack.1.tmp"])
      mkdirSync(join(w.p.code, "versions", v), { recursive: true })
    const node = w.open()
    node.settleUpdate()
    expect(results(w.p)).toEqual([])
    point(w.p, { previous: "0.0.9", last: { ...COMING, outcome: "done", why: null, at: 9 } })
    node.settleUpdate()
    node.settleUpdate()
    await node.sync()
    expect(w.hub.results).toEqual([
      {
        ...{ id: ID, state: "done", why: null, exitCode: null, startedAt: 5 },
        endedAt: expect.any(Number),
        tail: null,
      },
    ])
    expect(versionsOf(w.p)).toEqual(new Set(["0.0.9", PROGRAM_VERSION]))
    expect(w.confirm).not.toHaveBeenCalled()
    w.open()
    expect(results(w.p)).toHaveLength(1)
  })
  it("tells once that it was rolled back, and why, and not that the node was stopped", async () => {
    const last = { version: NEXT, id: ID, outcome: "rolled back", why: "no good sync came within 5 minutes", at: 9 }
    const w = await world({ pointer: { last } })
    taken(w.p)
    for (const v of ["0.0.9", PROGRAM_VERSION, NEXT]) mkdirSync(join(w.p.code, "versions", v), { recursive: true })
    const node = w.open()
    await node.sync()
    w.open()
    expect(results(w.p)).toEqual(w.hub.results)
    expect(w.hub.results).toMatchObject([
      { id: ID, state: "failed", why: "rolled back: no good sync came within 5 minutes", startedAt: null },
    ])
    // The one that was given up is taken away, and no other: nothing else has proven itself.
    expect(versionsOf(w.p)).toEqual(new Set(["0.0.9", PROGRAM_VERSION]))
    // The hub sends it again until it has the result, and it still isn't done again.
    w.hub.orders.push(updateTo(NEXT, GOOD, { id: ID }))
    await node.sync()
    expect(npm.asked).toEqual([])
  })
  it.each([
    ["the one that runs", { current: NEXT }],
    ["the one before", { previous: NEXT }],
    ["the one that waits", { pending: { version: NEXT, id: randomUUID() } }],
    ["the one on trial", { trial: { version: NEXT, id: randomUUID(), startedAt: 1, crashes: 0 } }],
  ])("doesn't take away a version that was given up when it is now %s", async (_, now) => {
    const w = await world({
      pointer: { last: { version: NEXT, id: ID, outcome: "rolled back", why: null, at: 9 }, ...now },
    })
    taken(w.p)
    mkdirSync(join(w.p.code, "versions", NEXT), { recursive: true })
    w.open()
    expect([results(w.p).length, versionsOf(w.p)]).toEqual([1, new Set([NEXT])])
  })
  it.each([
    ["that waits", { pending: { version: LATER, id: randomUUID() } }],
    ["on trial", { trial: { version: LATER, id: randomUUID(), startedAt: 1, crashes: 0 } }],
  ])("keeps the version %s when an update before it is told as done, and no other", async (_, now) => {
    const last = { version: PROGRAM_VERSION, id: ID, outcome: "done", why: null, at: 9 }
    const w = await world({ pointer: { previous: "0.0.9", last, ...now } })
    taken(w.p)
    for (const v of ["0.0.8", "0.0.9", PROGRAM_VERSION, LATER])
      mkdirSync(join(w.p.code, "versions", v), { recursive: true })
    w.open()
    expect([results(w.p).length, versionsOf(w.p)]).toEqual([1, new Set(["0.0.9", PROGRAM_VERSION, LATER])])
  })
  it("tells of it after a good sync when the launcher's word was lost, and before it takes another order", async () => {
    const w = await world({ pointer: { current: "0.0.9", trial: { ...COMING, startedAt: 1, crashes: 0 } } })
    taken(w.p)
    const node = w.open()
    point(w.p, { previous: "0.0.9", last: { ...COMING, outcome: "done", why: null, at: 9 } })
    w.hub.answer = (_, res) => res.writeHead(500).end()
    await node.sync()
    expect(results(w.p)).toEqual([])
    w.hub.answer = null
    const next = refresh()
    w.hub.orders.push(next)
    await node.sync()
    expect(results(w.p).map((r) => r.id)).toEqual([ID, next.id])
    await node.sync()
    await node.sync()
    expect(w.hub.results.map((r) => [r.id, r.state])).toEqual([
      [ID, "done"],
      [next.id, "done"],
    ])
  })
  it("tells of it once in a run, also when that can't be written down", async () => {
    const w = await world({ pointer: { last: { ...COMING, outcome: "done", why: null, at: 9 } } })
    const node = w.open()
    await node.sync()
    // As if the line had been lost.
    put(auditPath(w.p), "")
    await node.sync()
    await node.sync()
    expect([w.hub.results.length, results(w.p)]).toEqual([1, []])
  })
  it.each(["pending", "trial"])("says nothing of an order that is still %s", async (key) => {
    const w = await world({ pointer: { [key]: { version: "9.0.0", id: ID, startedAt: 1, crashes: 0 } } })
    taken(w.p)
    const node = w.open()
    await node.sync()
    expect([results(w.p), w.confirm.mock.calls]).toEqual([[], []])
  })
  it("says that the node stopped when it did so before the switch was asked for", async () => {
    const w = await world()
    taken(w.p)
    w.open()
    expect(results(w.p)).toMatchObject([{ id: ID, state: "failed", why: "the node stopped while it ran" }])
  })
  it("doesn't say that it works while the hub is away, or while it takes no orders", async () => {
    const trial = { pointer: { current: "0.0.9", trial: { ...COMING, startedAt: 1, crashes: 0 } } }
    const w = await world(trial)
    w.hub.answer = (_, res) => res.writeHead(500).end()
    const node = w.open()
    await node.sync()
    expect(w.confirm).not.toHaveBeenCalled()
    w.hub.answer = null
    await node.sync()
    expect(w.confirm).toHaveBeenCalledOnce()
    const x = await world(trial)
    put(auditPath(x.p), "what?\n{}\n")
    await x.open().sync()
    expect([x.hub.seen.length, x.confirm.mock.calls]).toEqual([1, []])
  })
})

describe("versions", () => {
  it("come in the order of semver", () => {
    const sorted = [
      ...["0.0.9", "0.1.0-0", "0.1.0-2", "0.1.0-10", "0.1.0-a", "0.1.0-a.1", "0.1.0-a.b", "0.1.0-a-b", "0.1.0-b"],
      ...["0.1.0", "0.2.0", "0.10.0", "1.0.0", "1.0.1", "1.999999999999999.0"],
    ]
    for (const [i, a] of sorted.entries())
      for (const [j, b] of sorted.entries())
        expect([a, b, Math.sign(compareVersions(a, b))]).toEqual([a, b, Math.sign(i - j)])
  })
  it("say which Node they need", () => {
    const fits = ["24.15.0", "24.16.0", "25.0.0", "24.14.9", "24.15.0-rc.1"].map((v) => isNodeFor(">=24.15.0", v))
    expect(fits).toEqual([true, true, true, false, false])
    expect([undefined, "", "*", ">24.0.0", ">=24", ">=1.0.0 <2.0.0"].map((r) => isNodeFor(r, "24.15.0"))).toEqual(
      Array.from({ length: 6 }, () => false),
    )
  })
})
