/** The rules by which a machine mends itself, with made-up clocks, jobs and a log in memory. */
import { Left, Option, Right } from "functype"
import { describe, expect, it } from "vitest"

import type { AuditLine } from "../src/audit"
import { healIn } from "../src/contract"
import { type HealingOptions, openHealing, type Rule, rulesIn } from "../src/heal"
import type { Ended } from "../src/job"
import type { Job } from "../src/policy"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const T = 1_000 * 24 * HOUR
const rule = (more: Partial<Rule> = {}): Rule => ({
  ...{ name: "web", check: "web-up", fix: "web-restart" },
  ...{ everyMinutes: 1, failures: 3, cooldownMinutes: 10, mostPerDay: 3 },
  ...more,
})
const job = (program: string, timeoutSec = 60): Job => ({ program, args: [], cwd: "/", timeoutSec })
const JOBS = { "web-up": job("/check"), "web-restart": job("/fix", 3600), "disk-ok": job("/disk") }
const how = (exitCode: number | null, more: Partial<Ended> = {}): Ended => ({
  ...{ state: exitCode === 0 ? "done" : "failed", why: exitCode === 0 ? null : `it ended with exit code ${exitCode}` },
  ...{ exitCode, startedAt: 1, endedAt: 2, tail: "secret" },
  ...more,
})
/** Each job ends at once, as `is` says, unless `isSlow`. */
const world = (
  rules: ReadonlyArray<Rule> = [rule()],
  log: Array<AuditLine> = [],
  more: Partial<HealingOptions> = {},
) => {
  const w = {
    ...{ at: T, clock: 0, jobs: JOBS as Readonly<Record<string, Job>>, isSlow: false, mayStart: true, canWrite: true },
    is: { "/check": how(0), "/disk": how(0), "/fix": how(0) } as Record<string, Ended>,
    ran: [] as Array<string>,
    log,
    over: () => undefined as void,
  }
  let isRunning = false
  const o: HealingOptions = {
    ...{ rules, now: () => w.at, clock: () => w.clock },
    policy: () => Right({ allowed: [], jobs: Object.entries(w.jobs), unknown: [] }),
    audit: () => Right([...w.log]),
    write: (line) => {
      if (w.canWrite) w.log.push(line)
      return w.canWrite
    },
    mayStart: () => w.mayStart && !isRunning,
    run: ({ program }, then) => {
      w.ran.push(program)
      isRunning = true
      const over = () => {
        isRunning = false
        then(w.is[program]!)
      }
      if (w.isSlow) w.over = over
      else over()
    },
    ...more,
  }
  const open = () => openHealing(o)
  const h = { now: open() }
  /** Minutes go by, with a look every 10 seconds, as the syncs do. */
  const pass = (minutes: number) => {
    for (let i = 0; i < minutes * 6; i += 1) {
      w.at += 10_000
      w.clock += 10_000
      h.now.next()
    }
  }
  const again = () => (h.now = open())
  const state = (i = 0) => h.now.states()[i]!
  const fixes = () => w.ran.filter((p) => p === "/fix").length
  const said = (event: string) => w.log.filter((l) => l.event === event).length
  return { w, pass, again, state, fixes, said, next: () => h.now.next() }
}
const bad = how(1)

describe("the rules in local.json", () => {
  it("are taken as they are written, and none is fine too", () => {
    expect(rulesIn([rule(), rule({ name: "disk" })]).orThrow()).toEqual([rule(), rule({ name: "disk" })])
    expect(rulesIn([]).orThrow()).toEqual([])
  })
  it.each<readonly [string, ReadonlyArray<unknown>, string]>([
    ["no object", ["x"], "rule 1 of heal must be an object"],
    ["null", [null], "rule 1 of heal must be an object"],
    [
      "a key too many",
      [rule(), { ...rule(), command: "x" }],
      "rule 2 of heal must have name, check, fix, everyMinutes,",
    ],
    ["a key missing", [{ ...rule(), fix: undefined, x: 1 }], "and nothing else"],
    ["a name with a slash", [rule({ name: "a/b" })], "the name of rule 1 of heal must be small letters"],
    ["a check that is a command", [rule({ check: "rm -rf" })], "the check of rule 1 of heal must be small letters"],
    ["a check every 0 minutes", [rule({ everyMinutes: 0 })], "everyMinutes of rule 1 of heal must be 1 to 1440"],
    ["one in over a day", [rule({ everyMinutes: 1441 })], "must be 1 to 1440"],
    ["half a failure", [rule({ failures: 0.5 })], "failures of rule 1 of heal must be 1 to 10"],
    ["11 failures", [rule({ failures: 11 })], "must be 1 to 10"],
    ["a short cooldown", [rule({ cooldownMinutes: 4 })], "cooldownMinutes of rule 1 of heal must be 5 to"],
    ["11 fixes a day", [rule({ mostPerDay: 11 })], "mostPerDay of rule 1 of heal must be 1 to 10"],
    ["a number that is a text", [{ ...rule(), mostPerDay: "3" }], "must be 1 to 10"],
    ["one name twice", [rule(), rule()], "two rules of heal have one name"],
    ["9 rules", Array.from({ length: 9 }, (_, i) => rule({ name: `r${i}` })), "heal can have at most 8 rules"],
  ])("are refused with %s", (_, heal, why) => {
    expect(rulesIn(heal).fold(String, () => "")).toContain(why)
  })
})
describe("a rule", () => {
  it("checks a minute after the start, then every so many minutes, and writes nothing while all is well", () => {
    const { w, pass, state } = world([rule({ everyMinutes: 5 })])
    expect(state()).toMatchObject({ state: "ok", checkedAt: null })
    pass(0.5)
    expect(w.ran).toEqual([])
    pass(0.5)
    expect(w.ran).toEqual(["/check"])
    pass(4.5)
    expect(w.ran).toHaveLength(1)
    pass(0.5)
    expect([w.ran.length, w.log]).toEqual([2, []])
    expect(state()).toEqual({
      ...{ name: "web", state: "ok", failures: 0, ranToday: 0, lastRanAt: null, why: null, checkedAt: w.at },
    })
  })
  it("runs its fix once after so many failures in a row, writes it down before, and counts again", () => {
    const { w, pass, state, fixes } = world()
    w.is["/check"] = bad
    pass(2)
    expect([fixes(), state().state, state().failures]).toEqual([0, "failing", 2])
    pass(1)
    expect(w.ran).toEqual(["/check", "/check", "/check", "/fix"])
    expect(w.log).toEqual([
      { event: "heal-failing", rule: "web", at: T + MINUTE },
      { event: "heal-fix", rule: "web", job: "web-restart", at: T + 3 * MINUTE },
      { event: "heal-fixed", rule: "web", exitCode: 0, why: null, at: T + 3 * MINUTE },
    ])
    expect(state()).toMatchObject({ state: "failing", failures: 0, ranToday: 1, lastRanAt: T + 3 * MINUTE })
    w.is["/check"] = how(0)
    pass(1)
    expect([state().state, w.log.length]).toEqual(["ok", 3])
  })
  it("counts only failures in a row", () => {
    const { w, pass, fixes, said } = world()
    for (const is of [bad, bad, how(0), bad, bad, how(0)]) {
      w.is["/check"] = is
      pass(1)
    }
    expect([fixes(), said("heal-failing")]).toEqual([0, 2])
  })
  it("takes a check that ran past its time, or was ended, as failed", () => {
    const { w, pass, fixes } = world([rule({ failures: 1 })])
    w.is["/check"] = how(null, { why: "it ran past its 60 seconds, and was ended" })
    pass(1)
    expect(fixes()).toBe(1)
  })
  it("waits for the cooldown since its last fix", () => {
    const { w, pass, fixes, said } = world([rule({ failures: 1 })])
    w.is["/check"] = bad
    pass(10)
    expect(fixes()).toBe(1)
    pass(1)
    expect([fixes(), said("heal-failing")]).toEqual([2, 1])
  })
  it("gives up after so many fixes in 24 hours, says so once a day, and goes on once they are over", () => {
    const { w, pass, state, fixes, said } = world([rule({ failures: 1, mostPerDay: 2, everyMinutes: 10 })])
    w.is["/check"] = bad
    pass(60)
    expect([fixes(), said("heal-gave-up"), state().state, state().ranToday]).toEqual([2, 1, "gave-up", 2])
    pass(22 * 60)
    expect([fixes(), said("heal-gave-up")]).toEqual([2, 1])
    pass(3 * 60)
    expect([fixes(), said("heal-gave-up")]).toEqual([4, 2])
    w.is["/check"] = how(0)
    pass(10)
    expect(state().state).toBe("ok")
  })
  it("goes by the log for both limits, so a node that starts again gets no more fixes", () => {
    const { w, pass, again, state, fixes, said } = world([rule({ failures: 1, mostPerDay: 2 })])
    w.is["/check"] = bad
    pass(1)
    again()
    expect(state()).toMatchObject({ ranToday: 1, lastRanAt: T + MINUTE })
    pass(5)
    expect(fixes()).toBe(1)
    pass(10)
    expect(fixes()).toBe(2)
    for (let i = 0; i < 5; i += 1) {
      again()
      pass(15)
    }
    expect([fixes(), said("heal-gave-up")]).toEqual([2, 1])
  })
  it("counts a fix from ahead of the clock, which was set back", () => {
    const log: Array<AuditLine> = [{ event: "heal-fix", rule: "web", job: "web-restart", at: T + 400 * 24 * HOUR }]
    const { w, pass, fixes, state } = world([rule({ failures: 1, mostPerDay: 1 })], log)
    w.is["/check"] = bad
    pass(60)
    expect([fixes(), state().state, state().ranToday]).toEqual([0, "gave-up", 1])
  })
  it("counts only its own fixes", () => {
    const log: Array<AuditLine> = [{ event: "heal-fix", rule: "disk", job: "web-restart", at: T }]
    const { w, pass, fixes } = world([rule({ failures: 1, mostPerDay: 1 })], log)
    w.is["/check"] = bad
    pass(1)
    expect(fixes()).toBe(1)
  })
  it("runs no fix that is not written down, nor with a log that can't be read", () => {
    const one = world([rule({ failures: 2 })])
    one.w.is["/check"] = bad
    one.pass(1)
    one.w.canWrite = false
    one.pass(5)
    const two = world([rule({ failures: 1 })], [], { audit: () => Left(new Error("no")) })
    two.w.is["/check"] = bad
    two.pass(5)
    expect([one.fixes(), two.fixes()]).toEqual([0, 0])
  })
  it.each([
    ["the check is not there", { "web-restart": JOBS["web-restart"] }, "policy.json has no job web-up"],
    ["the fix is not there", { "web-up": JOBS["web-up"] }, "policy.json has no job web-restart"],
    [
      "the check may take over a minute",
      { ...JOBS, "web-up": job("/check", 61) },
      "the timeoutSec of the check web-up must be at most 60",
    ],
  ])("is off while %s, runs nothing, and is on soon after that is put right", (_, jobs, why) => {
    const { w, pass, state } = world([rule({ everyMinutes: 60 })])
    w.jobs = jobs
    pass(1)
    expect([state().state, state().why, w.ran]).toEqual(["off", why, []])
    w.jobs = JOBS
    pass(1)
    expect([state().state, state().why, w.ran]).toEqual(["ok", null, ["/check"]])
  })
  it("is off while policy.json is no good", () => {
    const { w, pass, state } = world([rule()], [], { policy: () => Left(new Error("policy.json is no good")) })
    pass(1)
    expect([state().state, state().why, w.ran]).toEqual(["off", "policy.json is no good", []])
  })
  it("is off, and fixes nothing, when its check can't even be started", () => {
    const { w, pass, state, fixes } = world([rule({ failures: 1 })])
    w.is["/check"] = how(null, { startedAt: null, why: "it could not be started (ENOENT)" })
    pass(5)
    expect([fixes(), state().state, state().why]).toEqual([
      ...[0, "off", "the check web-up: it could not be started (ENOENT)"],
    ])
  })
  it("starts nothing while the node may not, and draws nothing from a check that a stop ended", () => {
    const { w, pass, fixes, state, next } = world([rule({ failures: 1 })])
    w.is["/check"] = bad
    w.mayStart = false
    pass(5)
    expect(w.ran).toEqual([])
    w.mayStart = true
    w.isSlow = true
    next()
    w.mayStart = false
    w.over()
    expect([fixes(), state().failures, w.log]).toEqual([0, 0, []])
  })
})
describe("several rules", () => {
  it("are checked one at a time, and each gets its turn", () => {
    const { w, pass, next } = world([rule(), rule({ name: "disk", check: "disk-ok" })])
    w.isSlow = true
    pass(1)
    next()
    expect(w.ran).toEqual(["/check"])
    w.isSlow = false
    w.over()
    pass(5)
    const count = (p: string) => w.ran.filter((r) => r === p).length
    expect([count("/check"), count("/disk")].every((n) => n >= 5)).toBe(true)
  })
  it("tell nothing of what they run, and the contract takes it", () => {
    const { w, pass } = world([rule(), rule({ name: "disk", check: "gone" })])
    w.is["/check"] = bad
    pass(5)
    const h = openHealing({
      ...{ rules: [rule()], now: () => w.at, clock: () => 0, mayStart: () => true, run: () => undefined },
      ...{ policy: () => Left(new Error("x")), audit: () => Right(w.log), write: () => true },
    })
    expect(healIn(h.states()).orThrow()).toEqual([
      { name: "web", state: "ok", failures: 0, ranToday: 1, lastRanAt: T + 3 * MINUTE },
    ])
    expect(
      Option(JSON.stringify(w.log))
        .filter((t) => t.includes("secret"))
        .isNone(),
    ).toBe(true)
  })
})
