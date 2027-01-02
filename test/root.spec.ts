/**
 * The four actions that a person approves. `sudo`, the helper and `systemctl` are made up here, and make nobody root. No test ever
 * calls the real ones: a machine may let its user do anything with `sudo`, so a real restart would be one mistake away.
 */
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

import { None, Option } from "functype"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { append, claim } from "../src/audit"
import type { Order } from "../src/contract"
import { HELPER } from "../src/helper"
import { type FleetNode, LIMITS, type Limits, openNode } from "../src/node"
import { loadPolicy } from "../src/policy"
import { ROOT_TOOLS, type RootTools } from "../src/root"
import { noteUpdate, updatePath } from "../src/updating"
import {
  approveAll,
  auditOf,
  call,
  command,
  fakeHub,
  fakeRoot,
  high,
  holding,
  jobOrder,
  joined,
  PATIENT,
  places,
  program,
  put,
  reading,
  refresh,
  rootCommand,
  script,
  tempHome,
  textOf,
  writePolicy,
} from "./fixture"

const read = (host: string) => Promise.resolve(reading(host))
const setUp = async (helper?: string, limits: Partial<Limits> = {}, jobs = {}) => {
  const [hub, root] = [await fakeHub(), fakeRoot(helper)]
  const p = joined(places(), hub.url)
  approveAll(p, jobs)
  const open = (tools: RootTools = root.tools) => openNode({ places: p, read, tools, limits })
  return { hub, root, p, open, node: open() }
}
const syncUntil = async (node: FleetNode, isSo: () => boolean): Promise<void> =>
  vi.waitFor(
    async () => {
      await node.sync()
      expect(isSo()).toBe(true)
    },
    { ...PATIENT, interval: 30 },
  )
/** Alone on a new node, until the hub has its result. */
const resultOf = async (order: Order, helper?: string, tools: Partial<RootTools> = {}, prepare = (_: string) => {}) => {
  const { hub, root, open, p } = await setUp(helper)
  prepare(root.dir)
  hub.orders.push(order)
  await syncUntil(open({ ...root.tools, ...tools }), () => hub.results.length === 1)
  return { result: hub.results[0]!, root, p }
}
const ALL: ReadonlyArray<readonly [string, () => Order, string | null]> = [
  ["os-update", () => high("os-update"), "os-update"],
  ["reboot", () => high("reboot"), "reboot"],
  ["run-command", () => command("exit 0"), null],
  ["run-command-root", () => rootCommand("exit 0"), "run-root"],
]

describe("the policy", () => {
  it.each(ALL)("lets %s through for approve, and for nothing else", async (action, order, verb) => {
    const yes = await resultOf(order())
    expect(yes.result).toMatchObject({ state: "done", why: null })
    expect(yes.root.ran()).toEqual(verb === null ? [] : [verb])
    for (const word of ["deny", "yes", ""]) {
      const { hub, root, p, node } = await setUp()
      approveAll(p, {}, word)
      hub.orders.push(order())
      await syncUntil(node, () => hub.results.length === 1)
      expect(hub.results[0]).toMatchObject({ state: "refused", why: `this machine's policy denies ${action}` })
      expect(root.calls()).toBe("")
    }
  })
  it("is no good at all with allow on one of them, and denies when it doesn't name them", async () => {
    const { p } = await setUp()
    approveAll(p, {}, "allow")
    expect(loadPolicy(p).isLeft()).toBe(true)
    writePolicy(p)
    expect(loadPolicy(p).orThrow().allowed).toEqual(["refresh-reading", "run-job"])
    writePolicy(p, {}, "approve")
    expect(loadPolicy(p).orThrow().allowed).toEqual([])
  })
  it.each(ALL)("can't let %s through without the mark of an approval", async (_, order) => {
    const { approval, ...bare } = order() as Order & { readonly approval: unknown }
    expect(approval).toBeDefined()
    const { result, root } = await resultOf(bare as Order)
    expect(result).toMatchObject({ state: "refused", why: expect.stringMatching(/approval is not there/) })
    expect(root.calls()).toBe("")
  })
  it("is told by status", async () => {
    const { p } = await setUp()
    expect((await call(p, "status")).out).toContain("run-job, os-update (once approved), reboot (once approved)")
  })
})

describe("the way to root", () => {
  it("goes by fixed paths that nothing outside the code can change", () => {
    expect(ROOT_TOOLS).toMatchObject({ sudo: "/usr/bin/sudo", helper: HELPER, owner: 0 })
  })
  const swap = (dir: string, name: string): void => {
    renameSync(join(dir, name), join(dir, "real"))
    symlinkSync(join(dir, "real"), join(dir, name))
  }
  it.each<readonly [string, Partial<RootTools>, (dir: string) => void]>([
    ["it is not there", {}, (dir) => rmSync(join(dir, "libexec/helper"))],
    ["the file is not root's", { owner: process.getuid!() + 1 }, () => {}],
    ["others can write to the file", {}, (dir) => chmodSync(join(dir, "libexec/helper"), 0o775)],
    ["others can write to its folder", {}, (dir) => chmodSync(join(dir, "libexec"), 0o757)],
    ["the file is not a plain one", {}, (dir) => swap(dir, "libexec/helper")],
    ["its folder is not a plain one", {}, (dir) => swap(dir, "libexec")],
  ])("is closed when %s", async (why, tools, prepare) => {
    for (const order of [high("os-update"), high("reboot"), rootCommand("id")]) {
      const { result, root } = await resultOf(order, undefined, tools, prepare)
      expect(result).toMatchObject({ state: "refused", why: `the helper can't be trusted: ${why}`, startedAt: null })
      expect(root.calls()).toBe("")
    }
  })
  it("is closed when sudo says no, or is not there, and asks for that very verb", async () => {
    const no = await resultOf(high("reboot"), undefined, {}, (dir) => put(join(dir, "no"), ""))
    expect(no.result).toMatchObject({ state: "refused", why: "sudo does not allow it" })
    expect(no.root.calls()).toBe(`-n -l ${no.root.tools.helper} reboot\n`)
    const gone = await resultOf(high("reboot"), undefined, { sudo: "/not/there" })
    expect(gone.result).toMatchObject({ state: "refused", why: "sudo does not allow it" })
  })
  it("has no update where there is no apt-get, and asks nobody", async () => {
    const { result, root } = await resultOf(high("os-update"), undefined, { apt: "/not/there" })
    expect(result).toMatchObject({ state: "refused", why: "os-update is unsupported on this system" })
    expect(root.calls()).toBe("")
  })
})

describe("run-command", () => {
  it("runs in a shell as this user, and the log holds its text and who approved it", async () => {
    const order = command('echo "$((1 + 2))" | cat; echo bad >&2; exit 3')
    const { result, p, root } = await resultOf(order)
    expect(result).toMatchObject({ state: "failed", why: "it ended with exit code 3", exitCode: 3 })
    expect([...result.tail!.trim().split("\n")].toSorted()).toEqual(["3", "bad"])
    expect(root.calls()).toBe("")
    expect(auditOf(p).find((l) => l.event === "taken")).toMatchObject({
      ...{ id: order.id, action: "run-command", text: 'echo "$((1 + 2))" | cat; echo bad >&2; exit 3' },
      approval: { passkey: "made-up-key" },
    })
  })
  it("is ended at its time limit, and when the node stops", async () => {
    const late = await setUp(undefined, { commandMs: 1000 })
    late.hub.orders.push(command("sleep 180"))
    await syncUntil(late.node, () => late.hub.results.length === 1)
    expect(late.hub.results[0]).toMatchObject({ why: "it ran past its 1 seconds, and was ended" })
    const { hub, p, node } = await setUp()
    hub.orders.push(command("sleep 180"))
    await node.sync()
    await node.close()
    expect(auditOf(p).at(-1)).toMatchObject({ result: { why: "the node was stopped, and ended it" } })
  })
})

describe("run-command-root", () => {
  it("gives its text on stdin, to the byte, and in no argument", async () => {
    const held = holding()
    // Made here, so that no other program can have it in its arguments.
    const mark = randomUUID()
    const text = `: ${mark} "a  b" 'c' \\\n\té\n\n`
    const { hub, root, node } = await setUp(`cat >"$0.in"; ${held.sh}; echo said; exit 0`)
    hub.orders.push(rootCommand(text))
    await node.sync()
    const file = `${root.tools.helper}.in`
    await vi.waitFor(() => expect(textOf(file)).toBe(text), PATIENT)
    const listed = spawnSync("ps", ["-A", "-o", "args"], { encoding: "utf8" }).stdout
    expect(listed).toContain(root.tools.helper)
    expect(listed).not.toContain(mark)
    held.letGo()
    await syncUntil(node, () => hub.results.length === 1)
    expect(hub.results[0]).toMatchObject({ state: "done", exitCode: 0, tail: "said\n" })
    expect(root.ran()).toEqual(["run-root"])
  })
  it("says when the helper ended it, and when the node gave up on that", async () => {
    const cut = await setUp("sleep 1; exit 124", { commandMs: 800 })
    cut.hub.orders.push(rootCommand("x"))
    await syncUntil(cut.node, () => cut.hub.results.length === 1)
    expect(cut.hub.results[0]).toMatchObject({ exitCode: 124, why: "it ran past its 0.8 seconds, and was ended" })
    const own = await resultOf(rootCommand("x"), "exit 124")
    expect(own.result).toMatchObject({ exitCode: 124, why: "it ended with exit code 124" })
    const held = holding()
    const deaf = await setUp(held.sh, { commandMs: 100, graceMs: 100 })
    deaf.hub.orders.push(rootCommand("x"))
    await syncUntil(deaf.node, () => deaf.hub.results.length === 1)
    expect(deaf.hub.results[0]).toMatchObject({ state: "failed", why: "it was not over in time, and may go on" })
    held.letGo()
  })
  it("is let go when the node stops, since nobody but root can end it", async () => {
    const held = holding()
    const { hub, root, p, node } = await setUp(`${held.sh}; echo ran >"$0.ran"`)
    hub.orders.push(rootCommand("x"))
    await node.sync()
    // It goes on for as long as it is held, so this would never end if it waited for it.
    await node.close()
    expect(auditOf(p).at(-1)).toMatchObject({
      result: { state: "failed", why: "the node was stopped, and the command may have gone on" },
    })
    held.letGo()
    await vi.waitFor(() => expect(textOf(`${root.tools.helper}.ran`)).toBe("ran\n"), PATIENT)
  })
})

describe("reboot", () => {
  it("is told to the hub in the same sync, and nothing else starts before the machine goes", async () => {
    const mark = join(tempHome(), "ran")
    const { hub, root, p, node } = await setUp(undefined, {}, { tests: script(`fs.writeFileSync("${mark}", "")`) })
    hub.orders.push(high("reboot", { issuedAt: Date.now() - 9 }))
    await node.sync()
    expect(hub.results).toMatchObject([{ state: "done", why: null }])
    hub.orders.push(jobOrder("tests"), high("os-update"), refresh())
    await node.sync()
    expect(hub.results).toHaveLength(2)
    expect([existsSync(mark), root.ran()]).toEqual([false, ["reboot"]])
    // Also not one that has only just begun.
    const begun = auditOf(p).flatMap((l) => (l.event === "taken" ? [l.action] : []))
    expect(begun).toEqual(["reboot", "refresh-reading"])
    // Somebody called it off: five minutes later the machine is still there.
    const real = performance.now.bind(performance)
    const clock = vi.spyOn(performance, "now").mockImplementation(() => real() + LIMITS.quietMs)
    onTestFinished(() => void clock.mockRestore())
    await syncUntil(node, () => hub.results.length === 4)
    expect([existsSync(mark), root.ran()]).toEqual([true, ["reboot", "os-update"]])
  })
  it("happens once, also when the node starts again and the hub asks again", async () => {
    const { hub, root, node, open } = await setUp()
    hub.orders.push(high("reboot"))
    await node.sync()
    hub.results.length = 0
    await node.sync()
    const next = open()
    await next.sync()
    await next.sync()
    expect([root.ran(), hub.results]).toEqual([["reboot"], []])
  })
  it("is claimed and written down before it is asked for", async () => {
    const { hub, p, node, root } = await setUp()
    const [log, held] = [join(root.dir, "log"), join(root.dir, "held")]
    program(
      root.tools.helper,
      `cat '${join(p.state, "audit.jsonl")}' >'${log}'; ls '${join(p.state, "claims")}' >'${held}'`,
    )
    const order = high("reboot")
    hub.orders.push(order)
    await node.sync()
    expect(textOf(log)).toContain(`"event":"taken","id":"${order.id}"`)
    expect(textOf(held)).toBe(`${order.id}\n`)
  })
  it("holds nothing up when it could not be asked for", async () => {
    const { hub, node } = await setUp("exit 1")
    hub.orders.push(high("reboot", { issuedAt: Date.now() - 9 }), command("exit 0"))
    await syncUntil(node, () => hub.results.length === 2)
    expect(hub.results).toMatchObject([{ state: "failed", exitCode: 1 }, { state: "done" }])
  })
  it("may have come when the node was cut off in it, and is never asked for again", async () => {
    const { hub, root, p, open } = await setUp()
    const order = high("reboot")
    claim(p, order.id).orThrow()
    append(p, { event: "taken", id: order.id, action: "reboot", job: null, at: Date.now() }).orThrow()
    hub.orders.push(order)
    await open().sync()
    const why = "the node stopped while it ran, and the machine may have restarted"
    expect([hub.results, root.calls()]).toMatchObject([[{ state: "failed", why }], ""])
  })
  it("waits for a job that runs", async () => {
    const { hub, root, node } = await setUp()
    const held = holding()
    hub.orders.push(command(held.sh, { issuedAt: Date.now() - 9 }), high("reboot"))
    await node.sync()
    await node.sync()
    expect(root.calls()).toBe("")
    held.letGo()
    await syncUntil(node, () => hub.results.length === 2)
    expect(root.ran()).toEqual(["reboot"])
  })
})

describe("os-update", () => {
  const slow = ({ sh }: ReturnType<typeof holding>) => `echo began >"$0.log"; ${sh}; echo ended >>"$0.log"; echo said`
  const UNKNOWN = "the node was started again during the update, so how it ended is not known"
  it("goes on past its time limit, and nothing else starts until it is over", async () => {
    const held = holding()
    const { hub, root, p, node } = await setUp(slow(held), { updateMs: 300 })
    hub.orders.push(high("os-update", { issuedAt: Date.now() - 9 }))
    await syncUntil(node, () => hub.results.length === 1)
    expect(hub.results[0]).toMatchObject({
      state: "failed",
      why: expect.stringMatching(/^still running after \d+ min/),
    })
    const log = `${root.tools.helper}.log`
    await vi.waitFor(() => expect(textOf(log)).toBe("began\n"), PATIENT)
    hub.orders.push(command(`cat '${log}'`), refresh())
    await syncUntil(node, () => hub.results.length === 2)
    for (const _ of [1, 2]) await node.sync()
    expect(hub.results).toHaveLength(2)
    held.letGo()
    await syncUntil(node, () => hub.results.length === 3)
    expect(hub.results[1]).toMatchObject({ state: "done", tail: null })
    expect(hub.results[2]).toMatchObject({ tail: "began\nended\n" })
    expect(existsSync(updatePath(p))).toBe(false)
  })
  // The next node looks for it in /proc. A Mac has none, and refuses an update before it comes to this.
  it.runIf(process.platform === "linux")(
    "goes on when the node stops, and the next one waits for it and then tells of it (needs /proc)",
    async () => {
      const held = holding()
      const { hub, root, p, node, open } = await setUp(slow(held))
      const order = high("os-update", { issuedAt: Date.now() - 9 })
      hub.orders.push(order)
      await node.sync()
      const log = `${root.tools.helper}.log`
      await vi.waitFor(() => expect(textOf(log)).toBe("began\n"), PATIENT)
      // It goes on for as long as it is held, so this would never end if it waited for it.
      await node.close()
      // As a process that is gone would leave it.
      put(join(p.state, "claims", order.id), "4194999")
      const next = open()
      hub.orders.push(command(`cat '${log}'`))
      await next.sync()
      await next.sync()
      expect(hub.results).toEqual([])
      held.letGo()
      await syncUntil(next, () => hub.results.length === 2)
      expect(hub.results).toMatchObject([{ id: order.id, state: "failed", why: UNKNOWN }, { tail: "began\nended\n" }])
      expect(root.ran()).toEqual(["os-update"])
      expect(existsSync(updatePath(p))).toBe(false)
    },
  )
  const left = async (more = {}) => {
    const all = await setUp()
    const order = high("os-update")
    claim(all.p, order.id).orThrow()
    append(all.p, { event: "taken", id: order.id, action: "os-update", job: null, at: Date.now(), ...more }).orThrow()
    put(join(all.p.state, "claims", order.id), "4194999")
    return { ...all, order }
  }
  it.each(["active", "activating", "deactivating", ""])("is not over while systemd says %j", async (word) => {
    const { hub, root, p, open, order } = await left()
    noteUpdate(p, order.id, Option(4194999)).orThrow()
    put(root.at("unit"), word)
    const next = open()
    hub.orders.push(command("exit 0"))
    await next.sync()
    await next.sync()
    expect(hub.results).toEqual([])
    put(root.at("unit"), "inactive\n")
    await syncUntil(next, () => hub.results.length === 2)
    expect(hub.results[0]).toMatchObject({ id: order.id, why: UNKNOWN })
  })
  it("is told once, also when the file that says it runs was left there", async () => {
    const { hub, p, open, order } = await left()
    noteUpdate(p, order.id, None()).orThrow()
    await syncUntil(open(), () => hub.results.length === 1)
    noteUpdate(p, order.id, None()).orThrow()
    const next = open()
    await next.sync()
    await next.sync()
    expect([hub.results.length, existsSync(updatePath(p))]).toEqual([1, false])
  })
  it("may run when its file can't be read, so systemd is asked", async () => {
    const { hub, root, p, open } = await setUp()
    put(updatePath(p), "what?")
    put(root.at("unit"), "active\n")
    const next = open()
    hub.orders.push(command("exit 0"))
    await next.sync()
    expect(hub.results).toEqual([])
    put(root.at("unit"), "inactive\n")
    await syncUntil(next, () => hub.results.length === 1)
    expect(existsSync(updatePath(p))).toBe(false)
  })
  it("does not start when nobody could know of it later", async () => {
    const { hub, root, p, node } = await setUp()
    await node.sync()
    mkdirSync(updatePath(p))
    put(join(updatePath(p), "x"), "")
    put(root.at("unit"), "inactive\n")
    hub.orders.push(high("os-update"))
    await syncUntil(node, () => hub.results.length === 1)
    expect(hub.results[0]).toMatchObject({ state: "failed", why: expect.stringMatching(/^os-update\.json can't be/) })
    expect(root.ran()).toEqual([])
    await wait(1)
    expect(readFileSync(join(updatePath(p), "x"), "utf8")).toBe("")
  })
})
