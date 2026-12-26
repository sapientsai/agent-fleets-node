/** The launcher: by itself with a made-up clock, and then as a real program that starts made-up ones. */
import { type ChildProcess, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { describe, expect, it, onTestFinished, vi } from "vitest"

import { type Places, placesIn } from "../src/files"
import { type Current, currentIn, launch, LAUNCHER_VERSION, nodePath, PROGRAM, waitAfter } from "../src/launcher"
import { pointerPath } from "../src/pointer"
import { NODE, put, tempHome, textOf } from "./fixture"

const POINTER = { updateVersion: 1, current: "0.1.0", previous: null, pending: null, trial: null, last: null }
const point = (p: Places, v: unknown = POINTER): void => {
  mkdirSync(p.state, { recursive: true, mode: 0o700 })
  put(pointerPath(p), typeof v === "string" ? v : JSON.stringify(v))
}
/** Until all that waits for a promise has gone on. */
const settled = () => new Promise((go) => setImmediate(go))

/** A launcher in a world of its own: its programs end when the test says so, and its clock moves by hand. */
const world = (which: () => Current = () => ({ version: "0.1.0" })) => {
  const started: Array<{ version: string; child: EventEmitter; signals: Array<unknown> }> = []
  const waits: Array<{ ms: number; go: () => void }> = []
  const said: Array<string> = []
  const stop = new AbortController()
  const clock = { now: 0 }
  const over = vi.fn<(code: number) => void>()
  void launch({
    current: () => Promise.resolve(which()),
    start: (version) => {
      const signals: Array<unknown> = []
      const child = Object.assign(new EventEmitter(), { pid: 1, kill: (s: unknown) => signals.push(s) > 0 })
      started.push({ version, child, signals })
      return child as unknown as ChildProcess
    },
    ...{ stop: stop.signal, say: (t) => void said.push(t), now: () => clock.now },
    later: (ms, go) => void waits.push({ ms, go }),
  }).then(over)
  const end = async (upMs = 0, code: number | null = 1, signal: string | null = null) => {
    clock.now += upMs
    started.at(-1)!.child.emit("exit", code, signal)
    await settled()
  }
  const goOn = async () => {
    waits.at(-1)!.go()
    await settled()
  }
  return { started, waits, said, stop, over, end, goOn }
}

describe("the launcher", () => {
  it("waits longer each time that the program ends, up to a minute, and starts over once it was up for one", async () => {
    const w = world()
    await settled()
    for (const _ of Array.from({ length: 8 })) {
      await w.end(5)
      await w.goOn()
    }
    await w.end(59_999)
    await w.goOn()
    await w.end(60_000)
    await w.goOn()
    await w.end()
    expect(w.waits.map((x) => x.ms / 1000)).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60, 1, 2])
    expect(w.started).toHaveLength(11)
    expect(w.said[0]).toBe("fleet-node 0.1.0 ended (exit 1). It starts again in 1 s")
  })
  it("starts again after a good end too, and tells the signal of a bad one", async () => {
    const w = world()
    await settled()
    await w.end(0, 0)
    await w.goOn()
    await w.end(0, null, "SIGKILL")
    expect(w.said.map((t) => t.split(".")[2])).toEqual(["0 ended (exit 0)", "0 ended (SIGKILL)"])
  })
  it("looks at each start which version to run", async () => {
    const versions = ["0.1.0", "0.2.0"]
    const w = world(() => ({ version: versions.shift()! }))
    await settled()
    await w.end()
    await w.goOn()
    expect(w.started.map((s) => s.version)).toEqual(["0.1.0", "0.2.0"])
  })
  it("ends with 1 when it can't tell which, and starts nothing", async () => {
    const w = world(() => ({ why: "it is not JSON" }))
    await settled()
    expect([w.started, w.waits, w.over.mock.calls]).toEqual([[], [], [[1]]])
    expect(w.said).toEqual([expect.stringMatching(/^update\.json can't be used: it is not JSON\. .*--set-current$/)])
  })
  it("passes a stop on once, and ends with 0 only when the program has ended", async () => {
    const w = world()
    await settled()
    w.stop.abort("SIGINT")
    w.stop.abort("SIGTERM")
    await settled()
    expect([w.started[0]!.signals, w.over.mock.calls]).toEqual([["SIGINT"], []])
    await w.end(0, 1)
    expect([w.over.mock.calls, w.waits, w.started.length]).toEqual([[[0]], [], 1])
  })
  it("ends at once when it is stopped between two starts, and starts nothing more", async () => {
    const w = world()
    await settled()
    await w.end()
    w.stop.abort("SIGTERM")
    await settled()
    expect(w.over.mock.calls).toEqual([[0]])
    await w.goOn()
    expect([w.started.length, w.started[0]!.signals]).toEqual([1, []])
  })
  it("ends when it is stopped before the first start", async () => {
    const w = world()
    w.stop.abort("SIGTERM")
    await settled()
    expect([w.started, w.over.mock.calls]).toEqual([[], [[0]]])
  })
  it("tries again when the program can't be started, but not for a signal that could not be sent", async () => {
    const w = world()
    await settled()
    const { child } = w.started[0]!
    child.emit("error", Object.assign(new Error("no"), { code: "EPERM" }))
    expect(w.waits).toEqual([])
    Object.assign(child, { pid: undefined })
    child.emit("error", Object.assign(new Error("no"), { code: "ENOENT" }))
    expect([w.waits.length, w.said]).toEqual([1, [expect.stringContaining("(ENOENT)")]])
  })
  it("waits a second at first, however long the program was up", () => {
    expect([waitAfter(0, 0), waitAfter(0, 1e9), waitAfter(32_000, 0), waitAfter(60_000, 0)]).toEqual([
      1000, 1000, 60_000, 60_000,
    ])
  })
  it("starts the program with the path that it was started by, when that is a full one", () => {
    expect(nodePath("/opt/node", "/opt/24.1.0/node")).toBe("/opt/node")
    expect(nodePath("node", "/opt/24.1.0/node")).toBe("/opt/24.1.0/node")
  })
  it("has a number that goes up when what it does changes", () => {
    // When this fails, put the new hash here. When it now does something else, raise LAUNCHER_VERSION too: `install` leaves a
    // launcher of the same number alone, so nobody would get the new one.
    const text = ["launch", "launcher"].map((f) => readFileSync(`src/${f}.ts`, "utf8")).join("")
    expect([LAUNCHER_VERSION, createHash("sha256").update(text).digest("hex")]).toEqual([
      1,
      "9983c30d4e6d6d7bb300f0071a0b1e0b6b149902a402020b8b4bd62ad632e8ae",
    ])
  })
})

describe("which version it takes from update.json", () => {
  const seen = (v: unknown) => {
    const p = placesIn(tempHome())
    point(p, v)
    return currentIn(pointerPath(p))
  }
  it("is the current one, whatever else is there", async () => {
    expect(await seen({ ...POINTER, more: 1 })).toEqual({ version: "0.1.0" })
  })
  it.each([
    ["no JSON", "{", "it is not JSON"],
    ["null", "null", "it is not a version 1 update.json"],
    ["another version of the file", { ...POINTER, updateVersion: 2 }, "it is not a version 1 update.json"],
    ["a version that leads elsewhere", { ...POINTER, current: "../x" }, "it is not a version 1 update.json"],
  ])("is none with %s", async (_, v, why) => {
    expect(await seen(v)).toEqual({ why })
  })
  it("is none with no file, with a folder, and with a file that others can change", async () => {
    const p = placesIn(tempHome())
    expect(await currentIn(pointerPath(p))).toEqual({ why: "ENOENT" })
    point(p)
    expect(await currentIn(p.state)).toEqual({ why: "it is not a file" })
    chmodSync(pointerPath(p), 0o620)
    expect(await currentIn(pointerPath(p))).toEqual({ why: "others can change it" })
  })
})

describe("the launcher as a program", () => {
  /** With this as the program of 0.1.0. It writes its lines to the file `log`. */
  const running = (code: string) => {
    const home = tempHome()
    const p = placesIn(home)
    point(p)
    const [log, cli] = [join(home, "log"), join(p.code, "versions", "0.1.0", ...PROGRAM)]
    mkdirSync(dirname(cli), { recursive: true })
    put(join(p.code, "versions", "0.1.0", "package.json"), '{"type":"module"}')
    const say = `import { appendFileSync } from "node:fs"; const say = (t) => appendFileSync(${JSON.stringify(log)}, t + "\\n");`
    put(cli, `${say}\n${code}`)
    const child = spawn(NODE, ["--import", "tsx", "src/launch.ts"], {
      ...{ env: { PATH: process.env.PATH, HOME: home }, stdio: "ignore" },
    })
    // Also when the test fails, or the launcher would go on by itself.
    onTestFinished(() => void child.kill("SIGKILL"))
    const over = new Promise((done) => child.once("exit", (exit, signal) => done(exit ?? signal)))
    const lines = () => textOf(log).trim().split("\n")
    const until = (line: string) => vi.waitFor(() => expect(lines()).toContain(line), 10_000)
    return { child, over, lines, until }
  }
  const STAY = "setInterval(() => {}, 1000);"
  it("starts the program with `run`, its own number and a channel, and passes SIGTERM on", async () => {
    const w = running(`say([...process.argv.slice(2), process.env.FLEET_NODE_LAUNCHER, process.connected].join(" "));
      process.on("SIGTERM", () => setTimeout(() => { say("ended by itself"); process.exit(3) }, 700)); say("up"); ${STAY}`)
    await w.until("up")
    w.child.kill("SIGTERM")
    // The same signal again must not end the launcher before its program.
    await new Promise((go) => setTimeout(go, 200))
    w.child.kill("SIGTERM")
    expect(await w.over).toBe(0)
    expect(w.lines()).toEqual(["run 1 true", "up", "ended by itself"])
  }, 20_000)
  it("starts it again when it ends", async () => {
    const w = running(`say("up"); if (process.uptime() < 0) ${STAY}`)
    await vi.waitFor(() => expect(w.lines()).toEqual(["up", "up"]), 10_000)
    w.child.kill("SIGINT")
    expect(await w.over).toBe(0)
  }, 20_000)
  it("leaves its program a channel that closes when it is killed", async () => {
    const w = running(`process.on("disconnect", () => { say("alone"); process.exit(0) }); say("up"); ${STAY}`)
    await w.until("up")
    w.child.kill("SIGKILL")
    await w.until("alone")
    expect(await w.over).toBe("SIGKILL")
  }, 20_000)
  it("ends with 1 and writes nothing when there is no update.json", async () => {
    const home = tempHome()
    const child = spawn(NODE, ["--import", "tsx", "src/launch.ts"], { env: { HOME: home }, stdio: "ignore" })
    onTestFinished(() => void child.kill("SIGKILL"))
    expect(await new Promise((done) => child.once("exit", done))).toBe(1)
    expect(existsSync(placesIn(home).state)).toBe(false)
  }, 20_000)
})
