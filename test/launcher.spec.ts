/** The launcher: by itself with a made-up clock, and then as a real program that starts made-up ones. */
import { type ChildProcess, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs"
import { dirname, join } from "node:path"

import { describe, expect, it, onTestFinished, vi } from "vitest"

import { isProgramVersion } from "../src/contract"
import { type Places, placesIn } from "../src/files"
import {
  checkIn,
  type Fault,
  HEALTHY,
  isVersion,
  launch,
  LAUNCHER_VERSION,
  LIMITS,
  nodePath,
  PROGRAM,
  readIn,
  SETTLED,
  type State,
  waitAfter,
  writeIn,
} from "../src/launcher"
import { pointerPath } from "../src/pointer"
import { NODE, put, tempHome, textOf } from "./fixture"

const POINTER = { updateVersion: 1, current: "0.1.0", previous: null, pending: null, trial: null, last: null }
const point = (p: Places, v: unknown = POINTER): void => {
  mkdirSync(p.state, { recursive: true, mode: 0o700 })
  put(pointerPath(p), typeof v === "string" ? v : JSON.stringify(v))
}
/** Until all that waits for a promise has gone on. */
const settled = () => new Promise((go) => setImmediate(go))

type Child = { version: string; child: EventEmitter; signals: Array<unknown>; heard: Array<unknown> }
/**
 * A launcher in a world of its own: its programs end when the test says so, its clock moves by hand, and `disk` is its
 * `update.json`.
 */
const world = (more: object = {}, faults: Readonly<Record<string, string>> = {}) => {
  const started: Array<Child> = []
  const waits: Array<{ ms: number; go: () => void }> = []
  const said: Array<string> = []
  const written: Array<State> = []
  const stop = new AbortController()
  const w = { now: 0, isFull: false, disk: { ...POINTER, ...more } as State | Fault }
  const over = vi.fn<(code: number) => void>()
  void launch({
    read: () => Promise.resolve().then(() => w.disk),
    write: (state) => {
      if (w.isFull) return Promise.resolve(["ENOSPC"])
      written.push(state)
      w.disk = state
      return Promise.resolve([])
    },
    check: (version) => Promise.resolve(faults[version] === undefined ? [] : [faults[version]]),
    start: (version) => {
      const [signals, heard]: [Array<unknown>, Array<unknown>] = [[], []]
      const child = Object.assign(new EventEmitter(), {
        ...{ pid: 1, kill: (s: unknown) => signals.push(s) > 0, send: (m: unknown) => heard.push(m) > 0 },
      })
      started.push({ version, child, signals, heard })
      return child as unknown as ChildProcess
    },
    ...{ stop: stop.signal, say: (t) => void said.push(t), now: () => w.now, date: () => 1000 + w.now, limits: LIMITS },
    later: (ms, go) => void waits.push({ ms, go }),
  }).then(over)
  const end = async (upMs = 0, code: number | null = 1, signal: string | null = null) => {
    w.now += upMs
    started.at(-1)!.child.emit("exit", code, signal)
    await settled()
  }
  /** Lets the last wait end, or the last one of that length. */
  const goOn = async (ms?: number) => {
    waits.findLast((x) => ms === undefined || x.ms === ms)!.go()
    await settled()
  }
  const tell = async (what: unknown = HEALTHY) => {
    started.at(-1)!.child.emit("message", what)
    await settled()
  }
  /** Until the version that runs asks for a switch to 0.2.0. */
  const ask = async () => {
    await settled()
    w.disk = { ...(w.disk as State), pending: COMING }
    await end(0, 0)
  }
  const versions = () => started.map((x) => x.version)
  return Object.assign(w, { started, waits, said, written, stop, over, end, goOn, tell, ask, versions })
}
const COMING = { version: "0.2.0", id: "0b8f5a52-6c1e-4d3a-9f27-000000000001" }
const NEXT = { version: "0.3.0", id: "0b8f5a52-6c1e-4d3a-9f27-000000000002" }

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
    const w = world()
    await settled()
    await w.end()
    w.disk = { ...POINTER, current: "0.2.0" }
    await w.goOn()
    expect(w.versions()).toEqual(["0.1.0", "0.2.0"])
  })
  it("ends with 1 when it can't tell which, and starts nothing", async () => {
    const w = world()
    w.disk = { why: "it is not JSON" }
    await settled()
    expect([w.started, w.waits, w.over.mock.calls]).toEqual([[], [], [[1]]])
    expect(w.said).toEqual([expect.stringMatching(/^update\.json can't be used: it is not JSON\. .*--set-current$/)])
  })
  it("starts nothing when somebody else could have changed the program", async () => {
    const w = world({}, { "0.1.0": "others can write to it" })
    await settled()
    expect([w.started, w.waits, w.over.mock.calls]).toEqual([[], [], [[1]]])
    expect(w.said).toEqual(["fleet-node 0.1.0 is not started: others can write to it"])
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
    await settled()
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
      "113c29c3a6a9ba61328a992ed2645fab1e8bb8682198560abe8fb4245c1ae986",
    ])
  })
})

describe("an update", () => {
  const TRIAL = { ...COMING, startedAt: 1000, crashes: 0 }
  const back = (why: string, at = 1000) => ({
    ...{ ...POINTER, last: { ...COMING, outcome: "rolled back", why, at } },
  })
  it("starts the new version at once, on trial, and keeps it when it says that it works", async () => {
    const w = world({ previous: "0.0.9", more: 1 })
    await w.ask()
    expect(w.versions()).toEqual(["0.1.0", "0.2.0"])
    expect(w.disk).toEqual({ ...POINTER, previous: "0.0.9", more: 1, trial: TRIAL })
    await w.tell("something else")
    expect(w.written).toHaveLength(1)
    w.now = 7
    await w.tell()
    const last = { ...COMING, outcome: "done", why: null, at: 1007 }
    expect(w.disk).toEqual({ ...POINTER, current: "0.2.0", previous: "0.1.0", more: 1, last })
    expect(w.started[1]!.heard).toEqual([SETTLED])
    // Once is enough, and the end of the five minutes means nothing any more.
    await w.tell()
    await w.goOn(LIMITS.trialMs)
    expect([w.written.length, w.started[1]!.signals]).toEqual([2, []])
    await w.end()
    expect([w.waits.at(-1)!.ms, w.versions().length]).toEqual([1000, 2])
    await w.goOn()
    expect(w.versions()).toEqual(["0.1.0", "0.2.0", "0.2.0"])
  })
  it("goes on to the next one, also when that was asked for by a version that has just proven itself", async () => {
    const w = world()
    await w.ask()
    await w.tell()
    w.disk = { ...(w.disk as State), pending: NEXT }
    await w.end(0, 0)
    await w.tell()
    expect(w.versions()).toEqual(["0.1.0", "0.2.0", "0.3.0"])
    expect(w.disk).toMatchObject({ current: "0.3.0", previous: "0.2.0", last: NEXT })
  })
  it("goes back when the new version ends three times, five seconds apart", async () => {
    const w = world()
    await w.ask()
    await w.end()
    expect(w.disk).toMatchObject({ trial: { ...TRIAL, crashes: 1 } })
    expect([w.waits.at(-1)!.ms, w.versions().length]).toEqual([5000, 2])
    await w.goOn()
    await w.end()
    await w.goOn()
    await w.end(0, null, "SIGSEGV")
    expect(w.versions()).toEqual(["0.1.0", "0.2.0", "0.2.0", "0.2.0", "0.1.0"])
    expect(w.disk).toEqual(back("it ended 3 times before it worked (SIGSEGV)"))
  })
  it("takes a version that works after it ended twice", async () => {
    const w = world()
    await w.ask()
    await w.end()
    await w.goOn()
    await w.end()
    await w.goOn()
    await w.tell()
    expect(w.disk).toMatchObject({ current: "0.2.0", trial: null, last: { outcome: "done" } })
  })
  it("ends a version that didn't show in time that it works, with SIGKILL when it must, and goes back", async () => {
    const w = world()
    await w.ask()
    expect(w.waits.at(-1)!.ms).toBe(5 * 60_000)
    await w.goOn(LIMITS.trialMs)
    expect([w.started[1]!.signals, w.waits.at(-1)!.ms]).toEqual([["SIGTERM"], 30_000])
    // Too late now.
    await w.tell()
    expect(w.versions()).toHaveLength(2)
    await w.goOn(LIMITS.graceMs)
    expect(w.started[1]!.signals).toEqual(["SIGTERM", "SIGKILL"])
    await w.end(0, null, "SIGKILL")
    expect(w.versions()).toEqual(["0.1.0", "0.2.0", "0.1.0"])
    expect(w.disk).toEqual(back("no good sync came within 5 minutes"))
  })
  it("sends no SIGKILL to a version that has ended", async () => {
    const w = world()
    await w.ask()
    await w.goOn(LIMITS.trialMs)
    await w.end(0, 0)
    await w.goOn(LIMITS.graceMs)
    expect([w.started[1]!.signals, w.versions().length]).toEqual([["SIGTERM"], 3])
  })
  it("goes back when the time is up between two starts, and not again when that wait ends", async () => {
    const w = world()
    await w.ask()
    await w.end()
    await w.goOn(LIMITS.trialMs)
    await w.goOn(LIMITS.againMs)
    expect(w.versions()).toEqual(["0.1.0", "0.2.0", "0.1.0"])
    expect(w.disk).toEqual(back("no good sync came within 5 minutes"))
  })
  it("goes back at once when the new version can't be started, or its files can't be trusted", async () => {
    const w = world()
    await w.ask()
    Object.assign(w.started[1]!.child, { pid: undefined })
    w.started[1]!.child.emit("error", Object.assign(new Error("no"), { code: "ENOENT" }))
    await settled()
    expect([w.versions().at(-1), w.disk]).toEqual(["0.1.0", back("it could not be started (ENOENT)")])
    const x = world({}, { "0.2.0": "others can write to it" })
    await x.ask()
    expect([x.versions(), x.disk]).toEqual([["0.1.0", "0.1.0"], back("its files can't be trusted")])
    expect(x.said).toContain("others can write to it")
  })
  it("goes back when the launcher was cut off during a trial, and starts one that waited", async () => {
    const w = world({ trial: { ...TRIAL, crashes: 1 } })
    await settled()
    expect([w.versions(), w.disk]).toEqual([["0.1.0"], back("the launcher was started again during the trial")])
    const x = world({ pending: COMING })
    await settled()
    expect([x.versions(), x.disk]).toEqual([["0.2.0"], { ...POINTER, trial: TRIAL }])
  })
  it("never tries a version again by itself that it went back from", async () => {
    const w = world({ trial: TRIAL })
    await settled()
    await w.end()
    await w.goOn()
    expect(w.versions()).toEqual(["0.1.0", "0.1.0"])
  })
  it("leaves the trial as it is when it is stopped, for the next launcher to see", async () => {
    const w = world()
    await w.ask()
    w.stop.abort("SIGTERM")
    await w.end(0, 0)
    expect([w.started[1]!.signals, w.over.mock.calls, w.versions().length]).toEqual([["SIGTERM"], [[0]], 2])
    expect(w.disk).toEqual({ ...POINTER, trial: TRIAL })
    const x = world()
    await x.ask()
    await x.end()
    x.stop.abort("SIGTERM")
    await settled()
    // Also when the time would have been up a moment later.
    await x.goOn(LIMITS.trialMs)
    expect([x.over.mock.calls, x.versions().length]).toEqual([[[0]], 2])
    expect(x.disk).toMatchObject({ trial: { crashes: 1 }, last: null })
  })
  it("switches nothing while update.json can't be written, and says why", async () => {
    const w = world()
    w.isFull = true
    await w.ask()
    expect([w.versions(), w.said]).toEqual([["0.1.0", "0.1.0"], ["update.json can't be written: ENOSPC"]])
    // Not in a circle, when it still can't the next time.
    await w.end()
    expect([w.waits.at(-1)!.ms, w.versions().length]).toEqual([2000, 2])
    w.isFull = false
    await w.goOn()
    expect(w.versions()).toEqual(["0.1.0", "0.1.0", "0.2.0"])
    // The same for the word that it works: it is taken when it comes again.
    w.isFull = true
    await w.tell()
    expect([w.started[2]!.heard, (w.disk as State).current]).toEqual([[], "0.1.0"])
    w.isFull = false
    await w.tell()
    expect([w.started[2]!.heard, (w.disk as State).current]).toEqual([[SETTLED], "0.2.0"])
  })
})

describe("its files", () => {
  const made = () => {
    const home = tempHome()
    const p = placesIn(home)
    const dist = join(p.code, "versions", "0.1.0", "dist")
    mkdirSync(dist, { recursive: true, mode: 0o700 })
    put(join(dist, "cli.js"), "")
    point(p)
    return { home, p, dist }
  }
  const seen = (v: unknown) => {
    const { p } = made()
    point(p, v)
    return readIn(p)()
  }
  it("are read whole, with the keys that aren't known", async () => {
    expect(await seen({ ...POINTER, more: 1 })).toEqual({ ...POINTER, more: 1 })
  })
  it.each([
    ["no JSON", "{", "it is not JSON"],
    ["null", "null", "it is not a version 1 update.json"],
    ["another version of the file", { ...POINTER, updateVersion: 2 }, "it is not a version 1 update.json"],
    ["a version that leads elsewhere", { ...POINTER, current: "../x" }, "it is not a version 1 update.json"],
  ])("say no version with %s", async (_, v, why) => {
    expect(await seen(v)).toEqual({ why })
  })
  it("say none without update.json, with a folder or a link in its place, and when others can change it", async () => {
    const { p } = made()
    const path = pointerPath(p)
    const why = async () => ((await readIn(p)()) as Fault).why
    chmodSync(path, 0o620)
    expect(await why()).toBe("others can write to it")
    chmodSync(path, 0o600)
    chmodSync(p.state, 0o720)
    expect(await why()).toBe(`others can write to ${p.state}`)
    chmodSync(p.state, 0o700)
    renameSync(path, `${path}.real`)
    expect(await why()).toBe("ENOENT")
    symlinkSync(`${path}.real`, path)
    expect(await why()).toBe("ELOOP")
    rmSync(path)
    mkdirSync(path)
    expect(await why()).toBe("it is no file of its own")
  })
  it("are written whole, for this user alone, and leave no draft", async () => {
    const { p } = made()
    const next = { ...POINTER, current: "0.2.0", more: 1 } as State
    expect(await writeIn(p)(next)).toEqual([])
    expect(await readIn(p)()).toEqual(next)
    expect([statSync(pointerPath(p)).mode & 0o777, readdirSync(p.state)]).toEqual([0o600, ["update.json"]])
    rmSync(p.state, { recursive: true })
    expect(await writeIn(p)(next)).toEqual(["ENOENT"])
  })
  it("are only started when each folder and the program are this user's own", async () => {
    const { p, dist } = made()
    const check = () => checkIn(p)("0.1.0")
    expect(await check()).toEqual([])
    const [version, versions] = [dirname(dist), dirname(dirname(dist))]
    for (const path of [p.code, versions, version, dist, join(dist, "cli.js")]) {
      const { mode } = statSync(path)
      chmodSync(path, mode | 0o020)
      expect(await check()).toEqual([`others can write to ${path}`])
      chmodSync(path, mode)
      renameSync(path, `${path}.real`)
      symlinkSync(`${path}.real`, path)
      expect(await check()).toEqual([`${path} is no ${path.endsWith(".js") ? "file" : "folder"} of its own`])
      rmSync(path)
      expect(await check()).toEqual(["its files can't be read (ENOENT)"])
      renameSync(`${path}.real`, path)
    }
    const uid = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1)
    const others = await check()
    uid.mockRestore()
    expect(others[0]).toBe(`another user owns ${p.code}`)
  })
  it("hold versions of the same form as the contract's", () => {
    const good = ["0.1.0", "1.2.3-next.0", "1.2.3-0a", "1.2.3--", `1.2.${"9".repeat(15)}`, `1.2.3-${"a".repeat(58)}`]
    const bad = [
      "1.2",
      "01.2.3",
      "1.2.3-A",
      "1.2.3+a",
      "1.2.3-01",
      "1.2.3-",
      "1.2.3-a..b",
      "../x",
      "",
      "v1.2.3",
      1,
      null,
    ]
    const more = [`1.2.${"9".repeat(16)}`, `1.2.3-${"a".repeat(59)}`, "1.2.3\n"]
    expect(good.map((v) => [isVersion(v), isProgramVersion(v)])).toEqual(good.map(() => [true, true]))
    expect([...bad, ...more].map((v) => [isVersion(v), isProgramVersion(v)])).toEqual(
      [...bad, ...more].map(() => [false, false]),
    )
  })
})

describe("the launcher as a program", () => {
  /** With this as the program of 0.1.0. It writes its lines to the file `log`. */
  const running = (code: string) => {
    const home = tempHome()
    const p = placesIn(home)
    point(p)
    const [log, cli] = [join(home, "log"), join(p.code, "versions", "0.1.0", ...PROGRAM)]
    mkdirSync(dirname(cli), { recursive: true, mode: 0o700 })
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
