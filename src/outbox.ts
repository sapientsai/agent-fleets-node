/** `outbox.json`: results that the hub does not have yet. What it lacks after a crash is found again in the audit log. */
import { join } from "node:path"

import { type Either, Option } from "functype"

import { auditBytes, type AuditLine, readAudit } from "./audit"
import { type OrderResult, resultIn } from "./contract"
import { jsonIn, type Places, readOwn, replaceOwn } from "./files"

const KEPT_MS = 48 * 60 * 60_000
export const outboxPath = (places: Places): string => join(places.state, "outbox.json")
/** `logBytes` is how far the audit log went when this was saved. Every result further on was not yet in here. */
type Saved = { readonly logBytes: number; readonly results: ReadonlyArray<OrderResult> }

export const saveOutbox = (places: Places, results: ReadonlyArray<OrderResult>): Either<Error, void> =>
  replaceOwn(outboxPath(places), { outboxVersion: 1, logBytes: auditBytes(places), results })
const savedIn = (v: unknown, size: number): Option<Saved> =>
  Option(v as { readonly outboxVersion?: unknown; readonly logBytes?: unknown; readonly results?: unknown } | null)
    .filter((o) => o.outboxVersion === 1 && Number.isSafeInteger(o.logBytes) && Number(o.logBytes) >= 0)
    // A log that is shorter than it was is another log.
    .filter((o) => Number(o.logBytes) <= size && Array.isArray(o.results))
    .map((o) => o as unknown as Saved)
    .filter((o) => o.results.every((r) => resultIn(r).isRight()))
const resultsIn = (lines: ReadonlyArray<AuditLine>): ReadonlyArray<OrderResult> =>
  lines.flatMap((l) => (l.event === "result" ? [l.result] : []))
/** Sent twice does no harm, and never sent does. So when the outbox is no good, it is all that the log has of the last 2 days. */
export const loadOutbox = (places: Places, now: number): Either<Error, ReadonlyArray<OrderResult>> =>
  readOwn(outboxPath(places), false)
    .flatMap(jsonIn)
    .toOption()
    .flatMap((v) => savedIn(v, auditBytes(places)))
    .fold<Either<Error, ReadonlyArray<OrderResult>>>(
      () => readAudit(places).map((lines) => resultsIn(lines.filter((l) => now - l.at < KEPT_MS))),
      ({ logBytes, results }) => readAudit(places, logBytes).map((lines) => results.concat(resultsIn(lines))),
    )
