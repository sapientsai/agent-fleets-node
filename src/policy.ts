/** `policy.json`: what this machine lets a hub ask of it. The hub never sees it, and nothing here can be changed by an order. */
import { isAbsolute, join } from "node:path"

import { MOST_AHEAD_MS } from "fleet-collector"
import { type Either, Left, List, None, Option, Right } from "functype"

import { type Action, type HighAction, isHigh, JOB, type Order } from "./contract"
import { createOwn, jsonIn, type Places, readOwn } from "./files"

export type Job = {
  readonly program: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly timeoutSec: number
}
export type Policy = {
  /** Those that need a person's approval too, which the order must bring with it. */
  readonly allowed: ReadonlyArray<Action>
  readonly jobs: ReadonlyArray<readonly [name: string, job: Job]>
  /** Actions in the file that this version doesn't know: a newer one may, or the name is a mistake. They allow nothing. */
  readonly unknown: ReadonlyArray<string>
}
const LOW: ReadonlyArray<Action> = ["refresh-reading", "run-job"]
const HIGH: ReadonlyArray<HighAction> = ["os-update", "reboot", "run-command", "run-command-root", "update-node"]
export const ACTIONS: ReadonlyArray<Action> = [...LOW, ...HIGH]
/** The one word that lets an action through. */
const wordFor = (a: Action): string => (isHigh(a) ? "approve" : "allow")
export const MOST_TIMEOUT_SEC = 3600

type Fields = Readonly<Record<string, unknown>>
const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v)
const hasOnly = (v: Fields, keys: ReadonlyArray<string>): boolean => Object.keys(v).every((k) => keys.includes(k))
const isText = (v: unknown): v is string => typeof v === "string" && !v.includes("\0")
const isFullPath = (v: unknown): v is string => isText(v) && isAbsolute(v)
/** What is wrong with a job, if anything. */
const jobFault = (name: string, v: unknown): Option<string> => {
  if (!JOB.test(name)) return Option("a job's name must be small letters, digits and dashes")
  if (!isObject(v) || !hasOnly(v, ["command", "cwd", "timeoutSec"]))
    return Option(`the job ${name} must have command, cwd and timeoutSec, and nothing else`)
  const { command, cwd, timeoutSec } = v
  if (!Array.isArray(command) || !command.every(isText) || !isFullPath(command[0]))
    return Option(`the command of ${name} must be a list of texts that starts with the full path of a program`)
  if (!isFullPath(cwd)) return Option(`the cwd of ${name} must be a full path`)
  const isTime = Number.isInteger(timeoutSec) && Number(timeoutSec) >= 1 && Number(timeoutSec) <= MOST_TIMEOUT_SEC
  return isTime ? None() : Option(`the timeoutSec of ${name} must be 1 to ${MOST_TIMEOUT_SEC}`)
}
const jobFrom = (v: unknown): Job => {
  const { command, cwd, timeoutSec } = v as {
    readonly command: ReadonlyArray<string>
    readonly cwd: string
    readonly timeoutSec: number
  }
  return { program: command[0]!, args: command.slice(1), cwd, timeoutSec }
}
/** One that is no plain name could move a cursor, so it is not told. */
const unknownIn = (actions: Fields): ReadonlyArray<string> =>
  Object.keys(actions)
    .filter((a) => !ACTIONS.some((known) => known === a))
    .map((a) => (JOB.test(a) ? a : "one that is no plain name"))
/**
 * Taken whole or refused whole, but for the word on an action: every word other than its own is a no to that action alone.
 * But "allow" on one that needs approval is a mistake that its owner must see, so it spoils the whole file. An action that isn't
 * known is let be: it could not run anyway, and the file must still do after a step back to an older version.
 */
export const policyIn = (v: unknown): Either<Error, Policy> => {
  if (!isObject(v) || v.policyVersion !== 1) return Left(new Error("it is not a version 1 policy"))
  if (!hasOnly(v, ["policyVersion", "actions", "jobs"])) return Left(new Error("it has a key that isn't known"))
  const { actions, jobs } = v
  if (!isObject(actions)) return Left(new Error("actions must be an object"))
  if (HIGH.some((a) => actions[a] === "allow"))
    return Left(new Error(`${HIGH.slice(0, -1).join(", ")} and ${HIGH.at(-1)} can only be "deny" or "approve"`))
  if (!isObject(jobs)) return Left(new Error("jobs must be an object"))
  return List(Object.entries(jobs))
    .toArray()
    .map(([name, job]) => jobFault(name, job))
    .reduce((first, fault) => first.orElse(() => fault), None<string>())
    .fold<Either<Error, Policy>>(
      () =>
        Right({
          allowed: ACTIONS.filter((a) => actions[a] === wordFor(a)),
          jobs: Object.entries(jobs).map(([name, job]) => [name, jobFrom(job)] as const),
          unknown: unknownIn(actions),
        }),
      (why) => Left(new Error(why)),
    )
}

export const policyPath = (places: Places): string => join(places.config, "policy.json")
/** Read again for each order, so a change counts from the next one on. */
export const loadPolicy = (places: Places): Either<Error, Policy> =>
  readOwn(policyPath(places), false)
    .flatMap(jsonIn)
    .flatMap(policyIn)
    .mapLeft((e) => new Error(`policy.json can't be used: ${e.message}`))
/** Everything is off in it. False when there is one already, which is then left as it is. */
export const firstPolicy = (places: Places): Either<Error, boolean> =>
  createOwn(policyPath(places), {
    ...{ policyVersion: 1, actions: Object.fromEntries(ACTIONS.map((a) => [a, "deny"])), jobs: {} },
  })

/** The job to run, or None for an action without one. Left with why not. The first reason that holds is the one that is told. */
export const mayDo = (
  order: Order,
  host: string,
  now: number,
  policy: Either<Error, Policy>,
): Either<Error, Option<Job>> => {
  const no = (why: string): Either<Error, Option<Job>> => Left(new Error(why))
  if (order.target !== host) return no("it is for another host")
  if (order.issuedAt > now + MOST_AHEAD_MS) return no("it was made over 5 minutes ahead of this machine's clock")
  if (order.expiresAt <= now) return no("it has expired")
  return policy.flatMap(({ allowed, jobs }) => {
    if (!allowed.includes(order.action)) return no(`this machine's policy denies ${order.action}`)
    if (order.action !== "run-job") return Right(None<Job>())
    return Option(jobs.find(([name]) => name === order.args.job)).fold(
      () => no("this machine's policy has no job of that name"),
      ([, job]) => Right(Option(job)),
    )
  })
}
