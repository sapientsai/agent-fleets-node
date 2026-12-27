/**
 * The launcher: it keeps one version of `fleet-node` running, the one that `update.json` names. The system starts this, and this
 * starts the program. A new version is on trial first: when it doesn't show in time that it works, the one before runs again. No order ever replaces it, only a person with `fleet-node install`. So it stays small, and asks for nothing
 * but Node.
 */
import { type ChildProcess, spawn } from "node:child_process"
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

import type { Wire } from "functype"

/** Goes up when what this file does changes, so that `install` can tell an old one. */
export const LAUNCHER_VERSION = 1
/** The variable that tells the program which launcher started it. */
export const LAUNCHER_ENV = "FLEET_NODE_LAUNCHER"
/** Where a version has its program, in its own folder. No version may ever move it, since an old launcher looks here. */
export const PROGRAM = ["dist", "cli.js"] as const

const NUMBER = "(?:0|[1-9]\\d{0,14})"
const PART = `(?:${NUMBER}|\\d*[a-z-][0-9a-z-]*)`
const VERSION = new RegExp(`^${NUMBER}(?:\\.${NUMBER}){2}(?:-${PART}(?:\\.${PART})*)?$`)
/** It names a folder, so it may hold nothing that leads out of one, and no capitals, which some disks take for small letters. */
export const isVersion = (v: unknown): v is string => typeof v === "string" && v.length <= 64 && VERSION.test(v)

const FIRST_WAIT_MS = 1000
const LONGEST_WAIT_MS = 60_000
/** How long to wait before the program is started again: 1 second, doubling up to 60, and back to 1 once it was up for 60. */
export const waitAfter = (before: number, upMs: number): number =>
  before === 0 || upMs >= LONGEST_WAIT_MS ? FIRST_WAIT_MS : Math.min(before * 2, LONGEST_WAIT_MS)

/** An update that is under way: the version, and the order that asked for it. */
export type Coming = { readonly version: string; readonly id: string }
export type Trial = Coming & { readonly startedAt: number; readonly crashes: number }
export type Last = Coming &
  Wire<{ readonly outcome: "done" | "rolled back"; readonly why: string | null; readonly at: number }>
/** What is in `update.json`. The program writes `pending` and then ends. All the rest is written here. */
export type State = Wire<{
  readonly updateVersion: 1
  /** The version that runs while there is no trial. */
  readonly current: string
  readonly previous: string | null
  /** In its folder, and waiting for the switch. */
  readonly pending: Coming | null
  /** It was switched to, and has not shown yet that it works. */
  readonly trial: Trial | null
  /** How the last update ended. */
  readonly last: Last | null
}>
export type Fault = { readonly why: string }

type Fields = Readonly<Record<string, unknown>>
const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v)
const isWhole = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const isComing = (v: unknown): v is Fields =>
  isObject(v) && isVersion(v.version) && typeof v.id === "string" && ID.test(v.id)
const isTrial = (v: unknown): boolean => isComing(v) && isWhole(v.startedAt) && isWhole(v.crashes)
const isLast = (v: unknown): boolean =>
  isComing(v) &&
  (v.outcome === "done" || v.outcome === "rolled back") &&
  (v.why === null || typeof v.why === "string") &&
  isWhole(v.at)
/** Keys that aren't known may be there, from a newer program, and stay there. */
export const stateIn = (v: unknown): State | Fault =>
  isObject(v) &&
  v.updateVersion === 1 &&
  isVersion(v.current) &&
  (v.previous === null || isVersion(v.previous)) &&
  (v.pending === null || isComing(v.pending)) &&
  (v.trial === null || isTrial(v.trial)) &&
  (v.last === null || isLast(v.last))
    ? (v as State)
    : { why: "it is not a version 1 update.json" }

/** What the program says to its launcher when it works, for as long as it is on trial. */
export const HEALTHY = "healthy"
/** What the launcher says to the program once `last` in `update.json` says how its update ended. */
export const SETTLED = "settled"

export type Limits = {
  /** How long a new version has to show that it works. */
  readonly trialMs: number
  /** Between two starts of a version on trial. */
  readonly againMs: number
  /** From SIGTERM to SIGKILL, for one that did not show it. */
  readonly graceMs: number
}
export const LIMITS: Limits = { trialMs: 5 * 60_000, againMs: 5000, graceMs: 30_000 }
/** A version on trial is given up when it has ended this often. */
const MOST_CRASHES = 3

export type Launching = {
  readonly read: () => Promise<State | Fault>
  /** On the disk when it is back, or what went wrong. */
  readonly write: (state: State) => Promise<ReadonlyArray<string>>
  /** What is wrong with the files of a version. With anything, it must not be started. */
  readonly check: (version: string) => Promise<ReadonlyArray<string>>
  readonly start: (version: string) => ChildProcess
  /** Its reason is the signal that is passed on. */
  readonly stop: AbortSignal
  readonly say: (text: string) => void
  /** In milliseconds, from any point. */
  readonly now: () => number
  /** By the calendar, in milliseconds. */
  readonly date: () => number
  readonly later: (ms: number, go: () => void) => void
  readonly limits: Limits
}
/** How a program ended. One without `isStarted` never ran. */
type Ended = { readonly how: string; readonly isStarted: boolean }
/** Until it is stopped, or can't tell what to run. Gives the exit code. */
export const launch = (o: Launching): Promise<number> => {
  const { stop, say, limits } = o
  const isStopped = (): boolean => stop.aborted
  const tooLate = `no good sync came within ${limits.trialMs / 60_000} minutes`
  const { promise, resolve } = Promise.withResolvers<number>()
  /** For a stop while no program runs. While one does, its end gives the answer. */
  const idle = (): void => resolve(0)
  const giveUp = (why: string): void => {
    say(why)
    resolve(1)
  }
  /** Whether it is on the disk. When not, that is said. */
  const put = async (state: State): Promise<boolean> => {
    const faults = await o.write(state)
    faults.forEach((why) => say(`update.json can't be written: ${why}`))
    return faults.length === 0
  }
  const run = (version: string, hear: (said: unknown, program: ChildProcess) => void) => {
    const { promise: ended, resolve: end } = Promise.withResolvers<Ended>()
    stop.removeEventListener("abort", idle)
    const program = o.start(version)
    const pass = (): void => void program.kill(stop.reason as NodeJS.Signals)
    const over = (how: Ended): void => {
      stop.removeEventListener("abort", pass)
      stop.addEventListener("abort", idle, { once: true })
      if (isStopped()) resolve(0)
      end(how)
    }
    stop.addEventListener("abort", pass, { once: true })
    program.on("message", (said) => hear(said, program))
    program.once("exit", (code, signal) => over({ how: signal ?? `exit ${code}`, isStarted: true }))
    // It comes for a signal that could not be sent too, and then there is a program that will still end.
    program.on("error", (e: NodeJS.ErrnoException) => {
      if (program.pid === undefined) over({ how: e.code ?? "no reason was given", isStarted: false })
    })
    return { program, ended }
  }

  /** The current version, until it ends. */
  const goOn = async (state: State, before: number): Promise<void> => {
    const { current } = state
    const faults = await o.check(current)
    if (isStopped()) return
    if (faults.length > 0) {
      giveUp(`fleet-node ${current} is not started: ${faults.join(", ")}`)
      return
    }
    const began = o.now()
    const { how } = await run(current, () => undefined).ended
    if (!isStopped()) await again(current, how, waitAfter(before, o.now() - began), state)
  }
  /** At once when an update waits that did not wait before, and else after a while. */
  const again = async (version: string, how: string, ms: number, was: State): Promise<void> => {
    const state = await o.read()
    if (isStopped()) return
    if ("current" in state && state.pending !== null && state.pending.id !== was.pending?.id) {
      begin(ms)
      return
    }
    say(`fleet-node ${version} ended (${how}). It starts again in ${ms / 1000} s`)
    o.later(ms, () => begin(ms))
  }

  const goBack = async (state: State, { version, id }: Coming, why: string): Promise<void> => {
    say(`fleet-node ${version} is given up, and ${state.current} runs again: ${why}`)
    const back: State = {
      ...{ ...state, pending: null, trial: null },
      last: { version, id, outcome: "rolled back", why, at: o.date() },
    }
    await put(back)
    if (!isStopped()) void goOn(back, 0)
  }
  /** One start of a version on trial. `late` is aborted when its time is up. */
  const attempt = async (state: State, trial: Trial, late: AbortSignal): Promise<void> => {
    const { version, id } = trial
    const faults = await o.check(version)
    if (isStopped()) return
    if (faults.length > 0) {
      faults.forEach(say)
      await goBack(state, trial, "its files can't be trusted")
      return
    }
    const [proven, over] = [new AbortController(), new AbortController()]
    const [isProven, isLate] = [() => proven.signal.aborted, () => late.aborted]
    const began = o.now()
    const prove = async (program: ChildProcess): Promise<void> => {
      if (isLate() || isProven()) return
      const last: Last = { version, id, outcome: "done", why: null, at: o.date() }
      // When that fails, the program says so again after its next sync, and then this is tried again.
      if (!(await put({ ...state, current: version, previous: state.current, trial: null, last }))) return
      proven.abort()
      say(`fleet-node ${version} works, and is the version that runs from now on`)
      // Without a channel it is ending, and the next one that starts reads the file.
      program.send(SETTLED, () => undefined)
    }
    const { program, ended } = run(version, (said, from) => (said === HEALTHY ? void prove(from) : undefined))
    const end = (): void => {
      if (isProven()) return
      program.kill("SIGTERM")
      o.later(limits.graceMs, () => (over.signal.aborted ? undefined : void program.kill("SIGKILL")))
    }
    late.addEventListener("abort", end, { once: true })
    const { how, isStarted } = await ended
    over.abort()
    late.removeEventListener("abort", end)
    if (isStopped()) return
    if (isProven()) {
      await again(version, how, waitAfter(0, o.now() - began), { ...state, pending: null })
      return
    }
    const crashes = trial.crashes + 1
    if (isLate() || !isStarted || crashes >= MOST_CRASHES) {
      const ends = isStarted
        ? `it ended ${crashes} times before it worked (${how})`
        : `it could not be started (${how})`
      await goBack(state, trial, isLate() ? tooLate : ends)
      return
    }
    say(`fleet-node ${version} ended during its trial (${how}). It starts again in ${limits.againMs / 1000} s`)
    const next = { ...trial, crashes }
    await put({ ...state, trial: next })
    await rest(limits.againMs, late)
    if (isStopped()) return
    await (isLate() ? goBack(state, trial, tooLate) : attempt({ ...state, trial: next }, next, late))
  }
  const rest = (ms: number, cut: AbortSignal): Promise<void> => {
    const { promise: over, resolve: end } = Promise.withResolvers<void>()
    if (cut.aborted) end()
    cut.addEventListener("abort", () => end(), { once: true })
    o.later(ms, end)
    return over
  }
  const tryOut = async (state: State, { version, id }: Coming, before: number): Promise<void> => {
    const trial: Trial = { version, id, startedAt: o.date(), crashes: 0 }
    const switched: State = { ...state, pending: null, trial }
    const isSwitched = await put(switched)
    if (isStopped()) return
    if (!isSwitched) {
      // It still waits, and is tried again when the program ends the next time.
      await goOn(state, before)
      return
    }
    say(`fleet-node ${version} is on trial, and ${state.current} is the one to go back to`)
    const late = new AbortController()
    o.later(limits.trialMs, () => late.abort())
    await attempt(switched, trial, late.signal)
  }
  const begin = (before: number): void =>
    void o.read().then((state) => {
      if (isStopped()) {
        resolve(0)
        return undefined
      }
      if ("why" in state) {
        giveUp(`update.json can't be used: ${state.why}. To name the version to run: fleet-node install --set-current`)
        return undefined
      }
      // A trial goes on only inside of one run of this file, so one that is there now was cut off.
      if (state.trial !== null) return goBack(state, state.trial, "the launcher was started again during the trial")
      return state.pending === null ? goOn(state, before) : tryOut(state, state.pending, before)
    })
  stop.addEventListener("abort", idle, { once: true })
  begin(0)
  return promise
}

/** Runs it now. What it throws comes back as why. */
const attemptTo = <T>(go: () => T): Promise<T | Fault> =>
  new Promise<T>((done) => done(go())).catch((e: NodeJS.ErrnoException) => ({
    // The message could repeat what is in the file.
    why: e instanceof SyntaxError ? "it is not JSON" : (e.code ?? "no reason was given"),
  }))
/** Nobody but this user can have changed it, and it is no link. Else why not. */
const faultOf = (s: Stats, path: string, isFolder: boolean): ReadonlyArray<string> => {
  if (isFolder ? !s.isDirectory() : !s.isFile()) return [`${path} is no ${isFolder ? "folder" : "file"} of its own`]
  if (s.uid !== process.getuid?.()) return [`another user owns ${path}`]
  return (s.mode & 0o022) === 0 ? [] : [`others can write to ${path}`]
}
export type Folders = { readonly code: string; readonly state: string }
/** What is wrong with the files of a version. Its own check of these comes too late when it was swapped itself. */
export const checkIn =
  ({ code }: Folders) =>
  (version: string): Promise<ReadonlyArray<string>> => {
    const own = join(code, "versions", version)
    const folders = [code, join(code, "versions"), own, join(own, PROGRAM[0])] as const
    const file = join(own, ...PROGRAM)
    return attemptTo(() =>
      folders.flatMap((path) => faultOf(lstatSync(path), path, true)).concat(faultOf(lstatSync(file), file, false)),
    ).then((found) => ("why" in found ? [`its files can't be read (${found.why})`] : found))
  }
const fileIn = ({ state }: Folders): string => join(state, "update.json")
export const readIn = (folders: Folders) => (): Promise<State | Fault> =>
  attemptTo(() => {
    const dir = faultOf(lstatSync(folders.state), folders.state, true)
    if (dir.length > 0) return { why: dir.join(", ") }
    // A link is not followed. Without O_NONBLOCK, a pipe of that name would hold this up for ever.
    const fd = openSync(fileIn(folders), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const file = faultOf(fstatSync(fd), "it", false)
      return file.length === 0 ? stateIn(JSON.parse(readFileSync(fd, "utf8"))) : { why: file.join(", ") }
    } finally {
      closeSync(fd)
    }
  })
/** Swapped in whole, and on the disk before that, so a crash never leaves half of it. */
export const writeIn =
  (folders: Folders) =>
  (state: State): Promise<ReadonlyArray<string>> =>
    attemptTo(() => {
      const draft = `${fileIn(folders)}.${process.pid}.tmp`
      rmSync(draft, { force: true })
      try {
        writeFileSync(draft, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx", flush: true })
        renameSync(draft, fileIn(folders))
      } finally {
        rmSync(draft, { force: true })
      }
      const dir = openSync(folders.state, "r")
      try {
        fsyncSync(dir)
      } finally {
        closeSync(dir)
      }
      return []
    }).then((done) => ("why" in done ? [done.why] : done))
/**
 * The Node to start the program with: the path that this was started by, when that is a full one. `execPath` is the real file behind
 * it, and an update of Node can take that away.
 */
export const nodePath = (argv0: string, execPath: string): string => (isAbsolute(argv0) ? argv0 : execPath)

/** Runs until SIGTERM or SIGINT. Only tests give other limits. */
export const main = (limits: Limits = LIMITS): Promise<number> => {
  const home = homedir()
  const folders = {
    code: join(home, ".local", "lib", "fleet-node"),
    state: join(home, ".local", "state", "fleet-node"),
  }
  const node = nodePath(process.argv0, process.execPath)
  const stop = new AbortController()
  // The first one counts. The same one again must not end this before the program has ended.
  ;(["SIGTERM", "SIGINT"] as const).forEach((signal) => process.on(signal, () => stop.abort(signal)))
  return launch({
    ...{ read: readIn(folders), write: writeIn(folders), check: checkIn(folders) },
    // The channel is how the program knows that this is still here. When it closes, the program stops itself.
    start: (version) =>
      spawn(node, [join(folders.code, "versions", version, ...PROGRAM), "run"], {
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        env: { ...process.env, [LAUNCHER_ENV]: String(LAUNCHER_VERSION) },
      }),
    ...{ stop: stop.signal, limits },
    say: (text) => console.error(`fleet-node launcher: ${text}`),
    ...{ now: () => performance.now(), date: () => Date.now() },
    later: (ms, go) => void setTimeout(go, ms),
  })
}
