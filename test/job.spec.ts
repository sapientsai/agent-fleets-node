/** Real programs, run as a policy would have them. */
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

import { describe, expect, it, onTestFinished, vi } from "vitest"

import { GRACE_MS, runJob } from "../src/job"
import { NODE, PATIENT, tempHome } from "./fixture"

const job = (code: string, timeoutSec = 20) => ({ program: NODE, args: ["-e", code], cwd: "/", timeoutSec })
/** A zombie is still listed, and does nothing. */
const isAlive = (pid: number): boolean =>
  /^[^Z\s]/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout)
const until = async (yes: () => boolean): Promise<void> => vi.waitFor(() => expect(yes()).toBe(true), PATIENT)

describe("a job", () => {
  it("is done when it ends with 0, and gives the end of both its outputs", async () => {
    const r = await runJob(job('console.log("one"); console.error("two")')).ended
    expect(r).toMatchObject({ state: "done", why: null, exitCode: 0 })
    expect(r.tail).toContain("one\n")
    expect(r.tail).toContain("two\n")
    expect(r.startedAt).toBeLessThanOrEqual(r.endedAt)
  })
  it("tells the code or the signal that it ended with", async () => {
    expect(await runJob(job("process.exit(3)")).ended).toMatchObject({
      ...{ state: "failed", why: "it ended with exit code 3", exitCode: 3 },
    })
    expect(await runJob(job('process.kill(process.pid, "SIGKILL")')).ended).toMatchObject({
      ...{ state: "failed", why: "it was ended by SIGKILL", exitCode: null },
    })
  })
  it("says so when it can't be started", async () => {
    const gone = { state: "failed", why: "it could not be started (ENOENT)", startedAt: null, tail: null }
    expect(await runJob({ ...job(""), program: "/not/there" }).ended).toMatchObject(gone)
    expect(await runJob({ ...job(""), cwd: "/not/there" }).ended).toMatchObject(gone)
  })
  it("gets PATH and HOME, no input, and no shell", async () => {
    vi.stubEnv("MADE_UP_SECRET", "x")
    try {
      const said = await runJob({
        ...job(""),
        args: [
          "-e",
          'process.stdin.on("end", () => console.log(JSON.stringify([Object.keys(process.env).sort(), process.argv[1]]))).resume()',
          "$HOME; `id` *",
        ],
      }).ended
      const [env, arg] = JSON.parse(said.tail!) as [ReadonlyArray<string>, string]
      // macOS adds one of its own.
      expect(env.filter((k) => !k.startsWith("__CF"))).toEqual(["HOME", "PATH"])
      expect(arg).toBe("$HOME; `id` *")
    } finally {
      vi.unstubAllEnvs()
    }
  })
  it("keeps the last 2,000 bytes of 50 million, and does not fail", async () => {
    const r = await runJob(
      job(
        'const b = "é".repeat(500000) + "\\n"; let n = 50; const w = () => { while (n-- > 0) if (!process.stdout.write(b)) return process.stdout.once("drain", w); process.stdout.write("the end") }; w()',
      ),
    ).ended
    expect(r).toMatchObject({ state: "done", exitCode: 0 })
    expect(Buffer.byteLength(r.tail!)).toBeLessThanOrEqual(2000)
    expect(r.tail).toMatch(/^é.*the end$/s)
    expect(r.tail).not.toContain("\ufffd")
  })
  it("does not wait for what it left behind with its output open", async () => {
    // That is there for longer than this test may take.
    const r = await runJob(
      job(
        'const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 180000)"], { stdio: "inherit" }); c.unref(); console.log(c.pid)',
      ),
    ).ended
    process.kill(Number(r.tail), "SIGKILL")
    expect(r.state).toBe("done")
  })
  /** Starts another program that won't listen, and that writes down its number once it doesn't. */
  const parent = (file: string): string => {
    const deaf = `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); setTimeout(() => {}, 180000)`
    return `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(deaf)}], { stdio: "ignore" }); setTimeout(() => {}, 180000)`
  }
  const isThere = (file: string) => existsSync(file) && readFileSync(file, "utf8") !== ""
  it("ends all that it started when its time is up, also what won't listen", async () => {
    const file = join(tempHome(), "pid")
    // Its time is up when this test says so, and that is once all of it has started.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    onTestFinished(() => void vi.useRealTimers())
    const run = runJob(job(parent(file), 1))
    while (!isThere(file)) await wait(20)
    vi.advanceTimersByTime(999)
    // Not yet: the limit still waits.
    expect(vi.getTimerCount()).toBe(1)
    const began = performance.now()
    vi.advanceTimersByTime(1)
    const r = await run.ended
    vi.useRealTimers()
    expect(r).toMatchObject({ state: "failed", why: "it ran past its 1 seconds, and was ended", exitCode: null })
    expect(performance.now() - began).toBeGreaterThan(GRACE_MS - 200)
    const pid = Number(readFileSync(file, "utf8"))
    await until(() => !isAlive(pid))
  })
  it("ends all that it started when it is stopped", async () => {
    const file = join(tempHome(), "pid")
    const run = runJob(job(parent(file)))
    await until(() => isThere(file))
    const pid = Number(readFileSync(file, "utf8"))
    expect(isAlive(pid)).toBe(true)
    run.stop("enough")
    expect(await run.ended).toMatchObject({ state: "failed", why: "enough" })
    await until(() => !isAlive(pid))
  })
  it("can be stopped", async () => {
    const file = join(tempHome(), "up")
    const run = runJob(job(`require("fs").writeFileSync(${JSON.stringify(file)}, ""); setTimeout(() => {}, 180000)`))
    await until(() => existsSync(file))
    run.stop("enough")
    run.stop("again")
    expect(await run.ended).toMatchObject({ state: "failed", why: "enough", exitCode: null })
    await wait(10)
  })
})
