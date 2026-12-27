/**
 * `audit.jsonl` and `claims/`: what this node took on and what came of it. The log is also what tells an order that was seen
 * before, so a line is on the disk before anything runs, and with no line nothing does.
 */
import { fstatSync, fsyncSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { codeOf } from "fleet-collector"
import { type Either, Left, Option, Right, Try, type Wire } from "functype"

import { type Approval, idIn, type OrderResult, resultIn, type UpdateArgs } from "./contract"
import { because, createOnce, jsonIn, makeOwnDir, type Places, settleDir, withFile } from "./files"
import { MOST_TIMEOUT_SEC } from "./policy"

/** Who approved it, and the text of a command or the very version, or nobody could tell later what ran. */
export type Approved = { readonly approval: Approval; readonly text: string } & UpdateArgs
type Event = Wire<
  /** The node started, and could write here. */
  | { readonly event: "started" }
  /** What is before this line was cut off by a crash. */
  | { readonly event: "torn" }
  /** The node is about to do this. */
  | ({
      readonly event: "taken"
      readonly id: string
      readonly action: string
      readonly job: string | null
    } & Partial<Approved>)
  /** The whole of what came of an order, a refused one too. */
  | { readonly event: "result"; readonly id: string; readonly result: OrderResult }
  /** One that can't be answered, because it has no good id. */
  | { readonly event: "bad-order"; readonly why: string }
  /** A rule's check failed, after one that passed or after the start. */
  | { readonly event: "heal-failing"; readonly rule: string }
  /** The node is about to run a rule's fix. How many may run goes by these lines. */
  | { readonly event: "heal-fix"; readonly rule: string; readonly job: string }
  | {
      readonly event: "heal-fixed"
      readonly rule: string
      readonly exitCode: number | null
      readonly why: string | null
    }
  /** As many fixes as may run in a day have run, and the check still fails. */
  | { readonly event: "heal-gave-up"; readonly rule: string }
>
export type AuditLine = Wire<Event & { readonly at: number }>

export const auditPath = (places: Places): string => join(places.state, "audit.jsonl")
export const claimsDir = (places: Places): string => join(places.state, "claims")
/** Whether the log ends in the middle of a line, as a crash or a full disk leaves it. */
const isCut = (fd: number): boolean => {
  const { size } = fstatSync(fd)
  const last = Buffer.alloc(1)
  return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last.toString() !== "\n"
}
/** On the disk when this is back. A line that was cut off before it is ended first, and that is said, in the same write. */
export const append = (places: Places, line: AuditLine): Either<Error, void> =>
  Try(() => {
    const path = auditPath(places)
    makeOwnDir(places.state)
    const isNew = !Try(() => statSync(path)).isSuccess()
    const add = (fd: number): void => {
      const torn = isCut(fd) ? `\n${JSON.stringify({ event: "torn", at: line.at })}\n` : ""
      writeFileSync(fd, `${torn}${JSON.stringify(line)}\n`)
      fsyncSync(fd)
    }
    withFile(path, "a+", add, 0o600)
    if (isNew) settleDir(places.state)
  }).toEither((e) => new Error(`the audit log can't be written: ${because(e).message}`))
/** How far the log goes now. */
export const auditBytes = (places: Places): number => Try(() => statSync(auditPath(places)).size).getOrElse(() => 0)

type Whole = { readonly event: string }
const KNOWN: ReadonlyArray<string> = [
  "started",
  "torn",
  "bad-order",
  "taken",
  "result",
  "heal-failing",
  "heal-fix",
  "heal-fixed",
  "heal-gave-up",
] satisfies ReadonlyArray<AuditLine["event"]>
const isKnown = (l: Whole): l is AuditLine => KNOWN.includes(l.event)
/** A line of an event that isn't known is whole too: a newer version wrote it, and was then rolled back. */
const lineIn = (text: string): Option<Whole> =>
  jsonIn(text)
    .toOption()
    .filter((v) => {
      const { event, result, rule, at } = (v ?? {}) as Readonly<Record<string, unknown>>
      if (event === "taken") return idIn(v).isSome()
      if (event === "result") return idIn(v).isSome() && resultIn(result).isRight()
      // One without a time could not be counted, and would buy its rule another fix.
      if (event === "heal-fix") return typeof rule === "string" && Number.isSafeInteger(at)
      return typeof event === "string"
    })
    .map((v) => v as Whole)
/**
 * All of it from a byte on. A line that can't be read is let through only when a crash cut it off: it is the last and has no end,
 * or a "torn" line follows it. Any other means that the log can't say what ran. Events that aren't known are left out.
 */
export const readAudit = (places: Places, from = 0): Either<Error, ReadonlyArray<AuditLine>> =>
  Try(() => readFileSync(auditPath(places)))
    .fold<Either<Error, string>>(
      (e) => (codeOf(e) === "ENOENT" ? Right("") : Left(because(e))),
      (bytes) => Right(bytes.subarray(from).toString("utf8")),
    )
    .flatMap((text) => {
      const isTorn = text !== "" && !text.endsWith("\n")
      const read = text
        .split("\n")
        .filter((t) => t !== "")
        .map(lineIn)
      const isExcused = (i: number): boolean =>
        Option(read.slice(i).find((l) => l.isSome())).fold(
          () => isTorn,
          (next) => next.exists((l) => l.event === "torn"),
        )
      if (!read.every((l, i) => l.isSome() || isExcused(i)))
        return Left<Error, ReadonlyArray<AuditLine>>(new Error("it has a line that can't be read"))
      return Right<Error, ReadonlyArray<AuditLine>>(read.flatMap((l) => l.toArray()).filter(isKnown))
    })
    .mapLeft((e) => new Error(`the audit log can't be used: ${e.message}`))

/**
 * Only one process can take an id: the file is made or the call fails. False when somebody has it. It names its process, so that
 * another one that starts meanwhile can tell a job that runs from one that was left behind.
 */
export const claim = (places: Places, id: string): Either<Error, boolean> =>
  createOnce(join(claimsDir(places), id), String(process.pid), false)
    .flatMap((isMade) =>
      Try(() => {
        if (isMade) settleDir(claimsDir(places))
        return isMade
      }).toEither(because),
    )
    .mapLeft((e) => new Error(`an order can't be claimed: ${e.message}`))
export const claims = (places: Places): ReadonlyArray<string> =>
  Try<ReadonlyArray<string>>(() => readdirSync(claimsDir(places)))
    .getOrElse(() => [])
    .filter((id) => idIn({ id }).isSome())

const ageOf = (path: string, now: number): Option<number> => Try(() => now - statSync(path).mtimeMs).toOption()
const isRunning = (pid: number): boolean =>
  Try(() => process.kill(pid, 0)).fold(
    (e) => codeOf(e) === "EPERM",
    () => true,
  )
/**
 * Whether another process may still be at work on it. A process id is used again after its owner is gone, so past the longest that
 * a job can take, that no longer counts.
 */
export const isHeld = (places: Places, id: string, now: number): boolean => {
  const path = join(claimsDir(places), id)
  const pid = Try(() => Number(readFileSync(path, "utf8"))).getOrElse(() => 0)
  const isPid = Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid
  return isPid && ageOf(path, now).exists((age) => age < (MOST_TIMEOUT_SEC + 60) * 1000) && isRunning(pid)
}
export const CLAIM_KEPT_MS = 48 * 60 * 60_000
/** No order lives past 24 hours, so nobody will ask for these again. */
export const dropOldClaims = (places: Places, now: number): void =>
  claims(places)
    .map((id) => join(claimsDir(places), id))
    .filter((path) => ageOf(path, now).exists((age) => age > CLAIM_KEPT_MS))
    .forEach((path) => void Try(() => rmSync(path, { force: true })))
