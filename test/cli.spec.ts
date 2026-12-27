/** `fleet-node` as a person runs it. */
import { spawn } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it, onTestFinished, vi } from "vitest"

import { placesIn } from "../src/files"
import {
  auditOf,
  call,
  CREDENTIAL,
  events,
  fakeHub,
  jobOrder,
  joined,
  places,
  put,
  script,
  tempHome,
  TOKEN,
  writePolicy,
} from "./fixture"

describe("fleet-node join", () => {
  it("keeps what the hub gave, and allows nothing yet", async () => {
    const [hub, p] = [await fakeHub(), places()]
    const { code, out, err } = await call(p, "join", hub.url, TOKEN, "--host", "box-a")
    expect([code, out]).toEqual([
      0,
      `joined as box-a\neverything is denied until you change ${join(p.config, "policy.json")}`,
    ])
    expect(hub.seen).toMatchObject([
      { path: "/v1/join", auth: undefined, body: { joinVersion: 1, token: TOKEN, host: "box-a" } },
    ])
    expect(statSync(join(p.config, "node.json")).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(join(p.config, "policy.json"), "utf8"))).toEqual({
      actions: {
        ...{ "refresh-reading": "deny", "run-job": "deny", "os-update": "deny", reboot: "deny" },
        ...{ "run-command": "deny", "run-command-root": "deny", "update-node": "deny" },
      },
      ...{ policyVersion: 1, jobs: {} },
    })
    expect(out + err).not.toMatch(new RegExp(`${TOKEN}|${CREDENTIAL}`))
    const now = await call(p, "status")
    expect(now.code).toBe(0)
    expect(now.out).toContain("allowed   nothing")
    expect(now.out).not.toContain(CREDENTIAL)
  })
  it("leaves a policy that is there as it is", async () => {
    const [hub, p] = [await fakeHub(), places()]
    writePolicy(p)
    const was = readFileSync(join(p.config, "policy.json"), "utf8")
    expect((await call(p, "join", hub.url, TOKEN, "--host", "box-a")).out).toContain("kept the policy that was there")
    expect(readFileSync(join(p.config, "policy.json"), "utf8")).toBe(was)
  })
  it("follows no redirect with its token, and says when it was refused", async () => {
    const [hub, elsewhere, p] = [await fakeHub(), await fakeHub(), places()]
    hub.answer = (_req, res) => void res.writeHead(307, { location: `${elsewhere.url}v1/join` }).end()
    expect(await call(p, "join", hub.url, TOKEN, "--host", "box-a")).toMatchObject({ code: 1, out: "" })
    expect(elsewhere.seen).toEqual([])
    expect((await call(p, "status")).code).toBe(1)
  })
  it.each([
    ["no token", ["join", "https://hub.example"]],
    ["a bad token", ["join", "https://hub.example", "abc"]],
    ["an address that isn't safe", ["join", "http://hub.example", TOKEN]],
    ["a bad name", ["join", "https://hub.example", TOKEN, "--host", "Box A"]],
    ["an option that isn't known", ["run", "--fast"]],
    ["a name where there is none", ["run", "--host", "box-a"]],
    ["another command", ["reboot"]],
    ["nothing", []],
  ])("gives 2 for %s, and asks nobody", async (_, argv) => {
    expect((await call(places(), ...argv)).code).toBe(2)
  })
  it("tells what it can do", async () => {
    expect(await call(places(), "--help")).toMatchObject({ code: 0, out: expect.stringContaining("fleet-node join") })
  })
})

describe("fleet-node run", () => {
  it("gives 1 when this machine has not joined", async () => {
    const { code, err } = await call(places(), "run")
    expect([code, err]).toEqual([1, expect.stringContaining("node.json can't be used: it is not there")])
  })
  it("runs as a program of its own, takes a real reading, and ends its job at a SIGTERM", async () => {
    const [hub, home] = [await fakeHub(), tempHome()]
    const p = placesIn(home)
    expect((await call(p, "join", hub.url, TOKEN, "--host", "box-a")).code).toBe(0)
    writePolicy(p, { long: script("setTimeout(() => {}, 60000)", 60) })
    hub.orders.push(jobOrder("long"))
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "run"], {
      ...{ env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"] },
    })
    const err: Array<string> = []
    child.stderr.on("data", (t) => err.push(String(t)))
    const over = new Promise<number | null>((done) => child.once("exit", done))
    try {
      await vi.waitFor(() => expect(events(p)).toEqual(["started", "taken"]), 15_000)
    } finally {
      child.kill("SIGTERM")
    }
    expect(await over).toBe(0)
    expect(auditOf(p).at(-1)).toMatchObject({ result: { why: "the node was stopped, and ended it" } })
    expect(hub.seen.at(-1)!.body.reading).toMatchObject({ host: "box-a", cpu: { threads: expect.any(Number) } })
    expect(err.join("")).not.toContain(CREDENTIAL)
    expect((await call(p, "status")).out).toMatch(/results {3}1 not sent yet/)
    put(join(p.state, "status.json"), "x")
    expect((await call(p, "status")).out).toContain("last sync none yet")
  }, 30_000) /** A node with a job that takes its time to end. With a channel, it is as a launcher starts it. */
  const busy = async (env: Readonly<Record<string, string>>, isLaunched: boolean) => {
    const [hub, home] = [await fakeHub(), tempHome()]
    const p = joined(placesIn(home), hub.url)
    const ready = join(home, "ready")
    const slow = `process.on("SIGTERM", () => setTimeout(() => process.exit(), 700));
      require("fs").writeFileSync(${JSON.stringify(ready)}, ""); setTimeout(() => {}, 60000)`
    writePolicy(p, { slow: script(slow, 60) })
    hub.orders.push(jobOrder("slow"))
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "run"], {
      env: { PATH: process.env.PATH, HOME: home, ...env },
      stdio: ["ignore", "ignore", "ignore", ...(isLaunched ? (["ipc"] as const) : [])],
    })
    onTestFinished(() => void child.kill("SIGKILL"))
    const over = new Promise((done) => child.once("exit", (code, signal) => done(code ?? signal)))
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), 15_000)
    const twice = async (): Promise<void> => {
      child.kill("SIGINT")
      await new Promise((go) => setTimeout(go, 200))
      child.kill("SIGINT")
    }
    return { child, over, hub, p, twice }
  }
  const LAUNCHED = { FLEET_NODE_LAUNCHER: "3" }
  it("tells its launcher's number, and takes a ctrl-c that comes twice for one", async () => {
    const { over, hub, p, twice } = await busy(LAUNCHED, true)
    expect(hub.seen[0]!.body.node).toMatchObject({ launcherVersion: 3 })
    await twice()
    expect([await over, events(p).at(-1)]).toEqual([0, "result"])
  }, 30_000)
  it("stops itself and its job when the channel to its launcher closes", async () => {
    const { child, over, p } = await busy(LAUNCHED, true)
    child.disconnect()
    expect([await over, events(p).at(-1)]).toEqual([0, "result"])
  }, 30_000)
  it("has no launcher without a channel, and then a second ctrl-c ends it at once", async () => {
    const { over, hub, twice } = await busy(LAUNCHED, false)
    expect(hub.seen[0]!.body.node).toMatchObject({ launcherVersion: null })
    await twice()
    expect(await over).toBe("SIGINT")
  }, 30_000)
})
