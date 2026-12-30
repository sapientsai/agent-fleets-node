/**
 * Which agent programs run now. A command line can hold a secret, so all that is ever taken of one is whether it names a program of
 * `AGENTS`. The text itself stays in the function that compares it: it is not kept, not shown, and in no message.
 */
import { execFile, type ExecFileException } from "node:child_process"
import { lstat, open, readlink } from "node:fs/promises"
import { isAbsolute, join } from "node:path"

import type { Either } from "functype"
import { Left, List, Map, None, Option, Ref, Right, Try } from "functype"

import { because } from "./files"
import { shown } from "./find"
import { entriesOf, inTurn, type Looking, ownUid, watch } from "./look"
import { AGENTS } from "./tools"

export type Running = {
  readonly agent: string
  readonly pid: number
  readonly parent: number
  /** None when it would be a time that can't be right. */
  readonly startedAt: Option<number>
  /** Not known on macOS, or when it can't be read. */
  readonly folder: Option<string>
}
/** One look, also one that could not finish. Only one that is whole says what does not run. */
export type RunningLook = {
  readonly at: number
  readonly found: ReadonlyArray<Running>
  readonly why: Option<string>
  readonly isWhole: boolean
}
export type RunningLimits = {
  readonly processes: number
  readonly ms: number
  /** On macOS, where another program has to start for it. */
  readonly psMs: number
  readonly psBytes: number
}
export const RUNNING_LIMITS: RunningLimits = { processes: 20_000, ms: 2000, psMs: 5000, psBytes: 4 * 1024 * 1024 }
/** What is read of a command line at most. */
const LINE_BYTES = 4096
/** The numbers of a process, with the name of its program. */
const STAT_BYTES = 4096
/** It has a line for the interrupts that is long on a large machine. */
const MACHINE_BYTES = 1024 * 1024
/** So many at a time: enough to be quick, and few enough to let the rest of the program go on. */
const AT_ONCE = 16
const MOST_STEPS = 32
/** What Linux shows to programs, on every machine that Node runs on. */
const TICKS_PER_SECOND = 100

const ENDING = /\.(?:js|mjs|cjs|ts|py|sh)$/
const INTERPRETER = /^(?:node|bun|deno|sh|bash|zsh|dash|env|python[0-9.]*)$/
const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1)
const agentIn = (path: string): Option<string> => {
  const name = baseOf(path).replace(ENDING, "")
  return Option(AGENTS.find((agent) => agent === name))
}
/** The second part counts only after what runs a script, or `vim claude` would be an agent. */
const agentOf = (line: string): Option<string> => {
  const [first = "", second = ""] = line.split("\0", 2)
  return agentIn(first).orElse(() => (INTERPRETER.test(baseOf(first)) ? agentIn(second) : None()))
}

type Process = { readonly pid: number; readonly parent: number }
/** This program starts agents itself, to ask for a version or as a job, and none of what descends from it counts. */
const isOwn = ({ pid, parent }: Process, self: number, parents: Map<number, number>): boolean => {
  const isUnder = (one: number, steps: number): boolean =>
    one === self ||
    (one > 1 &&
      steps > 0 &&
      parents.get(one).fold(
        () => false,
        (next) => isUnder(next, steps - 1),
      ))
  return pid === self || isUnder(parent, MOST_STEPS - 1)
}
/** One read, because the system gives all that there is at once, up to so many. */
const readSome = async (path: string, most: number): Promise<string> => {
  const file = await open(path, "r")
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(most), 0, most, 0)
    return buffer.toString("utf8", 0, bytesRead)
  } finally {
    await file.close()
  }
}
type Stat = Process & { readonly name: string; readonly state: string; readonly ticks: number }
/** The name stands in brackets and can have any sign in it, also a bracket. */
const statIn = (pid: number, text: string): Stat => {
  const end = text.lastIndexOf(")")
  const rest = text.slice(end + 2).split(" ")
  return {
    ...{ pid, name: text.slice(text.indexOf("(") + 1, end), state: String(rest[0]) },
    ...{ parent: Number(rest[1]), ticks: Number(rest[19]) },
  }
}
/** One that ended, and that nobody has asked about yet. It doesn't run any more. */
const ENDED: ReadonlyArray<string> = ["Z", "X"]

/** Where the processes are looked up. A test gives its own. */
export type ProcessSource = {
  readonly platform: NodeJS.Platform
  readonly uid: number
  /** This program, which is not counted, and neither is what it started. */
  readonly self: number
  readonly proc: string
  readonly ps: string
}
type Given = ProcessSource & { readonly limits: RunningLimits }
type Work = {
  readonly keep: (some: ReadonlyArray<Running>) => void
  readonly fail: (why: string) => void
  readonly goesOn: () => boolean
  readonly signal: AbortSignal
}

/** The numbers of the processes, one more than the limit when there are too many. */
async function* pidsIn({ proc, limits }: Given, goesOn: () => boolean): AsyncGenerator<number, void, void> {
  const many = Ref(0)
  for await (const { name } of entriesOf(proc, goesOn)) {
    if (!/^[1-9]\d{0,9}$/.test(name)) continue
    many.set(many.get() + 1)
    yield Number(name)
    if (many.get() > limits.processes) return
  }
}
const inProc = async (at: number, given: Given, { keep, fail, goesOn }: Work): Promise<void> => {
  const { proc, limits, uid, self } = given
  const stat = async (pid: number): Promise<Stat> =>
    statIn(pid, await readSome(join(proc, String(pid), "stat"), STAT_BYTES))
  /** Those above it, as far up as is looked. */
  const above = async (pid: number, steps: number): Promise<ReadonlyArray<readonly [number, number]>> => {
    if (pid <= 1 || pid === self || steps === 0) return []
    return (await Try.fromPromise(stat(pid))).toOption().foldAsync(
      () => Promise.resolve([]),
      async ({ parent }) => [[pid, parent] as const].concat(await above(parent, steps - 1)),
    )
  }
  const startOf = (ticks: number, machineAt: Option<number>): Option<number> =>
    machineAt
      .map((from) => from + (ticks * 1000) / TICKS_PER_SECOND)
      .filter((t) => Number.isSafeInteger(t) && ticks >= 0 && t <= at)
  const machine = Ref(None<Promise<Option<number>>>())
  /** When the machine started. Asked for once, and only when there is an agent. */
  const machineAt = (): Promise<Option<number>> =>
    machine.get().getOrElse(() => {
      const asked = Try.fromPromise(readSome(join(proc, "stat"), MACHINE_BYTES)).then((read) =>
        read
          .toOption()
          .flatMap((text) => Option(/^btime (\d{1,12})$/m.exec(text)?.[1]))
          .map((s) => Number(s) * 1000),
      )
      machine.set(Option(asked))
      return asked
    })
  const lookAtOne = async (pid: number): Promise<ReadonlyArray<Running>> => {
    if ((await lstat(join(proc, String(pid)))).uid !== uid) return []
    const { name, state, parent, ticks } = await stat(pid)
    if (ENDED.includes(state)) return []
    const agent = await agentIn(name).foldAsync(
      async () => agentOf(await readSome(join(proc, String(pid), "cmdline"), LINE_BYTES)),
      (known) => Promise.resolve(Option(known)),
    )
    return agent.foldAsync(
      () => Promise.resolve([]),
      async (known) => {
        if (isOwn({ pid, parent }, self, Map(await above(parent, MOST_STEPS)))) return []
        const cwd = (await Try.fromPromise(readlink(join(proc, String(pid), "cwd")))).toOption()
        const folder = cwd.filter(isAbsolute).map(shown)
        return [{ agent: known, pid, parent, startedAt: startOf(ticks, await machineAt()), folder }]
      },
    )
  }
  const listed = await Try.fromPromise(Array.fromAsync(pidsIn(given, goesOn)))
  if (listed.isFailure()) return fail(`${proc}: ${because(listed.error as Error).message}`)
  const pids = listed.getOrElse(() => [])
  if (pids.length > limits.processes) fail(`there are over ${limits.processes} processes`)
  const all = pids.slice(0, limits.processes)
  const starts = Array.from({ length: Math.ceil(all.length / AT_ONCE) }, (_, i) => i * AT_ONCE)
  await inTurn(starts, async (from) => {
    if (!goesOn()) return
    // One that ends meanwhile, or that can't be read, is just not there.
    const some = await Promise.all(
      all
        .slice(from, from + AT_ONCE)
        .map(async (pid) => (await Try.fromPromise(lookAtOne(pid))).getOrElse((): ReadonlyArray<Running> => [])),
    )
    if (some.some((s) => s.length > 0)) keep(some.flat())
  })
}

/** Its number, its parent's, its user's, its start in five parts, and then what is its first argument and not its path. */
const LINE =
  /^ *(\d{1,10}) +(\d{1,10}) +(\d{1,10}) +([A-Z][a-z]{2} +[A-Z][a-z]{2} +\d{1,2} +\d{2}:\d{2}:\d{2} +\d{4}) +(\S.*)$/
type Listed = Process & { readonly uid: number; readonly start: string; readonly agent: Option<string> }
const lineIn = (line: string): Option<Listed> =>
  Option(LINE.exec(line)).map(([, pid, parent, uid, start, said = ""]) => ({
    ...{ pid: Number(pid), parent: Number(parent), uid: Number(uid), start: String(start) },
    // A program can write over it, and then its arguments can stand there too.
    agent: agentIn(said.trimEnd()).orElse(() => agentIn(said.split(" ", 1)[0] ?? "")),
  }))
/** The error itself has all that was said in it, so nothing of that goes on. */
const whyNoPs = (e: ExecFileException, { psMs, psBytes }: RunningLimits): string => {
  if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return `it said over ${psBytes / 1024 / 1024} MB`
  if (typeof e.code === "string") return because(e).message
  return e.killed === true ? `it took over ${psMs / 1000} seconds` : "it did not end well"
}
const askPs = ({ ps, limits }: Given, signal: AbortSignal): Promise<Either<Error, string>> =>
  new Promise((done) => {
    execFile(
      ps,
      ["-axww", "-o", "pid=,ppid=,uid=,lstart=,comm="],
      {
        ...{ cwd: "/", env: { LANG: "C", TZ: "UTC" }, encoding: "utf8", signal },
        ...{ timeout: limits.psMs, maxBuffer: limits.psBytes, killSignal: "SIGKILL" },
      },
      (e, said) => done(e === null ? Right(said) : Left(new Error(whyNoPs(e, limits)))),
    )
  })
const inPs = async (at: number, given: Given, { keep, fail, goesOn, signal }: Work): Promise<void> => {
  const { uid, self, limits, ps } = given
  if (!goesOn()) return
  const said = await askPs(given, signal)
  said.fold(
    (e) => fail(`${ps}: ${e.message}`),
    (text) => {
      const lines = text.split("\n", limits.processes + 1).filter((line) => line !== "")
      if (lines.length > limits.processes) fail(`there are over ${limits.processes} processes`)
      const all = lines.slice(0, limits.processes).flatMap((line) => lineIn(line).toArray())
      const parents = Map(all.map((p) => [p.pid, p.parent] as const))
      keep(
        all.flatMap(({ pid, parent, uid: owner, start, agent }) => {
          if (owner !== uid || agent.isNone() || isOwn({ pid, parent }, self, parents)) return []
          const startedAt = Option(Date.parse(`${start} UTC`)).filter((t) => t > 0 && t <= at)
          return agent.toArray().map((known) => ({ agent: known, pid, parent, startedAt, folder: None<string>() }))
        }),
      )
    },
  )
}

export const lookAtRunning = (
  at: number,
  mayGoOn: () => boolean,
  stop: AbortSignal,
  {
    platform = process.platform,
    limits = RUNNING_LIMITS,
    uid = ownUid(),
    self = process.pid,
    proc = "/proc",
    ps = "/bin/ps",
  }: Partial<Given> = {},
): Looking<RunningLook> => {
  const isMac = platform === "darwin"
  const { goesOn, say, why, isLate, until } = watch(isMac ? limits.psMs : limits.ms, mayGoOn, stop)
  const found = Ref(List<Running>([]))
  const isWhole = Ref(true)
  const fail = (text: string): void => {
    isWhole.set(false)
    say(text)
  }
  const work: Work = { keep: (some) => void found.set(found.get().concat(List(some))), fail, goesOn, signal: stop }
  const given: Given = { platform, limits, uid, self, proc, ps }
  const run = async (): Promise<void> => {
    if (isMac) return inPs(at, given, work)
    if (platform === "linux") return inProc(at, given, work)
    fail("which programs run is not known on this system")
  }
  return until(run(), () => ({
    at,
    found: withoutSecond(found.get().toArray()),
    why: why(),
    isWhole: isWhole.get() && !isLate(),
  }))
}

/** `codex` from npm can be a script that starts the real program under itself. The two are one agent, and the upper one stays. */
const withoutSecond = (found: ReadonlyArray<Running>): ReadonlyArray<Running> => {
  const agents = Map(found.map((r) => [r.pid, r.agent] as const))
  return found.filter((r) => !agents.get(r.parent).contains(r.agent))
}

const MOST_FOLDERS = 20
/** All of one agent together. */
export type AgentRunning = {
  readonly agent: string
  readonly count: number
  readonly oldestAt: Option<number>
  readonly folders: ReadonlyArray<string>
  /** How many folders are left out, because there are too many to keep. */
  readonly moreFolders: number
}
export const byAgent = (found: ReadonlyArray<Running>): ReadonlyArray<AgentRunning> =>
  AGENTS.flatMap((agent) => {
    const of = found.filter((r) => r.agent === agent)
    if (of.length === 0) return []
    const starts = of.flatMap((r) => r.startedAt.toArray())
    const folders = List(of.flatMap((r) => r.folder.toArray()))
      .distinct()
      .toArray()
      .toSorted()
    return [
      {
        ...{ agent, count: of.length, oldestAt: Option(starts.toSorted((a, b) => a - b)[0]) },
        ...{ folders: folders.slice(0, MOST_FOLDERS), moreFolders: Math.max(0, folders.length - MOST_FOLDERS) },
      },
    ]
  })
