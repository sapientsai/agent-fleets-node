/** Which agent programs run now. All is looked up in a made-up `/proc` or a made-up `ps`, but for the two tests that say so. */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { None, Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { PROGRAM_VERSION } from "../src/about"
import { dbPath } from "../src/database"
import { openFacts, readFacts, readItems, RUNNING } from "../src/facts"
import type { Places } from "../src/files"
import { keeperIn } from "../src/inventory"
import { localIn } from "../src/local"
import { LIMITS, type NodeStatus, statusPath } from "../src/node"
import { pointerPath } from "../src/pointer"
import { byAgent, lookAtRunning, type Running, RUNNING_LIMITS, type RunningLook } from "../src/running"
import { besidesCounts, call, callWith, jobOrder, PATIENT, places, put, tempHome } from "./fixture"
import { node, someSyncs, until } from "./home"

const fs = vi.hoisted(() => ({
  theirs: [] as Array<string>,
  opened: [] as Array<string>,
  asked: [] as Array<number>,
  hold: null as { readonly end: string; readonly until: Promise<void> } | null,
}))
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>()
  const all = {
    ...real,
    // No test can give a file to another user, so it is only said.
    lstat: async (path: string) => {
      const s = await real.lstat(path)
      if (fs.theirs.includes(path)) s.uid = process.getuid!() + 1
      return s
    },
    open: async (path: string, ...more: ReadonlyArray<never>) => {
      fs.opened.push(path)
      if (fs.hold !== null && path.endsWith(fs.hold.end)) await fs.hold.until
      const file = await real.open(path, ...more)
      const read = file.read.bind(file) as (...args: ReadonlyArray<unknown>) => Promise<never>
      if (path.endsWith("/cmdline"))
        Object.assign(file, {
          read: (buffer: Buffer, from: number, length: number, at: number) => {
            fs.asked.push(length)
            return read(buffer, from, length, at)
          },
        })
      return file
    },
  }
  return { ...all, default: all }
})
afterEach(() => {
  vi.unstubAllEnvs()
  fs.theirs.splice(0)
  fs.opened.splice(0)
  fs.asked.splice(0)
  fs.hold = null
})

const SECRET = "hush-hush"
const never = new AbortController().signal
/** When the made-up machine started, and the time of a look. */
const MACHINE = 1_700_000_000
const NOW = (MACHINE + 10_000) * 1000
type One = {
  readonly comm?: string
  readonly cmd?: ReadonlyArray<string>
  readonly parent?: number
  readonly state?: string
  readonly ticks?: number
  readonly cwd?: string
}
type Processes = Readonly<Record<number, One>>
const add = (proc: string, processes: Processes): void => {
  for (const [pid, { comm = "x", cmd = [], parent = 1, state = "S", ticks = 100, cwd }] of Object.entries(processes)) {
    const dir = join(proc, pid)
    mkdirSync(dir)
    const more = Array.from({ length: 17 }, () => "0").join(" ")
    writeFileSync(join(dir, "stat"), `${pid} (${comm}) ${state} ${parent} ${more} ${ticks} 0 0\n`)
    writeFileSync(join(dir, "cmdline"), cmd.map((part) => `${part}\0`).join(""))
    if (cwd !== undefined) symlinkSync(cwd, join(dir, "cwd"))
  }
}
const procWith = (processes: Processes, stat = `cpu 1 2 3\nintr ${"0 ".repeat(5000)}\nbtime ${MACHINE}\n`): string => {
  const proc = tempHome()
  writeFileSync(join(proc, "stat"), stat)
  for (const name of ["self", "sys", "0123", "12a"]) mkdirSync(join(proc, name))
  add(proc, processes)
  return proc
}
type More = NonNullable<Parameters<typeof lookAtRunning>[3]>
/** Or a slow machine ends a look that a test wants to see to its end. */
const ROOMY = { ...RUNNING_LIMITS, ms: 30_000, psMs: 30_000 }
const lookIn = async (proc: string, more: More = {}): Promise<RunningLook> =>
  (
    await lookAtRunning(NOW, () => true, never, { platform: "linux", proc, self: 9999, limits: ROOMY, ...more }).look
  ).orThrow()
const agentsOf = ({ found }: RunningLook) =>
  Object.fromEntries(found.map((r) => [r.pid, r.agent] as const).toSorted(([a], [b]) => a - b))
const plain = ({ agent, pid, startedAt, folder }: Running) => [agent, pid, startedAt.orNull(), folder.orNull()]

describe("a look at the processes of Linux", () => {
  it("knows each agent by its name, by the first part of its line, and by the second after what runs a script", async () => {
    const look = await lookIn(
      procWith({
        10: { comm: "claude" },
        11: { comm: "MainThread", cmd: ["/opt/bin/codex", "--x"] },
        12: { comm: "node", cmd: ["node", "/usr/lib/gemini.js"] },
        13: { comm: "python3", cmd: ["/usr/bin/python3.12", "/srv/me/bin/aider"] },
        14: { comm: "bash", cmd: ["bash", "./opencode.sh"] },
        15: { comm: "claude.sh", cmd: ["/bin/sh", "claude.sh"] },
        16: { comm: "x", cmd: ["env", "codex"] },
        17: { comm: "a) Z 1 (b", cmd: ["claude"] },
        ...Object.fromEntries(
          ["node", "bun", "deno", "python", "python3", "python3.14", "sh", "bash", "zsh", "dash"].map((runs, i) => [
            30 + i,
            { cmd: [`/usr/bin/${runs}`, `/a/codex.${["js", "mjs", "cjs", "ts", "py", "sh"][i % 6]}`] },
          ]),
        ),
        // None of these is one.
        50: { cmd: ["vim", "claude"] },
        51: { cmd: ["node", "--inspect", "claude"] },
        52: { cmd: ["bash", "-c", "claude"] },
        53: { cmd: ["/srv/claude/server"] },
        54: { cmd: ["claude.md"] },
        55: { cmd: ["claude-helper"] },
        56: { cmd: ["Claude"] },
        57: { cmd: ["nodejs-thing", "claude"] },
        58: { cmd: ["node", "/srv/claude/"] },
        59: { cmd: [] },
        60: { cmd: ["", "claude"] },
        61: { cmd: ["claude.js.sh"] },
        62: { cmd: ["cl.jsaude"] },
        63: { cmd: ["my-node", "claude"] },
      }),
    )
    expect(agentsOf(look)).toEqual({
      ...{ 10: "claude", 11: "codex", 12: "gemini", 13: "aider", 14: "opencode", 15: "claude", 16: "codex" },
      ...{ 17: "claude" },
      ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [30 + i, "codex"])),
    })
    expect([look.at, look.why.orNull(), look.isWhole]).toEqual([NOW, null, true])
  })
  it("tells since when and in which folder, and nothing where that can't be right", async () => {
    const proc = procWith({
      10: { comm: "claude", ticks: 12_345, cwd: "/srv/shop" },
      11: { comm: "claude", ticks: 1_000_001, cwd: "/srv/a\u001b[2J" },
      12: { comm: "claude", ticks: -1, cwd: "(unreachable)/a" },
      13: { comm: "claude", ticks: 1_000_000 },
    })
    expect((await lookIn(proc)).found.map(plain).toSorted((a, b) => Number(a[1]) - Number(b[1]))).toEqual([
      ["claude", 10, MACHINE * 1000 + 123_450, "/srv/shop"],
      ["claude", 11, null, "/srv/a?[2J"],
      ["claude", 12, null, null],
      ["claude", 13, NOW, null],
    ])
    for (const stat of ["cpu 1\n", "btime x\n", `xbtime ${MACHINE}\n`, ""])
      expect((await lookIn(procWith({ 10: { comm: "claude" } }, stat))).found.map(plain)).toEqual([
        ["claude", 10, null, null],
      ])
  })
  it("passes over another user's, one that ended, and one that goes while it is read", async () => {
    const proc = procWith({
      10: { comm: "claude" },
      11: { comm: "claude" },
      12: { comm: "claude", state: "Z" },
      13: { comm: "x", cmd: ["claude"] },
      14: { comm: "claude" },
      15: { comm: "claude", state: "X" },
    })
    fs.theirs.push(join(proc, "11"))
    rmSync(join(proc, "13/cmdline"))
    rmSync(join(proc, "14/stat"))
    const look = await lookIn(proc)
    expect([agentsOf(look), look.why.orNull(), look.isWhole]).toEqual([{ 10: "claude" }, null, true])
    // Of another user's not even the name is read.
    expect(fs.opened.filter((path) => path.startsWith(join(proc, "11")))).toEqual([])
  })
  it("leaves out itself and all that descends from it, at most 32 steps up", async () => {
    const chain = (from: number, length: number): Processes =>
      Object.fromEntries(Array.from({ length }, (_, i) => [from + i, { parent: from + i - 1 }]))
    const proc = procWith({
      100: { comm: "claude" },
      ...chain(101, 40),
      200: { comm: "claude", parent: 100 },
      201: { comm: "claude", parent: 131 },
      202: { comm: "claude", parent: 132 },
      203: { comm: "claude", parent: 777 },
      // A circle can come of numbers that are used again.
      300: { comm: "codex", parent: 301 },
      301: { parent: 300 },
    })
    expect(agentsOf(await lookIn(proc, { self: 100 }))).toEqual({ 202: "claude", 203: "claude", 300: "codex" })
  })
  it("counts an agent once that started itself again, and not one that another started", async () => {
    const proc = procWith({
      // The script and the real program, one more below them, and one through a shell.
      10: { cmd: ["node", "/a/codex.js"], cwd: "/srv/a", ticks: 100 },
      11: { comm: "codex", parent: 10, cwd: "/srv/b", ticks: 200 },
      12: { comm: "codex", parent: 11 },
      13: { comm: "bash", parent: 12 },
      14: { comm: "codex", parent: 13 },
      20: { comm: "claude", parent: 10 },
      // The one above it belongs to another user, so it is not in the list.
      30: { comm: "gemini" },
      31: { comm: "gemini", parent: 30 },
    })
    fs.theirs.push(join(proc, "30"))
    const look = await lookIn(proc)
    expect(agentsOf(look)).toEqual({ 10: "codex", 14: "codex", 20: "claude", 31: "gemini" })
    expect(byAgent(look.found).find((a) => a.agent === "codex")).toMatchObject({ count: 2, folders: ["/srv/a"] })
  })
  it("reads at most 4 kB of a line, and no line of one that its name gave away", async () => {
    const proc = procWith({
      10: { comm: "claude", cmd: ["claude", SECRET] },
      11: { cmd: ["a".repeat(5000), "claude"] },
      12: { cmd: ["node", `${"/a".repeat(2100)}/claude`] },
    })
    expect(agentsOf(await lookIn(proc))).toEqual({ 10: "claude" })
    expect(fs.opened.some((path) => path.endsWith("10/cmdline"))).toBe(false)
    expect(fs.asked).toEqual([4096, 4096])
  })
  it("stops at each limit and says which, and says when there is nothing to look in", async () => {
    const some = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [10 + i, { comm: "claude" }]))
    const limits = { ...ROOMY, processes: 39 }
    const over = await lookIn(procWith(some), { limits })
    expect([over.found.length, over.why.orNull(), over.isWhole]).toEqual([39, "there are over 39 processes", false])
    const just = await lookIn(procWith(some), { limits: { ...limits, processes: 40 } })
    expect([just.found.length, just.why.orNull(), just.isWhole]).toEqual([40, null, true])
    const gone = join(tempHome(), "none")
    const none = await lookIn(gone)
    expect([none.found, none.why.orNull(), none.isWhole]).toEqual([[], `${gone}: it is not there`, false])
    const other = await lookIn(procWith(some), { platform: "freebsd" })
    expect([other.found, other.isWhole]).toEqual([[], false])
    expect(other.why.orNull()).toBe("which programs run is not known on this system")
  })
  it("ends in time when a process holds it up, and gives nothing when the node stops", async () => {
    const proc = procWith({ 10: { comm: "claude" }, 11: { cmd: ["codex"] } })
    const held = Promise.withResolvers<void>()
    fs.hold = { end: "11/cmdline", until: held.promise }
    const atIt = () => fs.opened.filter((path) => path.endsWith("11/cmdline")).length
    const late = await lookIn(proc, { limits: { ...ROOMY, ms: 50 } })
    expect([late.why.orNull(), late.isWhole]).toEqual(["it took over 0.05 seconds", false])
    const stop = new AbortController()
    // Or its own time would end it, and not the stop.
    const limits = { ...RUNNING_LIMITS, ms: 180_000 }
    const before = atIt()
    const stopped = lookAtRunning(NOW, () => true, stop.signal, { platform: "linux", proc, limits })
    // It must be at the held file by then, or there is nothing to stop.
    await vi.waitFor(() => expect(atIt()).toBeGreaterThan(before), PATIENT)
    stop.abort()
    expect((await stopped.look).isNone()).toBe(true)
    held.resolve()
    const put = lookAtRunning(NOW, () => false, never, { platform: "linux", proc })
    expect((await put.look).isNone()).toBe(true)
  })
})

describe("the limits of a look", () => {
  it("are as the docs say", () => {
    expect(RUNNING_LIMITS).toEqual({ processes: 20_000, ms: 2000, psMs: 5000, psBytes: 4 * 1024 * 1024 })
    expect([LIMITS.runningMs, LIMITS.firstLookMs]).toEqual([5 * 60_000, 60_000])
  })
  it("end the reading too, and not only the wait for it", async () => {
    const proc = procWith(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [10 + i, {}])))
    let asked = 0
    const { look, over } = lookAtRunning(NOW, () => (asked += 1) < 310, never, { platform: "linux", proc })
    expect((await look).isNone()).toBe(true)
    await over
    expect(fs.opened.length).toBeLessThan(200)
  })
})

/** A program in place of `ps`, that says this and ends so. */
const psWith = (said: string, more = ""): string => {
  const dir = tempHome()
  const path = join(dir, "ps")
  writeFileSync(join(dir, "said"), said)
  writeFileSync(
    path,
    `#!/bin/sh\necho "$# $*" > "${dir}/asked"\necho "$LANG $TZ $HUSH" >> "${dir}/asked"\n/bin/cat "${dir}/said"\n${more}\n`,
  )
  chmodSync(path, 0o755)
  return path
}
const ME = process.getuid!()
const T = "Wed Nov 15 00:00:00 2023"
const line = (pid: number, comm: string, { parent = 1, uid = ME, start = T } = {}): string =>
  `${String(pid).padStart(5)} ${String(parent).padStart(5)} ${String(uid).padStart(5)} ${start} ${comm}`
const macLook = (ps: string, more: More = {}) => lookIn("/nowhere", { platform: "darwin", ps, ...more })

describe("a look at the processes of macOS", () => {
  it("asks `ps` with fixed words and nothing of this program's own settings", async () => {
    vi.stubEnv("HUSH", SECRET)
    const ps = psWith("")
    expect((await macLook(ps)).found).toEqual([])
    expect(readFileSync(join(ps, "../asked"), "utf8")).toBe("3 -axww -o pid=,ppid=,uid=,lstart=,comm=\nC UTC \n")
  })
  it("knows an agent by the name of the whole, and by that of the first word", async () => {
    const look = await macLook(
      psWith(
        [
          line(10, "claude"),
          line(11, "/Users/me/My Tools/codex"),
          line(12, `gemini --key ${SECRET}`),
          line(13, "/opt/bin/aider.py --a /b/c"),
          line(14, "opencode   "),
          line(17, "/x y/codex  "),
          line(15, "claude", { start: "Fri Dec  1 09:08:07 2023" }),
          line(16, "claude", { start: "Fri Dec 41 09:08:07 2023" }),
          // None of these is one that counts.
          line(20, "claude", { uid: ME + 1 }),
          line(21, "vim claude"),
          line(22, "node"),
          line(23, "<defunct>"),
          line(24, "/Applications/Claude.app/Contents/MacOS/Claude"),
          line(25, "/srv/claude/server"),
          `claude ${SECRET}`,
          "",
          "   26 1",
        ].join("\n"),
      ),
      {},
    )
    expect(agentsOf(look)).toEqual({
      ...{
        10: "claude",
        11: "codex",
        12: "gemini",
        13: "aider",
        14: "opencode",
        15: "claude",
        16: "claude",
        17: "codex",
      },
    })
    expect(look.found.map(plain)).toContainEqual(["claude", 10, Date.UTC(2023, 10, 15), null])
    // Later than the look, and no date at all.
    expect(look.found.filter((r) => r.pid === 15 || r.pid === 16).map((r) => r.startedAt.orNull())).toEqual([
      null,
      null,
    ])
    expect([look.why.orNull(), look.isWhole]).toEqual([null, true])
    expect(JSON.stringify(look)).not.toContain(SECRET)
  })
  it("leaves out itself and all that descends from it", async () => {
    const said = [
      ...[line(100, "claude"), line(101, "sh", { parent: 100 }), line(102, "claude", { parent: 101 })],
      ...[line(103, "claude", { parent: 55 }), line(104, "codex", { parent: 105 }), line(105, "sh", { parent: 104 })],
    ]
    expect(agentsOf(await macLook(psWith(said.join("\n")), { self: 100 }))).toEqual({ 103: "claude", 104: "codex" })
  })
  it("counts an agent once that started itself again", async () => {
    const said = [
      line(10, "codex"),
      line(11, "/a/codex", { parent: 10 }),
      line(12, "sh", { parent: 11 }),
      line(13, "codex", { parent: 12 }),
      line(14, "claude", { parent: 10 }),
    ]
    expect(agentsOf(await macLook(psWith(said.join("\n"))))).toEqual({ 10: "codex", 13: "codex", 14: "claude" })
  })
  it("says why it could not, with nothing of what `ps` said", async () => {
    const limits = { ...ROOMY, processes: 2 }
    const three = [line(10, "claude"), line(11, "x"), line(12, "claude")].join("\n")
    const over = await macLook(psWith(three), { limits })
    expect([over.found.length, over.why.orNull(), over.isWhole]).toEqual([1, "there are over 2 processes", false])
    const just = await macLook(psWith(`${three}\n`), { limits: { ...limits, processes: 3 } })
    expect([just.found.length, just.why.orNull(), just.isWhole]).toEqual([2, null, true])
    const said = line(10, `claude ${SECRET}`)
    for (const [ps, why] of [
      [psWith(said, "exit 1"), "it did not end well"],
      [psWith(said, `echo ${SECRET} >&2; exit 2`), "it did not end well"],
      [join(tempHome(), "ps"), "it is not there"],
    ] as const) {
      const look = await macLook(ps)
      expect([look.found, look.why.orNull(), look.isWhole]).toEqual([[], `${ps}: ${why}`, false])
    }
    const much = await macLook(psWith(`${said}\n`.repeat(100)), { limits: { ...ROOMY, psBytes: 1000 } })
    expect([much.found, much.isWhole]).toEqual([[], false])
    expect(much.why.orNull()).toMatch(/: it said over [\d.]+ MB$/)
    const slow = await macLook(psWith(said, "exec /bin/sleep 180"), { limits: { ...ROOMY, psMs: 200 } })
    expect([slow.found, slow.isWhole]).toEqual([[], false])
    expect(slow.why.orNull()).toMatch(/it took over 0\.2 seconds$/)
  })
  it("has its own time, and ends a `ps` that never ends by itself, also one that won't", async () => {
    const own = await macLook(psWith(line(10, "claude"), "exec /bin/sleep 0.2"), {
      limits: { ...ROOMY, ms: 10 },
    })
    expect([own.found.length, own.isWhole]).toEqual([1, true])
    const { look, over } = lookAtRunning(NOW, () => true, never, {
      ...{ platform: "darwin", ps: psWith("", "trap '' TERM\nexec /bin/sleep 180") },
      limits: { ...ROOMY, psMs: 200 },
    })
    expect((await look).orThrow().isWhole).toBe(false)
    // It would be there for 180 seconds, which is longer than a test may take.
    await over
  })
  it("ends `ps` when the node stops", async () => {
    const stop = new AbortController()
    const { look, over } = lookAtRunning(NOW, () => true, stop.signal, {
      ...{ platform: "darwin", ps: psWith("", "exec /bin/sleep 180") },
      // Or its own time would end it, and not the stop.
      limits: { ...RUNNING_LIMITS, psMs: 180_000 },
    })
    stop.abort()
    expect((await look).isNone()).toBe(true)
    await over
  })
})

/** The two that call the real thing. Each looks only for the line of its own process, and says nothing of another. */
describe("the real system", () => {
  const isMine = (startedAt: number): boolean => startedAt <= Date.now() && startedAt > Date.now() - 60 * 60_000
  it.runIf(process.platform === "darwin")("gives a line of `/bin/ps` that is read as it should be", async () => {
    // Under the name of an agent, or its line would not be kept. What `ps` calls it is the first part of its line.
    const { spawn } = await import("node:child_process")
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 180_000)"], {
      argv0: "/x y/claude",
      stdio: "ignore",
    })
    const { found, isWhole } = (
      await lookAtRunning(Date.now(), () => true, never, { self: -1, limits: ROOMY }).look
    ).orThrow()
    child.kill("SIGKILL")
    const own = found.filter((r) => r.pid === child.pid)
    expect([isWhole, own.length, own[0]?.agent]).toEqual([true, 1, "claude"])
    expect(own[0]?.startedAt.exists(isMine)).toBe(true)
  })
  it.runIf(process.platform === "linux")("gives a `/proc` that is read as it should be", async () => {
    const { spawn } = await import("node:child_process")
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 180_000)"], {
      argv0: "/x y/claude",
      stdio: "ignore",
      cwd: "/",
    })
    const { found, isWhole } = (
      await lookAtRunning(Date.now(), () => true, never, { self: -1, limits: ROOMY }).look
    ).orThrow()
    child.kill("SIGKILL")
    const own = found.filter((r) => r.pid === child.pid)
    expect([isWhole, own.length, own[0]?.agent, own[0]?.folder.orNull()]).toEqual([true, 1, "claude", "/"])
    expect(own[0]?.startedAt.exists(isMine)).toBe(true)
  })
})

const world = () => {
  const p = places()
  const warn = vi.fn<(text: string) => void>()
  const store = openFacts(p, warn).orThrow()
  return { p, store, keeper: keeperIn(store, warn) }
}
const one = (agent: string, pid: number, startedAt?: number, folder?: string): Running => ({
  ...{ agent, pid, parent: 1, startedAt: Option(startedAt), folder: Option(folder) },
})
const saw = (at: number, found: ReadonlyArray<Running>, more: Partial<RunningLook> = {}): RunningLook => ({
  ...{ at, found, why: None(), isWhole: true, ...more },
})
const items = (p: Places) =>
  readItems(p)
    .map((all) => all.filter((i) => i.kind === RUNNING).map((i) => [i.name, i.value]))
    .getOrElse(() => [])
const facts = (p: Places) => readFacts(p).orThrow()

describe("the running agents as they are kept", () => {
  it("are one thing for each agent, and never a change", () => {
    const { p, keeper, store } = world()
    keeper.runs("1.0.0", 1)
    keeper.sawRunning(saw(2, [one("codex", 7, 50, "/b"), one("claude", 8, 60, "/b"), one("codex", 9, 40, "/a")]))
    const [first, second] = readItems(p).orThrow()
    expect(first).toEqual({
      ...{ kind: RUNNING, name: "claude", value: "1", detail: { oldestAt: 60, folders: ["/b"] }, since: 2, seenAt: 2 },
    })
    expect(second?.detail).toEqual({ oldestAt: 40, folders: ["/a", "/b"] })
    expect(keeper.state().running).toBe(3)
    // `since` moves with the number, and not with each look.
    keeper.sawRunning(saw(3, [one("codex", 7), one("claude", 8)]))
    expect(
      readItems(p)
        .orThrow()
        .map((i) => [i.name, i.since, i.seenAt]),
    ).toEqual([
      ["claude", 2, 3],
      ["codex", 3, 3],
      ["fleet-node", 1, 1],
    ])
    // One that is not whole takes nothing away and puts no smaller number there.
    keeper.sawRunning(saw(4, [], { isWhole: false, why: Option("x") }))
    expect([items(p).length, keeper.state().runningFault.orNull()]).toEqual([2, "x"])
    keeper.sawRunning(saw(5, [one("codex", 7)]))
    expect([items(p), keeper.state().runningFault.orNull()]).toEqual([[["codex", "1"]], null])
    keeper.sawRunning(saw(6, []))
    expect(items(p)).toEqual([])
    keeper.sawRunning(saw(7, [one("codex", 7)]))
    keeper.forgetRunning()
    expect(
      readItems(p)
        .orThrow()
        .map((i) => i.kind),
    ).toEqual(["program"])
    expect(facts(p).map((f) => f.kind)).toEqual(["program"])
    store.close()
  })
  it("keep their own reason when they can't be written, and their own date", () => {
    const { p, keeper, store } = world()
    const tool = { at: 1, kind: "tool", name: "claude", value: "1", there: true }
    store.add([tool], [{ ...tool, now: Option("1"), detail: {} }]).orThrow()
    keeper.sawRunning(saw(2, [one("claude", 8)]))
    expect(
      readItems(p)
        .orThrow()
        .map((i) => [i.kind, i.since]),
    ).toEqual([
      [RUNNING, 2],
      ["tool", 1],
    ])
    const db = new DatabaseSync(dbPath(p, "inventory.db"))
    db.exec(`CREATE TRIGGER no BEFORE INSERT ON item WHEN new.kind = '${RUNNING}' BEGIN SELECT raise(ABORT, 'x'); END`)
    db.close()
    keeper.sawRunning(saw(3, [one("claude", 8), one("claude", 9)]))
    keeper.sawSetup({ at: 4, found: [], why: None(), whole: [] })
    keeper.sawSessions({ at: 4, found: [], why: None(), whole: [] })
    expect(keeper.state().off.orNull()).toContain("inventory.db")
    // All of it or nothing.
    expect(items(p)).toEqual([["claude", "1"]])
    store.close()
  })
  it("have at most 20 folders, each once, and say how many more", () => {
    const { p, keeper, store } = world()
    const found = Array.from({ length: 50 }, (_, i) =>
      one("claude", i, i + 1, `/srv/${String(i % 25).padStart(2, "0")}`),
    )
    keeper.sawRunning(saw(1, found))
    const detail = readItems(p).orThrow()[0]?.detail
    expect(detail).toMatchObject({ oldestAt: 1, moreFolders: 5 })
    expect(detail?.folders).toEqual(Array.from({ length: 20 }, (_, i) => `/srv/${String(i).padStart(2, "0")}`))
    expect(byAgent([])).toEqual([])
    store.close()
  })
  it("are never among what the hub is told", () => {
    const { keeper, store } = world()
    keeper.runs("1.0.0", 1)
    keeper.sawRunning(saw(2, [one("claude", 1, 1, "/srv/shop")]))
    // Not even if a fault made a change of it.
    store.add([{ at: 3, kind: RUNNING, name: "claude", value: "1", there: true }]).orThrow()
    for (const hasTools of [true, false]) {
      const told = keeper.toTell(hasTools).orThrow()
      expect(told.map((c) => c.name)).toEqual(["fleet-node"])
    }
    store.close()
  })
})

const statusIn = (p: Places) => JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
const BUSY: Processes = {
  10: { comm: "claude", cwd: "/srv/shop", cmd: ["claude", "--key", SECRET] },
  11: { cmd: ["node", "/a/claude.js", SECRET], cwd: "/srv/shop" },
  12: { cmd: ["codex", `--key=${SECRET}`], cwd: "/srv/bakery" },
  13: { cmd: ["node", SECRET], cwd: `/srv/${SECRET}` },
}
const COUNTS = [
  ["claude", "2"],
  ["codex", "1"],
]
const NO_MORE = { agentSetup: false, agentSessions: false }
const nodeOn = (proc: string, more: object = {}, launcher = None<number>()) =>
  node({}, { ...NO_MORE, ...more }, launcher, { platform: "linux", proc })
const looked = (proc: string) => fs.opened.filter((path) => path.startsWith(proc)).length

describe("a node that notes which agents run", () => {
  it("does so with no word in local.json, keeps no argument, and tells the hub no more of it than how many", async () => {
    const w = await nodeOn(procWith(BUSY))
    const logged: Array<unknown> = []
    const spies = (["log", "error", "warn", "info"] as const).map((k) =>
      vi.spyOn(console, k).mockImplementation((...t) => void logged.push(...t)),
    )
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((t) => logged.push(t) > 0)
    const n = w.open()
    await until(n, () => expect(items(w.p)).toEqual(COUNTS))
    await until(n, () => expect(statusIn(w.p).inventory?.agentRunning).toEqual({ here: 3, why: null }))
    await n.close()
    const before = w.hub.histories.length
    const again = w.open()
    await until(again, () => expect(w.hub.histories.slice(before).some((r) => r.changes !== null)).toBe(true))
    await again.close()
    ;[spy, ...spies].forEach((s) => s.mockRestore())
    const told = JSON.stringify([w.hub.histories, w.hub.seen])
    for (const no of ["/srv/", SECRET]) expect(told).not.toContain(no)
    for (const no of [RUNNING, "claude", "codex"]) expect(besidesCounts(w.hub)).not.toContain(no)
    const said = await call(w.p, "status")
    expect(said.out).toMatch(/^running {3}agent programs that ran at the last look: 3$/m)
    const files = ["inventory.db", "inventory.db-wal"].map((f) => join(w.p.data, f)).filter((f) => existsSync(f))
    const kept = files.map((f) => readFileSync(f, "latin1")).join("")
    expect(kept).toContain("/srv/bakery")
    const all = [kept, readFileSync(statusPath(w.p), "utf8"), JSON.stringify(logged), said.out, said.err]
    all.push((await call(w.p, "inventory", "--json")).out)
    for (const text of all) expect(text).not.toContain(SECRET)
    expect(facts(w.p).some((f) => f.kind === RUNNING)).toBe(false)
    expect((await call(w.p, "inventory", "--changes")).out).not.toContain(RUNNING)
  })
  it("does it again after its own time, and then one that ended is gone", async () => {
    const proc = procWith(BUSY)
    const w = await nodeOn(proc)
    const slow = w.open()
    await until(slow, () => expect(items(w.p)).toEqual(COUNTS))
    rmSync(join(proc, "12"), { recursive: true })
    const once = looked(proc)
    await someSyncs(slow)
    expect(looked(proc)).toBe(once)
    await slow.close()
    const n = w.open({ runningMs: 0 })
    await until(n, () => expect(items(w.p)).toEqual([["claude", "2"]]))
    await n.close()
    const early = w.open({ firstLookMs: 60_000, runningMs: 0 })
    const then = looked(proc)
    await someSyncs(early)
    await early.close()
    expect(looked(proc)).toBe(then)
  })
  it("is turned off by its own switch, which takes them out, and on again", async () => {
    const proc = procWith(BUSY)
    const w = await nodeOn(proc)
    const first = w.open()
    await until(first, () => expect(items(w.p)).toEqual(COUNTS))
    await first.close()
    for (const off of [{ agentRunning: false }, { inventory: false }]) {
      const before = looked(proc)
      w.settings({ ...NO_MORE, ...off })
      const n = w.open()
      await someSyncs(n)
      await n.close()
      expect(looked(proc)).toBe(before)
      expect((await call(w.p, "status")).out).not.toContain("that ran")
      expect(items(w.p)).toEqual([])
    }
    // The command looks whatever the switch says.
    expect((await callWith({ platform: "linux", proc }, w.p, "running")).out).toContain("claude  2 running")
    w.settings(NO_MORE)
    const on = w.open()
    await until(on, () => expect(items(w.p)).toEqual(COUNTS))
    await on.close()
  })
  it("doesn't look while its version is on trial", async () => {
    const proc = procWith(BUSY)
    const w = await nodeOn(proc, {}, Option(1))
    mkdirSync(w.p.state, { recursive: true, mode: 0o700 })
    const trial = { version: PROGRAM_VERSION, id: "0b8f5a52-6c1e-4d3a-9f27-000000000001", startedAt: 1, crashes: 0 }
    const now = { updateVersion: 1, current: PROGRAM_VERSION, previous: null, pending: null, last: null }
    put(pointerPath(w.p), JSON.stringify({ ...now, trial }))
    const n = w.open()
    await someSyncs(n)
    await n.close()
    expect(looked(proc)).toBe(0)
  })
  it("goes on while a job runs on Linux, and waits for it on macOS", async () => {
    const w = await nodeOn(procWith(BUSY))
    w.hub.orders.push(jobOrder("long"))
    const n = w.open({ firstLookMs: 200 })
    await until(n, () => expect(items(w.p)).toEqual(COUNTS))
    await n.close()
    const ps = psWith(line(10, "claude"))
    const mac = await node({}, NO_MORE, None(), { platform: "darwin", ps })
    mac.hub.orders.push(jobOrder("long"))
    const m = mac.open()
    await someSyncs(m)
    expect([items(mac.p), existsSync(join(ps, "../asked"))]).toEqual([[], false])
    await m.close()
    // With no job it does.
    mac.hub.orders.splice(0)
    const free = mac.open()
    await until(free, () => expect(items(mac.p)).toEqual([["claude", "1"]]))
    await free.close()
  })
  it("never has two looks at once, also when one is held up", async () => {
    const proc = procWith(BUSY)
    const w = await nodeOn(proc)
    const held = Promise.withResolvers<void>()
    fs.hold = { end: "13/cmdline", until: held.promise }
    const n = w.open({ runningMs: 0 })
    const times = () => fs.opened.filter((path) => path === join(proc, "13/cmdline")).length
    await until(n, () => expect(times()).toBe(1))
    await someSyncs(n)
    expect(times()).toBe(1)
    fs.hold = null
    held.resolve()
    await until(n, () => expect(times()).toBeGreaterThan(1))
    await n.close()
  })
  it("needs no hub, and says in `status` why the last look could not finish", async () => {
    const w = await nodeOn(join(tempHome(), "none"))
    w.hub.close()
    const n = w.open()
    await until(n, () => expect(statusIn(w.p).inventory?.agentRunning?.why).toContain("it is not there"))
    await n.close()
    expect((await call(w.p, "status")).out).toMatch(
      /that ran at the last look: 0\. The last look could not finish: .*: it is not there$/m,
    )
  })
  it("syncs and keeps the rest when this can't be written", async () => {
    const w = await nodeOn(procWith(BUSY))
    openFacts(w.p, () => undefined)
      .orThrow()
      .close()
    const db = new DatabaseSync(dbPath(w.p, "inventory.db"))
    db.exec(`CREATE TRIGGER no BEFORE INSERT ON item WHEN new.kind = '${RUNNING}' BEGIN SELECT raise(ABORT, 'x'); END`)
    db.close()
    const n = w.open()
    await until(n, () => expect(statusIn(w.p).inventory?.off).toContain("inventory.db"))
    await someSyncs(n)
    await n.close()
    expect(statusIn(w.p)).toMatchObject({ why: null, history: { off: null }, inventory: { agentRunning: { here: 0 } } })
    expect(
      readItems(w.p)
        .orThrow()
        .map((i) => i.kind),
    ).toContain("program")
  })
})

describe("`agentRunning` in local.json", () => {
  it("is on when left out, and must be true or false", () => {
    expect(localIn({ localVersion: 1 }).orThrow().agentRunning).toBe(true)
    const off = localIn({ localVersion: 1, agentRunning: false }).orThrow()
    expect(off).toMatchObject({ agentRunning: false, agentSessions: true, unknown: [] })
    const bad = localIn({ localVersion: 1, agentRunning: "no" })
    expect(
      bad.fold(
        (e) => e.message,
        () => "",
      ),
    ).toBe("agentRunning must be true or false")
  })
})

describe("fleet-node running", () => {
  const START = new Date((MACHINE + 1) * 1000).toISOString().replace(".000", "")
  it("looks now, and shows how many, since when and where, with no service and nothing written", async () => {
    const p = places()
    const from = { platform: "linux", proc: procWith(BUSY) } as const
    const { code, out, err } = await callWith(from, p, "running")
    expect([code, err]).toEqual([0, ""])
    expect(out.split("\n")).toEqual([
      ...[`claude  2 running  the oldest since ${START}`, "  /srv/shop"],
      ...[`codex  1 running  since ${START}`, "  /srv/bakery"],
    ])
    const asJson = JSON.parse((await callWith(from, p, "running", "--json")).out) as object
    expect(asJson).toEqual({
      ...{ runningVersion: 1, at: expect.any(Number) },
      running: [
        { agent: "claude", count: 2, oldestAt: (MACHINE + 1) * 1000, folders: ["/srv/shop"], moreFolders: 0 },
        { agent: "codex", count: 1, oldestAt: (MACHINE + 1) * 1000, folders: ["/srv/bakery"], moreFolders: 0 },
      ],
    })
    expect(out + JSON.stringify(asJson)).not.toContain(SECRET)
    expect([p.state, p.data, p.config].filter((dir) => existsSync(dir))).toEqual([])
  })
  it("shows what is over 20 folders as a number, and a start that is not known", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 21 }, (_, i) => [10 + i, { comm: "aider", cwd: `/srv/${i}`, ticks: -1 }]),
    )
    const { out } = await callWith({ platform: "linux", proc: procWith(many) }, places(), "running")
    expect(out.split("\n").at(0)).toBe("aider  21 running  start not known")
    expect(out.split("\n").at(-1)).toBe("  and 1 more folders")
  })
  it("ends with 0 when none runs, and with 1 when that is not known", async () => {
    const none = { platform: "linux", proc: procWith({}) } as const
    expect(await callWith(none, places(), "running")).toEqual({ code: 0, out: "no agent program runs", err: "" })
    expect(JSON.parse((await callWith(none, places(), "running", "--json")).out)).toMatchObject({ running: [] })
    const other = await callWith({ platform: "freebsd" }, places(), "running")
    expect([other.code, other.out]).toEqual([1, ""])
    expect(other.err).toContain("which programs run is not known on this system")
    for (const stray of [["--changes"], ["--kind", "tool"], ["more"]])
      expect((await callWith(none, places(), "running", ...stray)).code).toBe(2)
    expect((await callWith(none, places(), "status", "--json")).code).toBe(2)
  })
})

describe("fleet-node inventory with the running agents", () => {
  it("shows how many, since when, and when that was seen", async () => {
    const { p, keeper, store } = world()
    keeper.sawRunning(saw(MACHINE * 1000, [one("claude", 1, 0), one("claude", 2, 5000), one("codex", 3)]))
    store.close()
    const rows = (await call(p, "inventory", "--kind", RUNNING)).out.split("\n").map((l) => l.split(/ {2,}/))
    const at = "seen 2023-11-14T22:13:20Z"
    expect(rows).toEqual([
      [RUNNING, "claude", "2 running", "the oldest since 1970-01-01T00:00:00Z", at],
      [RUNNING, "codex", "1 running", "start not known", at],
    ])
  })
})
