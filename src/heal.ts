/**
 * The rules by which this machine mends itself, from its owner's `local.json`: when a check has failed so many times in a row, a
 * fix runs. Both are jobs of `policy.json`, and nothing here can run anything else. A hub can't make, change or start one.
 */
import { type Either, Left, List, None, Option, Ref, Right, type Wire } from "functype"

import type { AuditLine } from "./audit"
import { type HealState, JOB, MOST_RULES } from "./contract"
import type { Ended } from "./job"
import type { Job, Policy } from "./policy"

export type Rule = {
  readonly name: string
  /** Two names of jobs. */
  readonly check: string
  readonly fix: string
  readonly everyMinutes: number
  /** So many checks in a row must fail. */
  readonly failures: number
  readonly cooldownMinutes: number
  readonly mostPerDay: number
}
const NAMES = ["name", "check", "fix"] as const
/** The least and the most of each. */
/** Each with the least and the most that it may be. */
const NUMBERS = List.of(
  { key: "everyMinutes", least: 1, most: 1440 },
  { key: "failures", least: 1, most: 10 },
  { key: "cooldownMinutes", least: 5, most: 7 * 1440 },
  { key: "mostPerDay", least: 1, most: 10 },
)
const KEYS: ReadonlyArray<string> = [...NAMES, ...NUMBERS.map((n) => n.key).toArray()]
/** An order waits while a check runs, so it must be short. */
export const MOST_CHECK_SEC = 60
const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

/** What is wrong with a rule, if anything. It says which one by its place, because its name may be what is wrong. */
const ruleFault = (v: unknown, i: number): Option<string> => {
  const which = `rule ${i + 1} of heal`
  if (typeof v !== "object" || v === null || Array.isArray(v)) return Option(`${which} must be an object`)
  const rule = v as Readonly<Record<string, unknown>>
  if (Object.keys(rule).length !== KEYS.length || !KEYS.every((k) => Object.hasOwn(rule, k)))
    return Option(`${which} must have ${KEYS.slice(0, -1).join(", ")} and ${KEYS.at(-1)}, and nothing else`)
  const badName = NAMES.find((k) => typeof rule[k] !== "string" || !JOB.test(rule[k]))
  if (badName !== undefined) return Option(`the ${badName} of ${which} must be small letters, digits and dashes`)
  return NUMBERS.find(
    ({ key, least, most }) => !Number.isInteger(rule[key]) || Number(rule[key]) < least || Number(rule[key]) > most,
  ).map(({ key, least, most }) => `the ${key} of ${which} must be ${least} to ${most}`)
}
/** All of them or none: a rule with a mistake in it must be seen. */
export const rulesIn = (heal: ReadonlyArray<unknown>): Either<Error, ReadonlyArray<Rule>> => {
  const no = (why: string): Either<Error, ReadonlyArray<Rule>> => Left(new Error(why))
  if (heal.length > MOST_RULES) return no(`heal can have at most ${MOST_RULES} rules`)
  return List(heal.map(ruleFault))
    .flatMap((fault) => fault.toList())
    .headOption()
    .fold(() => {
      const rules = heal as ReadonlyArray<Rule>
      return new Set(rules.map((r) => r.name)).size === rules.length
        ? Right(rules)
        : no("two rules of heal have one name")
    }, no)
}

/** For `fleet-node status`. The hub gets all but the reason. */
export type HealStatus = Wire<HealState & { readonly why: string | null; readonly checkedAt: number | null }>
export type Healing = {
  /** Starts the check that is due, if one is and nothing else runs. It returns at once. */
  readonly next: () => void
  readonly states: () => ReadonlyArray<HealStatus>
}
export type HealingOptions = {
  readonly rules: ReadonlyArray<Rule>
  readonly now: () => number
  /** A clock in ms that nobody can set. */
  readonly clock: () => number
  readonly policy: () => Either<Error, Policy>
  readonly audit: () => Either<Error, ReadonlyArray<AuditLine>>
  /** False when it is not on the disk. Then nothing may run. */
  readonly write: (line: AuditLine) => boolean
  /** Whether nothing else runs, and the node may start something. */
  readonly mayStart: () => boolean
  /** Runs it as the one thing that runs, and calls back when it has ended. */
  readonly run: (job: Job, then: (ended: Ended) => void) => void
}
/** What is known of one rule while this process runs. */
type Known = {
  readonly dueAt: number
  /** Checks that failed in a row, since the last fix. */
  readonly failures: number
  /** From the first check that failed to the next one that passes. */
  readonly isFailing: boolean
  readonly hasGivenUp: boolean
  readonly off: Option<string>
  /** When the last check ended. Until then nobody knows whether all is well. */
  readonly checkedAt: Option<number>
  /** When its fixes began. For what is told: whether another may run goes by the log, read again just before it. */
  readonly fixes: ReadonlyArray<number>
}
type Watched = Rule & { readonly is: Ref<Known> }
const jobOf = ({ jobs }: Policy, name: string): Either<Error, Job> =>
  Option(jobs.find(([n]) => n === name)).fold<Either<Error, Job>>(
    () => Left(new Error(`policy.json has no job ${name}`)),
    ([, job]) => Right(job),
  )
/** The two jobs, looked up each time, since their owner may change them while the node runs. */
const jobsOf = ({ check, fix }: Rule, policy: Either<Error, Policy>): Either<Error, readonly [check: Job, fix: Job]> =>
  policy.flatMap((p) =>
    jobOf(p, check).flatMap((c) =>
      c.timeoutSec > MOST_CHECK_SEC
        ? Left<Error, readonly [Job, Job]>(
            new Error(`the timeoutSec of the check ${check} must be at most ${MOST_CHECK_SEC}`),
          )
        : jobOf(p, fix).map((f) => [c, f] as const),
    ),
  )
/** When this rule's fixes began, the latest last. */
const fixesOf = (lines: ReadonlyArray<AuditLine>, name: string): ReadonlyArray<number> =>
  lines.flatMap((l) => (l.event === "heal-fix" && l.rule === name ? [l.at] : [])).toSorted((a, b) => a - b)
/** One from ahead of the clock counts too: the clock was set back, and the limits must still hold. */
const inLastDay = (times: ReadonlyArray<number>, now: number): ReadonlyArray<number> =>
  times.filter((at) => now - at < DAY_MS)

export const openHealing = (o: HealingOptions): Healing => {
  const WELL = { failures: 0, isFailing: false, hasGivenUp: false }
  const first = o.audit().fold<ReadonlyArray<AuditLine>>(
    () => [],
    (lines) => lines,
  )
  /** The first check is not at once: what it looks at may still be starting, as this node is. */
  const dueAt = o.clock() + MINUTE_MS
  const all: ReadonlyArray<Watched> = o.rules.map((rule) => ({
    ...rule,
    is: Ref<Known>({ dueAt, ...WELL, off: None(), checkedAt: None(), fixes: fixesOf(first, rule.name) }),
  }))
  const put = (r: Watched, more: Partial<Known>): void => void r.is.set({ ...r.is.get(), ...more })
  /** Looked at again in a minute, so that a job that is put right counts soon. */
  const turnOff = (r: Watched, why: string): void => put(r, { ...WELL, off: Option(why), dueAt: o.clock() + MINUTE_MS })

  const runFix = (r: Watched, fix: Job): void => {
    const at = o.now()
    // On the disk before it starts, or a restart of the node would buy the rule another one.
    if (!o.mayStart() || !o.write({ event: "heal-fix", rule: r.name, job: r.fix, at })) return
    put(r, { failures: 0, hasGivenUp: false, fixes: [...r.is.get().fixes, at] })
    o.run(fix, ({ exitCode, why }) => void o.write({ event: "heal-fixed", rule: r.name, exitCode, why, at: o.now() }))
  }
  const giveUp = (r: Watched, lines: ReadonlyArray<AuditLine>): void => {
    put(r, { hasGivenUp: true })
    const now = o.now()
    const wasSaid = lines.some((l) => l.event === "heal-gave-up" && l.rule === r.name && now - l.at < DAY_MS)
    if (!wasSaid) void o.write({ event: "heal-gave-up", rule: r.name, at: now })
  }
  const failed = (r: Watched, fix: Job): void => {
    const { isFailing, failures } = r.is.get()
    put(r, { isFailing: true, failures: failures + 1 })
    if (!isFailing && !o.write({ event: "heal-failing", rule: r.name, at: o.now() })) return
    if (failures + 1 < r.failures) return
    o.audit().forEach((lines) => {
      const times = fixesOf(lines, r.name)
      if (inLastDay(times, o.now()).length >= r.mostPerDay) return giveUp(r, lines)
      put(r, { hasGivenUp: false })
      const isCool = Option(times.at(-1)).fold(
        () => true,
        (last) => o.now() - last >= r.cooldownMinutes * MINUTE_MS,
      )
      if (isCool) runFix(r, fix)
    })
  }
  const ended = (r: Watched, fix: Job, { state, why, startedAt }: Ended): void => {
    // The node is being stopped, and that says nothing about what was checked.
    if (!o.mayStart()) return
    // A mistake in the job, and nothing that a fix could mend.
    if (startedAt === null) return turnOff(r, `the check ${r.check}: ${why ?? "it could not be started"}`)
    put(r, { off: None(), checkedAt: Option(o.now()) })
    if (state === "done") put(r, WELL)
    else failed(r, fix)
  }
  return {
    next: () => {
      if (!o.mayStart()) return
      const due = List(all.toSorted((a, b) => a.is.get().dueAt - b.is.get().dueAt))
        .headOption()
        .filter((r) => r.is.get().dueAt <= o.clock())
      due.forEach((r) => {
        put(r, { dueAt: o.clock() + r.everyMinutes * MINUTE_MS })
        jobsOf(r, o.policy()).fold(
          (e) => turnOff(r, e.message),
          ([check, fix]) => o.run(check, (how) => ended(r, fix, how)),
        )
      })
    },
    states: () =>
      all.map((r) => {
        const { off, isFailing, hasGivenUp, failures, checkedAt, fixes } = r.is.get()
        const running = hasGivenUp ? "gave-up" : isFailing ? "failing" : "ok"
        return {
          name: r.name,
          state: off.fold<HealState["state"]>(
            () => running,
            () => "off",
          ),
          failures,
          ranToday: inLastDay(fixes, o.now()).length,
          lastRanAt: fixes.at(-1) ?? null,
          why: off.orNull(),
          checkedAt: checkedAt.orNull(),
        }
      }),
  }
}
