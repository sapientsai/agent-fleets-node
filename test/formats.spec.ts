/**
 * Each file as 0.1.0 writes it, and so as it can read it. A version on trial may write nothing else, because 0.1.0 may be the one
 * that it is rolled back to. When this fails, a form was changed: see "Changing what the node writes" in AGENTS.md.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { Option } from "functype"
import { describe, expect, it } from "vitest"

import { PROGRAM_VERSION } from "../src/about"
import { append, auditPath, claim, readAudit } from "../src/audit"
import { configPath, saveConfig } from "../src/config"
import type { OrderResult } from "../src/contract"
import { openNode, statusPath } from "../src/node"
import { outboxPath, saveOutbox } from "../src/outbox"
import { askForSwitch, pointerPath } from "../src/pointer"
import { firstPolicy, policyPath } from "../src/policy"
import { noteUpdate, updatePath } from "../src/updating"
import { command, CREDENTIAL, fakeHub, joined, places as emptyPlaces, put, reading } from "./fixture"

const ID = "0b8f5a52-6c1e-4d3a-9f27-000000000001"
const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))
const RESULT: OrderResult = {
  ...{ id: ID, state: "failed", why: "it ended with 3", exitCode: 3, startedAt: 1, endedAt: 2, tail: "no" },
}

describe("the files of 0.1.0", () => {
  const places = emptyPlaces
  it("node.json", () => {
    const p = places()
    saveConfig(p, { hub: "https://hub.example/", host: "box-a", credential: CREDENTIAL }).orThrow()
    expect(json(configPath(p))).toEqual({
      ...{ nodeVersion: 1, hub: "https://hub.example/", host: "box-a", credential: CREDENTIAL },
    })
  })
  it("policy.json", () => {
    const p = places()
    firstPolicy(p).orThrow()
    expect(json(policyPath(p))).toEqual({
      policyVersion: 1,
      actions: {
        ...{ "refresh-reading": "deny", "run-job": "deny", "os-update": "deny", reboot: "deny" },
        ...{ "run-command": "deny", "run-command-root": "deny", "update-node": "deny" },
      },
      jobs: {},
    })
  })
  it("update.json, of which the node writes only that a version waits", () => {
    const p = places()
    const state = { updateVersion: 1, current: "0.1.0", previous: null, pending: null, trial: null, last: null }
    mkdirSync(p.state, { recursive: true, mode: 0o700 })
    put(pointerPath(p), JSON.stringify(state))
    askForSwitch(p, { version: "0.2.0", id: ID }).orThrow()
    expect(json(pointerPath(p))).toEqual({ ...state, pending: { version: "0.2.0", id: ID } })
  })
})
/** Once as the version that runs, and once on trial. */
describe.each([
  ["", null],
  [" of a version on trial", { version: PROGRAM_VERSION, id: ID, startedAt: 1, crashes: 0 }],
])("the files that change while it runs%s", (_, trial) => {
  const places = () => {
    const p = emptyPlaces()
    mkdirSync(p.state, { recursive: true, mode: 0o700 })
    put(
      pointerPath(p),
      JSON.stringify({ updateVersion: 1, current: "0.0.9", previous: null, pending: null, trial, last: null }),
    )
    return p
  }
  it("audit.jsonl, with every kind of line", async () => {
    const hub = await fakeHub()
    const p = joined(places(), hub.url)
    hub.orders.push(null, command("true"))
    const node = openNode({ places: p, read: (host) => Promise.resolve(reading(host)) })
    await node.sync()
    append(p, { event: "taken", id: ID, action: "run-job", job: "tests", at: 1 }).orThrow()
    append(p, { event: "result", id: ID, result: RESULT, at: 2 }).orThrow()
    append(p, { event: "heal-failing", rule: "web", at: 3 }).orThrow()
    append(p, { event: "heal-fix", rule: "web", job: "restart", at: 4 }).orThrow()
    append(p, { event: "heal-fixed", rule: "web", exitCode: 0, why: null, at: 5 }).orThrow()
    append(p, { event: "heal-gave-up", rule: "web", at: 6 }).orThrow()
    expect(readAudit(p).orThrow()).toHaveLength(9)
    const lines = readFileSync(auditPath(p), "utf8").trim().split("\n")
    const kinds = lines.map((l) => {
      const line = JSON.parse(l) as { readonly event: string; readonly result?: object }
      return [
        line.event,
        Object.keys(line).toSorted().join(),
        Object.keys(line.result ?? {})
          .toSorted()
          .join(),
      ]
    })
    const result = "endedAt,exitCode,id,startedAt,state,tail,why"
    expect(kinds).toEqual([
      ["started", "at,event", ""],
      ["bad-order", "at,event,why", ""],
      ["result", "at,event,id,result", result],
      ["taken", "action,at,event,id,job", ""],
      ["result", "at,event,id,result", result],
      ["heal-failing", "at,event,rule", ""],
      ["heal-fix", "at,event,job,rule", ""],
      ["heal-fixed", "at,event,exitCode,rule,why", ""],
      ["heal-gave-up", "at,event,rule", ""],
    ])
  })
  it("outbox.json, a claim, os-update.json and status.json", async () => {
    const hub = await fakeHub()
    const p = joined(places(), hub.url)
    saveOutbox(p, [RESULT]).orThrow()
    expect(json(outboxPath(p))).toEqual({ outboxVersion: 1, logBytes: 0, results: [RESULT] })
    claim(p, ID).orThrow()
    expect(readFileSync(join(p.state, "claims", ID), "utf8")).toBe(String(process.pid))
    noteUpdate(p, ID, Option(7)).orThrow()
    expect(json(updatePath(p))).toEqual({ updateVersion: 1, id: ID, pid: 7 })
    const q = joined(places(), hub.url)
    await openNode({ places: q, read: (host) => Promise.resolve(reading(host)) }).sync()
    expect(json(statusPath(q))).toEqual({
      ...{ statusVersion: 1, at: expect.any(Number), why: null, reading: "kept", ordersOff: null },
      // 0.1.0 leaves out what it doesn't know in this file.
      ...(trial === null
        ? {
            ...{ history: { kept: 0, off: null, notTold: null }, heal: { off: null, rules: [] } },
            inventory: {
              kept: 1,
              changedAt: expect.any(Number),
              here: 1,
              clones: { here: 0, why: null },
              agentSetup: { here: 0, why: null },
              agentSessions: { here: 0, why: null },
              agentRunning: { here: 0, why: null },
              counts: { notTold: null },
              off: null,
              notTold: null,
            },
            settings: {
              mark: expect.stringMatching(/^[0-9a-f]{64}$/),
              isOn: {
                ...{ inventory: true, agentSetup: true, agentSessions: true, sessionIndex: false, tellSessions: false },
                ...{ agentRunning: true, clones: false },
              },
            },
          }
        : {}),
    })
    // Nor does it make anything that 0.1.0 doesn't.
    expect(existsSync(q.data)).toBe(trial === null)
  })
})
