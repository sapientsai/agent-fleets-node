/** Has the helper do one of its three things as root. The node may not signal what belongs to root, so it can only wait or let go. */
import { spawn } from "node:child_process"
import { lstatSync, readFileSync, type Stats, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

import { codeOf } from "fleet-collector"
import { None, Option, Ref, Try } from "functype"

import { tailOf } from "./contract"
import { OTHERS_WRITE } from "./files"
import { HELPER, helperVersionIn, SYSTEMD, UPDATE_UNIT, type Verb } from "./helper"
import { type Ended, keepEnd, PLAIN_PATH } from "./job"

/** Given only in code. Nothing in the environment or in a file can name another. */
export type RootTools = {
  readonly sudo: string
  readonly helper: string
  /** Who must own the helper. */
  readonly owner: number
  readonly systemctl: string
  /** It is there while systemd runs the machine. */
  readonly systemd: string
  /** It is there on a system that can be updated. */
  readonly apt: string
}
export const ROOT_TOOLS: RootTools = {
  ...{ sudo: "/usr/bin/sudo", helper: HELPER, owner: 0 },
  ...{ systemctl: "/usr/bin/systemctl", systemd: SYSTEMD, apt: "/usr/bin/apt-get" },
}
const ASK_MS = 10_000
const DRAIN_MS = 500

const envOf = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? PLAIN_PATH, HOME: homedir() })
type Said = { readonly isYes: boolean; readonly text: string }
/** One short question. None when it could not be asked, or was not answered in time. */
const ask = (program: string, args: ReadonlyArray<string>): Promise<Option<Said>> => {
  const { promise, resolve } = Promise.withResolvers<Option<Said>>()
  const child = Try(() => spawn(program, [...args], { stdio: ["ignore", "pipe", "ignore"], env: envOf() }))
  child.fold(
    () => resolve(None()),
    (c) => {
      const printed = keepEnd(c.stdout)
      const timer = setTimeout(() => {
        c.unref()
        c.stdout.destroy()
        resolve(None())
      }, ASK_MS)
      const over = (said: Option<Said>): void => {
        clearTimeout(timer)
        resolve(said)
      }
      c.once("error", () => over(None()))
      c.once("close", (code) => over(Option({ isYes: code === 0, text: printed().toString("utf8").trim() })))
    },
  )
  return promise
}

/** Whoever can change it, or its folder, could have anything run as root. */
const helperFault = ({ helper, owner }: RootTools): Option<string> => {
  const faultOf = (what: string, s: Stats, isRight: boolean): Option<string> => {
    if (!isRight) return Option(`${what} is not a plain one`)
    if (s.uid !== owner) return Option(`${what} is not root's`)
    return Option((s.mode & OTHERS_WRITE) === 0 ? undefined : `others can write to ${what}`)
  }
  return Try(() => [lstatSync(helper), lstatSync(dirname(helper))] as const).fold(
    (e) => Option(codeOf(e) === "ENOENT" ? "it is not there" : codeOf(e)),
    ([file, dir]) =>
      faultOf("the file", file, file.isFile()).orElse(() => faultOf("its folder", dir, dir.isDirectory())),
  )
}
const MOST_HELPER_BYTES = 64 * 1024
/** Which helper is there. Reading it needs no `sudo`. None when it can't be trusted, since then it could say anything. */
export const helperVersion = (tools: RootTools): Option<number> =>
  helperFault(tools).fold(
    () =>
      Try(() => (statSync(tools.helper).size > MOST_HELPER_BYTES ? "" : readFileSync(tools.helper, "utf8")))
        .toOption()
        .flatMap(helperVersionIn),
    () => None<number>(),
  )
/** Why this machine won't do it, if it won't. Nothing has run then. */
export const rootFault = async (verb: Verb, tools: RootTools): Promise<Option<string>> => {
  const isThere = Try(() => statSync(tools.apt)).isSuccess()
  if (verb === "os-update" && !isThere) return Option("os-update is unsupported on this system")
  const fault = helperFault(tools)
  if (fault.isSome()) return fault.map((why) => `the helper can't be trusted: ${why}`)
  const said = await ask(tools.sudo, ["-n", "-l", tools.helper, verb])
  return said.exists((s) => s.isYes) ? None() : Option("sudo does not allow it")
}

export type RootRun = {
  readonly pid: Option<number>
  /** What to tell the hub. It comes at the time limit, or when the node lets go, even if the program goes on. */
  readonly ended: Promise<Ended>
  /** When the program is gone. */
  readonly gone: Promise<void>
  /** Stops waiting. The program goes on. With no reason, nothing is told, and `ended` never comes. */
  readonly letGo: (why: Option<string>) => void
}
export const runRoot = (
  {
    verb,
    input,
    limitMs,
    late,
  }: { readonly verb: Verb; readonly input: string; readonly limitMs: number; readonly late: string },
  tools: RootTools,
  now: () => number,
): RootRun => {
  const startedAt = now()
  const { promise: ended, resolve: settle } = Promise.withResolvers<Ended>()
  const { promise: gone, resolve: leave } = Promise.withResolvers<void>()
  const child = Try(() =>
    spawn(tools.sudo, ["-n", tools.helper, verb], {
      ...{ cwd: "/", shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] as const, env: envOf() },
    }),
  )
  const notStarted = (e: Error): void => {
    settle({
      ...{ state: "failed", why: `it could not be started (${codeOf(e)})`, exitCode: null },
      ...{ startedAt: null, endedAt: now(), tail: null },
    })
    leave()
  }
  if (!child.isSuccess()) {
    notStarted(child.error)
    return { pid: None(), ended, gone, letGo: () => undefined }
  }
  const { value: program } = child
  const printed = keepEnd(program.stdout, program.stderr)
  const isOver = Ref(false)
  const end = (how: Pick<Ended, "state" | "why" | "exitCode">): void => {
    if (isOver.getAndSet(true)) return
    settle({ ...how, startedAt, endedAt: now(), tail: tailOf(printed()) })
  }
  const failed = (why: string): void => end({ state: "failed", why, exitCode: null })
  const timer = setTimeout(() => failed(late), limitMs)
  // It can end without reading. The exit code tells of that.
  program.stdin.on("error", () => undefined)
  program.stdin.end(input)
  program.once("error", (e) => {
    clearTimeout(timer)
    if (program.pid === undefined) notStarted(e)
  })
  const closed = new Promise<void>((done) => program.once("close", () => done()))
  program.once("exit", (code, signal) => {
    clearTimeout(timer)
    void Promise.race([closed, wait(DRAIN_MS)]).then(() => {
      program.stdout.destroy()
      program.stderr.destroy()
      if (code === 0) end({ state: "done", why: null, exitCode: 0 })
      else if (code === null) failed(`it was ended by ${signal}`)
      else end({ state: "failed", why: `it ended with exit code ${code}`, exitCode: code })
      leave()
    })
  })
  const letGo = (why: Option<string>): void => {
    clearTimeout(timer)
    why.forEach((w) => failed(w))
    isOver.set(true)
    // Or this process could not end before the program does.
    program.stdout.destroy()
    program.stderr.destroy()
    program.unref()
  }
  return { pid: Option(program.pid), ended, gone, letGo }
}

/** The answers of systemd that mean that a unit runs no more. */
const OVER = ["inactive", "failed", "unknown"]
/**
 * Whether an update that another run of the node started still goes on. The one that waited for it may be gone while systemd still
 * runs it. A process id can be used again, so it must also be the helper's.
 */
export const isUpdating = async (pid: Option<number>, tools: RootTools): Promise<boolean> => {
  const isWaiting = pid.exists((id) =>
    Try(() => readFileSync(`/proc/${id}/cmdline`, "utf8")).fold(
      () => false,
      (line) => line.split("\0").includes(tools.helper),
    ),
  )
  if (isWaiting) return true
  const isSystemd = Try(() => statSync(tools.systemd)).isSuccess() && Try(() => statSync(tools.systemctl)).isSuccess()
  if (!isSystemd) return false
  // With no answer it may well be running, and it is asked again at the next sync.
  const said = await ask(tools.systemctl, ["is-active", `${UPDATE_UNIT}.service`])
  return !said.exists((s) => OVER.includes(s.text))
}
