/** Runs one job from the policy, as it is written there. Nothing of an order gets here but which job it was. */
import { spawn } from "node:child_process"
import { homedir } from "node:os"
import type { Readable } from "node:stream"
import { setTimeout as wait } from "node:timers/promises"

import { codeOf } from "fleet-collector"
import { None, Option, Ref, Try } from "functype"

import { MOST_TAIL_BYTES, type OrderResult, tailOf } from "./contract"
import type { Job } from "./policy"

export const GRACE_MS = 5000
/** How long to wait for the rest of the output once the program is gone. What it left running may hold it open for ever. */
const DRAIN_MS = 500
const POLL_MS = 50
export const PLAIN_PATH = "/usr/bin:/bin"
/** All that a program started by the node gets of the node's own environment. */
export const plainEnv = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? PLAIN_PATH, HOME: homedir() })

export type Ended = Omit<OrderResult, "id">
export type Running = {
  /** It never fails. */
  readonly ended: Promise<Ended>
  /** Ends the whole group. Done when `ended` is. */
  readonly stop: (why: string) => void
}

/** The program is the leader of its own group, so this reaches what it started too. False when nobody is left. */
const signalGroup = (pid: number, signal: NodeJS.Signals | 0): boolean =>
  Try(() => process.kill(-pid, signal)).fold(
    (e) => codeOf(e) === "EPERM",
    () => true,
  )
const goneBy = async (pid: number, until: number): Promise<void> => {
  if (!signalGroup(pid, 0) || performance.now() >= until) return
  await wait(POLL_MS)
  return goneBy(pid, until)
}
const endGroup = async (pid: number): Promise<void> => {
  signalGroup(pid, "SIGTERM")
  await goneBy(pid, performance.now() + GRACE_MS)
  signalGroup(pid, "SIGKILL")
}

/** Only the end of what is printed, with room for a character that is cut. */
export const keepEnd = (...from: ReadonlyArray<Readable>): (() => Buffer) => {
  const printed = Ref<Buffer>(Buffer.alloc(0))
  const keep = (more: Buffer): void =>
    void printed.set(Buffer.concat([printed.get(), more.subarray(-2 * MOST_TAIL_BYTES)]).subarray(-2 * MOST_TAIL_BYTES))
  from.forEach((stream) => stream.on("data", keep))
  return () => printed.get()
}

export const runJob = (job: Job, now: () => number = Date.now): Running => {
  const startedAt = now()
  const printed = Ref<() => Buffer>(() => Buffer.alloc(0))
  const stopped = Ref(None<string>())
  const { promise: ended, resolve: settle } = Promise.withResolvers<Ended>()
  const end = (how: Pick<Ended, "state" | "why" | "exitCode">): void =>
    settle({ ...how, startedAt, endedAt: now(), tail: tailOf(printed.get()()) })
  const child = Try(() =>
    spawn(job.program, [...job.args], {
      ...{ cwd: job.cwd, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] as const },
      env: plainEnv(),
    }),
  )
  const notStarted = (e: Error): void =>
    settle({
      ...{ state: "failed", why: `it could not be started (${codeOf(e)})`, exitCode: null },
      ...{ startedAt: null, endedAt: now(), tail: null },
    })
  if (!child.isSuccess()) {
    notStarted(child.error)
    return { ended, stop: () => undefined }
  }
  const { value: program } = child
  const pid = Option(program.pid)
  printed.set(keepEnd(program.stdout, program.stderr))
  const closed = new Promise<void>((done) => program.once("close", () => done()))
  const group = Ref<Promise<void>>(Promise.resolve())
  const stop = (why: string): void => {
    if (stopped.get().isSome()) return
    stopped.set(Option(why))
    pid.forEach((id) => group.set(endGroup(id)))
  }
  const timer = setTimeout(
    () => stop(`it ran past its ${job.timeoutSec} seconds, and was ended`),
    job.timeoutSec * 1000,
  )
  program.once("error", (e) => {
    clearTimeout(timer)
    if (pid.isNone()) notStarted(e)
  })
  program.once("exit", (code, signal) => {
    clearTimeout(timer)
    void Promise.race([closed, wait(DRAIN_MS)])
      .then(() => group.get())
      .then(() => {
        program.stdout.destroy()
        program.stderr.destroy()
        stopped.get().fold(
          () => {
            if (code === 0) end({ state: "done", why: null, exitCode: 0 })
            else if (code === null) end({ state: "failed", why: `it was ended by ${signal}`, exitCode: null })
            else end({ state: "failed", why: `it ended with exit code ${code}`, exitCode: code })
          },
          (why) => end({ state: "failed", why, exitCode: null }),
        )
      })
  })
  return { ended, stop }
}
