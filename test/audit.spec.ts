/** The log that says what ran, the claims beside it, and the results that wait. */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { append, auditPath, claim, CLAIM_KEPT_MS, claims, dropOldClaims, isHeld, readAudit } from "../src/audit"
import { loadOutbox, outboxPath, saveOutbox } from "../src/outbox"
import type { OrderResult } from "../src/contract"
import type { Places } from "../src/files"
import { places, put } from "./fixture"

const id = (n: number): string => `0b8f5a52-6c1e-4d3a-9f27-${String(n).padStart(12, "0")}`
const AT = Date.now()
const done = (n: number): OrderResult => ({
  ...{ id: id(n), state: "done", why: null, exitCode: 0, startedAt: AT, endedAt: AT, tail: "" },
})
const taken = (p: Places, n: number) =>
  append(p, { event: "taken", id: id(n), action: "run-job", job: "tests", at: AT }).orThrow()
const result = (p: Places, n: number, at = AT) =>
  append(p, { event: "result", id: id(n), result: done(n), at }).orThrow()

describe("the audit log", () => {
  it("is empty at first, and is for its owner alone", () => {
    const p = places()
    expect(readAudit(p).orThrow()).toEqual([])
    taken(p, 1)
    result(p, 1)
    expect(
      readAudit(p)
        .orThrow()
        .map((l) => l.event),
    ).toEqual(["taken", "result"])
    expect(statSync(auditPath(p)).mode & 0o777).toBe(0o600)
    expect(statSync(p.state).mode & 0o777).toBe(0o700)
  })
  it("knows a line that was cut off, and ends it before it writes the next", () => {
    const p = places()
    const all = () =>
      readAudit(p)
        .orThrow()
        .map((l) => l.event)
    taken(p, 1)
    appendFileSync(auditPath(p), '{"event":"taken","id":"0b8f')
    expect(all()).toEqual(["taken"])
    result(p, 1)
    expect(all()).toEqual(["taken", "torn", "result"])
    // Cut off again, in the very line that was to end it.
    appendFileSync(auditPath(p), '{"ev\n{"event":"to')
    expect(all()).toHaveLength(3)
    taken(p, 2)
    expect(all()).toEqual(["taken", "torn", "result", "torn", "taken"])
    // One that is whole and only lacks its end still says what ran.
    appendFileSync(auditPath(p), `{"event":"taken","id":"${id(3)}","action":"run-job","job":"a","at":1}`)
    expect(readAudit(p).orThrow().at(-1)).toMatchObject({ id: id(3) })
  })
  it.each([
    ["no JSON", "what?"],
    ["an event that is no text", '{"event":1,"at":1}'],
    ["no event", '{"at":1}'],
    ["a list", '[{"event":"started","at":1}]'],
    ["a taken line without its id", '{"event":"taken","at":1}'],
    ["a result that isn't one", `{"event":"result","id":"${id(1)}","result":{},"at":1}`],
    ["null", "null"],
  ])("can't be used with %s in the middle", (_, line) => {
    const p = places()
    taken(p, 1)
    appendFileSync(auditPath(p), `${line}\n`)
    expect(readAudit(p).isLeft()).toBe(true)
    taken(p, 2)
    expect(readAudit(p).isLeft()).toBe(true)
  })
})

describe("a log that a newer version wrote in", () => {
  const NEW = '{"event":"moon","id":"x","at":1}\n'
  const all = (p: Places) =>
    readAudit(p)
      .orThrow()
      .map((l) => l.event)
  it("is read without the lines that this one doesn't know", () => {
    const p = places()
    taken(p, 1)
    appendFileSync(auditPath(p), NEW)
    result(p, 1)
    appendFileSync(auditPath(p), NEW)
    expect(all(p)).toEqual(["taken", "result"])
  })
  it("still can't be used when a line before or after such a one is broken", () => {
    for (const text of [`what?\n${NEW}`, `${NEW}what?\n`]) {
      const p = places()
      taken(p, 1)
      appendFileSync(auditPath(p), text)
      expect([text, readAudit(p).isLeft()]).toEqual([text, true])
    }
  })
  it("still excuses such a line that was cut off", () => {
    const p = places()
    taken(p, 1)
    appendFileSync(auditPath(p), NEW.slice(0, 12))
    expect(all(p)).toEqual(["taken"])
    result(p, 1)
    expect(all(p)).toEqual(["taken", "torn", "result"])
  })
})

describe("a claim", () => {
  it("is had by one only", () => {
    const p = places()
    expect(claim(p, id(1)).orThrow()).toBe(true)
    expect(claim(p, id(1)).orThrow()).toBe(false)
    expect(claims(p)).toEqual([id(1)])
  })
  it("fails when it can't be made", () => {
    const p = places()
    mkdirSync(p.state, { recursive: true })
    put(join(p.state, "claims"), "")
    expect(claim(p, id(1)).isLeft()).toBe(true)
  })
  it("is held while another process may be at work on it, and no longer than a job can take", () => {
    const p = places()
    claim(p, id(1)).orThrow()
    const path = join(p.state, "claims", id(1))
    // This process made it, so an earlier one of the same number is gone.
    expect(isHeld(p, id(1), Date.now())).toBe(false)
    writeFileSync(path, String(process.ppid))
    expect(isHeld(p, id(1), Date.now())).toBe(true)
    expect(isHeld(p, id(1), Date.now() + 3_661_000)).toBe(false)
    for (const text of ["", "0", "-1", "x", "4194999"]) {
      writeFileSync(path, text)
      expect([text, isHeld(p, id(1), Date.now())]).toEqual([text, false])
    }
  })
  it("goes after 48 hours", () => {
    const p = places()
    claim(p, id(1)).orThrow()
    claim(p, id(2)).orThrow()
    const old = (Date.now() - CLAIM_KEPT_MS - 1000) / 1000
    utimesSync(join(p.state, "claims", id(1)), old, old)
    dropOldClaims(p, Date.now())
    expect(claims(p)).toEqual([id(2)])
  })
})

describe("the outbox", () => {
  const waiting = (p: Places) =>
    loadOutbox(p, AT)
      .orThrow()
      .map((r) => r.id)
  it("gives back what was saved, and what the log has from after that", () => {
    const p = places()
    result(p, 1)
    saveOutbox(p, []).orThrow()
    expect(waiting(p)).toEqual([])
    result(p, 2)
    expect(waiting(p)).toEqual([id(2)])
    saveOutbox(p, [done(2)]).orThrow()
    expect(waiting(p)).toEqual([id(2)])
  })
  it("is made again from the log when it is gone, no good or of another log", () => {
    const p = places()
    result(p, 9, AT - 49 * 60 * 60_000)
    result(p, 1)
    expect(waiting(p)).toEqual([id(1)])
    for (const text of [
      "",
      "{}",
      "null",
      '{"outboxVersion":1,"logBytes":999999,"results":[]}',
      '{"outboxVersion":1,"logBytes":0,"results":[1]}',
    ]) {
      put(outboxPath(p), text)
      expect([text, waiting(p)]).toEqual([text, [id(1)]])
    }
    saveOutbox(p, []).orThrow()
    rmSync(auditPath(p))
    expect(waiting(p)).toEqual([])
    expect(existsSync(outboxPath(p))).toBe(true)
    expect(readFileSync(outboxPath(p), "utf8")).toContain("logBytes")
  })
})
