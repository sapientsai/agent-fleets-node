/**
 * The launcher: it keeps one version of `fleet-node` running, the one that `update.json` names. The system starts this, and this
 * starts the program. No order ever replaces it, only a person with `fleet-node install`. So it stays small, and asks for nothing
 * but Node.
 */
import { type ChildProcess, spawn } from "node:child_process"
import { readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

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

export type Current = { readonly version: string } | { readonly why: string }
export type Launching = {
  readonly current: () => Promise<Current>
  readonly start: (version: string) => ChildProcess
  /** Its reason is the signal that is passed on. */
  readonly stop: AbortSignal
  readonly say: (text: string) => void
  /** In milliseconds, from any point. */
  readonly now: () => number
  readonly later: (ms: number, go: () => void) => void
}
/** Until it is stopped, or can't tell what to run. Gives the exit code. */
export const launch = ({ current, start, stop, say, now, later }: Launching): Promise<number> => {
  const { promise, resolve } = Promise.withResolvers<number>()
  /** For a stop while no program runs. While one does, its end gives the answer. */
  const idle = (): void => resolve(0)
  const run = (version: string, before: number): void => {
    const began = now()
    const child = start(version)
    const pass = (): void => void child.kill(stop.reason as NodeJS.Signals)
    const over = (how: string): void => {
      stop.removeEventListener("abort", pass)
      if (stop.aborted) {
        resolve(0)
        return
      }
      stop.addEventListener("abort", idle, { once: true })
      const ms = waitAfter(before, now() - began)
      say(`fleet-node ${version} ended (${how}). It starts again in ${ms / 1000} s`)
      later(ms, () => begin(ms))
    }
    stop.addEventListener("abort", pass, { once: true })
    child.once("exit", (code, signal) => over(signal ?? `exit ${code}`))
    // It comes for a signal that could not be sent too, and then there is a program that will still end.
    child.on("error", (e: NodeJS.ErrnoException) => {
      if (child.pid === undefined) over(e.code ?? "it could not be started")
    })
  }
  const begin = (before: number): void =>
    void current().then((which) => {
      stop.removeEventListener("abort", idle)
      if (stop.aborted) {
        resolve(0)
        return
      }
      if ("version" in which) {
        run(which.version, before)
        return
      }
      say(`update.json can't be used: ${which.why}. To name the version to run: fleet-node install --set-current`)
      resolve(1)
    })
  begin(0)
  return promise
}

/** Which version `update.json` names. Only a file that nobody else can change is taken. */
export const currentIn = (path: string): Promise<Current> =>
  stat(path)
    .then(async (s): Promise<Current> => {
      if (!s.isFile()) return { why: "it is not a file" }
      if (s.uid !== process.getuid?.() || (s.mode & 0o022) !== 0) return { why: "others can change it" }
      const file = (JSON.parse(await readFile(path, "utf8")) ?? {}) as Readonly<Record<string, unknown>>
      return file.updateVersion === 1 && isVersion(file.current)
        ? { version: file.current }
        : { why: "it is not a version 1 update.json" }
    })
    // The message could repeat what is in the file.
    .catch((e: NodeJS.ErrnoException) => ({
      why: e instanceof SyntaxError ? "it is not JSON" : (e.code ?? "it can't be read"),
    }))
/**
 * The Node to start the program with: the path that this was started by, when that is a full one. `execPath` is the real file behind
 * it, and an update of Node can take that away.
 */
export const nodePath = (argv0: string, execPath: string): string => (isAbsolute(argv0) ? argv0 : execPath)

/** Runs until SIGTERM or SIGINT. */
export const main = (): Promise<number> => {
  const home = homedir()
  const versions = join(home, ".local", "lib", "fleet-node", "versions")
  const node = nodePath(process.argv0, process.execPath)
  const stop = new AbortController()
  // The first one counts. The same one again must not end this before the program has ended.
  ;(["SIGTERM", "SIGINT"] as const).forEach((signal) => process.on(signal, () => stop.abort(signal)))
  return launch({
    current: () => currentIn(join(home, ".local", "state", "fleet-node", "update.json")),
    // The channel is how the program knows that this is still here. When it closes, the program stops itself.
    start: (version) =>
      spawn(node, [join(versions, version, ...PROGRAM), "run"], {
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        env: { ...process.env, [LAUNCHER_ENV]: String(LAUNCHER_VERSION) },
      }),
    stop: stop.signal,
    say: (text) => console.error(`fleet-node launcher: ${text}`),
    now: () => performance.now(),
    later: (ms, go) => void setTimeout(go, ms),
  })
}
