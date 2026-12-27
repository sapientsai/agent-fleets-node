/** What a node keeps to itself, and what its policy lets through. Every name here is made up. */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync } from "node:fs"
import { join } from "node:path"

import type { Either } from "functype"
import { Left, Right } from "functype"
import { describe, expect, it, vi } from "vitest"

import { hubIn, loadConfig } from "../src/config"
import { firstPolicy, loadPolicy, mayDo, policyIn, policyPath } from "../src/policy"
import { CREDENTIAL, HOST_NAME, jobOrder, joined, places, put, refresh, script, writePolicy } from "./fixture"

const why = (e: Either<Error, unknown>): string | null =>
  e.fold<string | null>(
    (error) => error.message,
    () => null,
  )
const ALL = { "refresh-reading": "allow", "run-job": "allow" }
const JOB = { command: ["/usr/bin/true", "a b"], cwd: "/", timeoutSec: 5 }
const POLICY = { policyVersion: 1, actions: ALL, jobs: { tests: JOB } }

describe("a policy", () => {
  it("gives what it allows, and each job as it is written", () => {
    const p = policyIn(POLICY).orThrow()
    expect(p.allowed).toEqual(["refresh-reading", "run-job"])
    expect(p.jobs).toEqual([["tests", { program: "/usr/bin/true", args: ["a b"], cwd: "/", timeoutSec: 5 }]])
  })
  it("tells the first of its bad jobs", () => {
    const jobs = { tests: JOB, one: { ...JOB, cwd: "here" }, two: { ...JOB, timeoutSec: 0 } }
    expect(why(policyIn({ ...POLICY, jobs }))).toBe("the cwd of one must be a full path")
  })
  it("takes every word but allow as a no, and so an action that it doesn't name", () => {
    for (const word of ["deny", "approve", "ALLOW", "", true, null, 1, ["allow"]]) {
      const p = policyIn({ ...POLICY, actions: { ...ALL, "run-job": word } }).orThrow()
      expect([word, p.allowed]).toEqual([word, ["refresh-reading"]])
    }
    expect(policyIn({ ...POLICY, actions: {} }).orThrow().allowed).toEqual([])
  })
  it.each([
    ["no object", []],
    ["another version", { ...POLICY, policyVersion: 2 }],
    ["a key that isn't known", { ...POLICY, more: 1 }],
    ["allow on an action that needs approval", { ...POLICY, actions: { ...ALL, reboot: "allow" } }],
    ["no actions", { ...POLICY, actions: [] }],
    ["no jobs", { policyVersion: 1, actions: ALL }],
    ["a program without its full path", { ...POLICY, jobs: { a: { ...JOB, command: ["true"] } } }],
    ["no program", { ...POLICY, jobs: { a: { ...JOB, command: [] } } }],
    ["one text for a command", { ...POLICY, jobs: { a: { ...JOB, command: "/bin/true" } } }],
    ["a number in a command", { ...POLICY, jobs: { a: { ...JOB, command: ["/bin/true", 1] } } }],
    ["a cwd that isn't full", { ...POLICY, jobs: { a: { ...JOB, cwd: "x" } } }],
    ["no time", { ...POLICY, jobs: { a: { ...JOB, timeoutSec: 0 } } }],
    ["too much time", { ...POLICY, jobs: { a: { ...JOB, timeoutSec: 3601 } } }],
    ["a bad name", { ...POLICY, jobs: { "A b": JOB } }],
    ["a shell", { ...POLICY, jobs: { a: { ...JOB, shell: true } } }],
  ])("is refused whole with %s", (_, v) => {
    expect(why(policyIn(v))).not.toBeNull()
  })
  it("ignores an action that it doesn't know, whatever its word, and names it", () => {
    for (const word of ["allow", "approve", "deny", 1]) {
      const p = policyIn({ ...POLICY, actions: { ...ALL, "paint-the-moon": word, "\u001b[2J": word } }).orThrow()
      expect(p.allowed).toEqual(["refresh-reading", "run-job"])
      expect(p.unknown).toEqual(["paint-the-moon", "one that is no plain name"])
    }
    expect(policyIn(POLICY).orThrow().unknown).toEqual([])
  })
  it("denies all in the first one, and never writes over one that is there", () => {
    const p = places()
    expect(firstPolicy(p).orThrow()).toBe(true)
    expect(loadPolicy(p).orThrow()).toEqual({ allowed: [], jobs: [], unknown: [] })
    expect(statSync(policyPath(p)).mode & 0o777).toBe(0o600)
    put(policyPath(p), "mine")
    expect(firstPolicy(p).orThrow()).toBe(false)
    expect(readFileSync(policyPath(p), "utf8")).toBe("mine")
    // A link to nowhere is there too.
    const q = places()
    mkdirSync(q.config, { recursive: true })
    symlinkSync("/not/there", policyPath(q))
    expect(firstPolicy(q).orThrow()).toBe(false)
    expect(existsSync("/not/there")).toBe(false)
  })
})

describe("the files that others must not change", () => {
  it.each([0o620, 0o602])("takes no policy that others can write to (%o)", (mode) => {
    const p = places()
    writePolicy(p)
    expect(loadPolicy(p).isRight()).toBe(true)
    chmodSync(policyPath(p), mode)
    expect(why(loadPolicy(p))).toBe("policy.json can't be used: others can write to it")
  })
  it("takes none from a folder that others can write to", () => {
    const p = joined(places(), "https://hub.example/")
    writePolicy(p)
    chmodSync(p.config, 0o770)
    expect(why(loadPolicy(p))).toContain("others can write to its folder")
    expect(why(loadConfig(p))).toContain("others can write to its folder")
  })
  it("takes none that another user owns", () => {
    const p = joined(places(), "https://hub.example/")
    writePolicy(p)
    const uid = vi.spyOn(process, "getuid").mockReturnValue(statSync(policyPath(p)).uid + 1)
    try {
      expect(why(loadPolicy(p))).toBe("policy.json can't be used: another user owns it")
      expect(why(loadConfig(p))).toBe("node.json can't be used: another user owns it")
    } finally {
      uid.mockRestore()
    }
  })
  it("lets others read a policy, and not the credential", () => {
    const p = joined(places(), "https://hub.example/")
    writePolicy(p)
    expect(statSync(join(p.config, "node.json")).mode & 0o777).toBe(0o600)
    chmodSync(policyPath(p), 0o644)
    chmodSync(join(p.config, "node.json"), 0o640)
    expect(loadPolicy(p).isRight()).toBe(true)
    expect(why(loadConfig(p))).toBe("node.json can't be used: others can read it")
  })
  it("takes a node.json with keys that it doesn't know, and none that lacks one it needs", () => {
    const p = joined(places(), "https://hub.example/")
    const path = join(p.config, "node.json")
    const file = JSON.parse(readFileSync(path, "utf8")) as Readonly<Record<string, unknown>>
    put(path, JSON.stringify({ ...file, hubs: ["https://moon.example/"], more: null }))
    expect(loadConfig(p).orThrow()).toEqual({ hub: "https://hub.example/", host: HOST_NAME, credential: CREDENTIAL })
    for (const key of Object.keys(file)) {
      put(path, JSON.stringify({ ...file, [key]: undefined }))
      expect([key, loadConfig(p).isLeft()]).toEqual([key, true])
    }
    for (const text of ["null", "[]", "1", JSON.stringify({ ...file, nodeVersion: 2 })]) {
      put(path, text)
      expect([text, loadConfig(p).isLeft()]).toEqual([text, true])
    }
  })
  it("never repeats what is in a bad node.json", () => {
    const p = joined(places(), "https://hub.example/")
    expect(loadConfig(p).orThrow()).toEqual({ hub: "https://hub.example/", host: HOST_NAME, credential: CREDENTIAL })
    for (const text of [`{"credential":"${CREDENTIAL}"}`, CREDENTIAL, `{"nodeVersion":1,"hub":"${CREDENTIAL}"}`]) {
      put(join(p.config, "node.json"), text)
      expect(why(loadConfig(p))).toMatch(/^node\.json can't be used: /)
      expect(why(loadConfig(p))).not.toContain(CREDENTIAL)
    }
  })
})

describe("the hub's address", () => {
  it.each([
    ["https://hub.example", "https://hub.example/"],
    ["https://hub.example/fleet//", "https://hub.example/fleet/"],
    ["http://127.0.0.1:4174", "http://127.0.0.1:4174/"],
    ["http://localhost:4174", "http://localhost:4174/"],
    ["http://[::1]:4174", "http://[::1]:4174/"],
  ])("takes %s", (given, url) => expect(hubIn(given).orThrow()).toBe(url))
  it.each([
    "http://hub.example",
    "http://127.0.0.1.hub.example",
    "http://localhost@hub.example",
    "https://a:b@hub.example",
    "https://hub.example/?a=1",
    "ftp://hub.example",
    "hub.example",
    "",
  ])("refuses %s", (given) => expect(hubIn(given).isLeft()).toBe(true))
})

describe("what an order may do", () => {
  const now = Date.now()
  const policy = policyIn({ ...POLICY, jobs: { tests: script("1") } })
  const verdict = (o: ReturnType<typeof refresh>, p = policy) => why(mayDo(o, HOST_NAME, now, p))
  it("goes through when it is for here, in time and allowed", () => {
    expect(verdict(refresh())).toBeNull()
    expect(verdict(jobOrder("tests"))).toBeNull()
    expect(mayDo(refresh(), HOST_NAME, now, policy).orThrow().isNone()).toBe(true)
    expect(verdict(refresh({ issuedAt: now + 5 * 60_000, expiresAt: now + 6 * 60_000 }))).toBeNull()
  })
  it("tells the first thing that stops it", () => {
    const none = policyIn({ ...POLICY, actions: {} })
    expect(verdict(refresh({ target: "box-b", expiresAt: now }), none)).toBe("it is for another host")
    expect(verdict(refresh({ issuedAt: now + 5 * 60_000 + 1, expiresAt: now + 6 * 60_000 }), none)).toMatch(/ahead/)
    expect(verdict(refresh({ issuedAt: now - 9, expiresAt: now }), none)).toBe("it has expired")
    expect(verdict(refresh(), none)).toBe("this machine's policy denies refresh-reading")
    expect(verdict(jobOrder("other"))).toBe("this machine's policy has no job of that name")
    // Every object has these, and no policy named them.
    expect(verdict(jobOrder("constructor"))).toBe("this machine's policy has no job of that name")
    expect(verdict(refresh(), Left(new Error("no policy")))).toBe("no policy")
    expect(verdict(refresh(), Right({ allowed: ["run-job"], jobs: [] }))).toMatch(/denies/)
  })
})
