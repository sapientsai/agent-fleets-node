/** What the node tells of itself, and the two files that part of it comes from: `update.json` and the helper. */
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, symlinkSync } from "node:fs"

import { None, Option } from "functype"
import { describe, expect, it } from "vitest"

import { aboutNode } from "../src/about"
import { CONTRACT } from "../src/contract"
import type { Places } from "../src/files"
import { HELPER_VERSION, helperText, helperVersionIn } from "../src/helper"
import { openNode } from "../src/node"
import { loadPointer, pointerPath } from "../src/pointer"
import { helperVersion } from "../src/root"
import { call, fakeHub, fakeRoot, joined, places, program, put, reading, writePolicy } from "./fixture"

const ID = "0b8f5a52-6c1e-4d3a-9f27-000000000001"
const COMING = { version: "0.2.0", id: ID }
const TRIAL = { ...COMING, startedAt: 5, crashes: 1 }
const PLAIN = { updateVersion: 1, current: "0.1.0", previous: null, pending: null, trial: null, last: null }
const write = (p: Places, v: unknown): void => {
  mkdirSync(p.state, { recursive: true, mode: 0o700 })
  put(pointerPath(p), typeof v === "string" ? v : JSON.stringify(v))
}
const withPointer = (v: unknown): Places => {
  const p = places()
  write(p, v)
  return p
}

describe("a sync", () => {
  it("tells the version, the machine and what this program can do", async () => {
    const [hub, root] = [await fakeHub(), fakeRoot("exit 0\n# fleet-node-helper version 7")]
    const p = joined(places(), hub.url)
    writePolicy(p)
    const read = (host: string) => Promise.resolve(reading(host))
    await openNode({ places: p, read, tools: root.tools }).sync()
    expect(hub.seen[0]!.body.node).toEqual({
      programVersion: (JSON.parse(readFileSync("package.json", "utf8")) as { readonly version: string }).version,
      contract: CONTRACT,
      runtime: { node: process.versions.node, platform: process.platform, arch: process.arch },
      helperVersion: 7,
      launcherVersion: null,
      helperWanted: HELPER_VERSION,
      capabilities: ["refresh-reading", "run-job", "os-update", "reboot", "run-command", "run-command-root"],
      update: null,
    })
  })
  it("says that it can be updated only when a launcher started it", () => {
    const seen = [None<number>(), Option(3)].map((launcher) => {
      const about = aboutNode(places(), None(), launcher)
      return [about.launcherVersion, about.capabilities.includes("update-node"), about.capabilities.length]
    })
    expect(seen).toEqual([
      [null, false, 6],
      [3, true, 7],
    ])
  })
  it.each([
    ["nothing with no file", "", null],
    ["nothing while none is under way", PLAIN, null],
    ["one that waits", { ...PLAIN, pending: COMING }, { state: "staged", version: "0.2.0" }],
    ["one on trial", { ...PLAIN, trial: TRIAL }, { state: "trial", version: "0.2.0" }],
    ["nothing with a file that is no good", "{", null],
  ])("tells of an update: %s", (_, file, update) => {
    const p = file === "" ? places() : withPointer(file)
    expect(aboutNode(p, None(), None()).update).toEqual(update)
  })
})

describe("update.json", () => {
  it("is read whole, and without the keys that aren't known", () => {
    const last = { ...COMING, outcome: "rolled back", why: "no good sync came", at: 9 }
    const p = withPointer({
      ...{ ...PLAIN, previous: "0.0.9", more: 1, trial: { ...TRIAL, more: 1 }, last: { ...last, more: 1 } },
    })
    const { trial, last: ended, ...rest } = loadPointer(p).orThrow()
    expect([rest.current, rest.previous.orNull(), rest.pending.isNone()]).toEqual(["0.1.0", "0.0.9", true])
    expect("more" in rest).toBe(false)
    expect(trial.orThrow()).toEqual(TRIAL)
    expect({ ...ended.orThrow(), why: ended.orThrow().why.orNull() }).toEqual(last)
  })
  it.each([
    ["no JSON", "what?"],
    ["null", "null"],
    ["another version of the file", { ...PLAIN, updateVersion: 2 }],
    ["no current version", { ...PLAIN, current: null }],
    ["a version that leads elsewhere", { ...PLAIN, current: "../../x" }],
    ["one that does so further on", { ...PLAIN, current: "1.2.3-a/../.." }],
    ["a version with a capital", { ...PLAIN, current: "1.2.3-A" }],
    ["a version of a build", { ...PLAIN, current: "1.2.3+a" }],
    ["a version with a zero in front", { ...PLAIN, current: "1.02.3" }],
    ["a version with too long a number", { ...PLAIN, current: `1.2.${"9".repeat(16)}` }],
    ["a key left out", { ...PLAIN, trial: undefined }],
    ["an order without its id", { ...PLAIN, pending: { version: "0.2.0" } }],
    ["a trial without its start", { ...PLAIN, trial: COMING }],
    ["an end that isn't known", { ...PLAIN, last: { ...COMING, outcome: "lost", why: null, at: 1 } }],
  ])("is no good with %s", (_, v) => {
    expect(
      loadPointer(withPointer(v)).fold(
        (e) => e.message,
        () => "it was taken",
      ),
    ).toMatch(/^update\.json can't be used: /)
  })
  it("is not taken when others can write to it", () => {
    const p = withPointer(PLAIN)
    chmodSync(pointerPath(p), 0o666)
    expect(loadPointer(p).isLeft()).toBe(true)
  })
})

describe("the helper's version", () => {
  it("is in the text that is printed", () => {
    expect(helperVersionIn(helperText()).orNull()).toBe(HELPER_VERSION)
  })
  it("goes up when that text changes", () => {
    // When this fails, raise HELPER_VERSION and put the new hash here. An old helper can only be told by its number.
    const hash = createHash("sha256").update(helperText()).digest("hex")
    expect([HELPER_VERSION, hash]).toEqual([1, "d58ebfdf605423fe3447a4c633e000484435715d3454d957e23957f982e40d9a"])
  })
  it.each([
    ["no line", "exit 0"],
    ["no number", "# fleet-node-helper version x"],
    ["a zero", "# fleet-node-helper version 0"],
    ["more than a number", "# fleet-node-helper version 1 or so"],
    ["a line that only holds it", "echo '# fleet-node-helper version 1'"],
  ])("is not known with %s", (_, text) => {
    expect(helperVersionIn(`#!/bin/sh\n${text}\n`).isNone()).toBe(true)
  })
  it("is told only of a helper that can be trusted", () => {
    const root = fakeRoot("# fleet-node-helper version 4")
    const seen = () => helperVersion(root.tools).orNull()
    expect(seen()).toBe(4)
    expect(helperVersion({ ...root.tools, owner: root.tools.owner + 1 }).isNone()).toBe(true)
    expect(helperVersion({ ...root.tools, helper: root.at("libexec/none") }).isNone()).toBe(true)
    symlinkSync(root.tools.helper, root.at("libexec/link"))
    expect(helperVersion({ ...root.tools, helper: root.at("libexec/link") }).isNone()).toBe(true)
    chmodSync(root.tools.helper, 0o777)
    expect(seen()).toBeNull()
    // It is never run for this.
    expect(root.calls()).toBe("")
  })
  it("is not read from a file that is far too long", () => {
    const root = fakeRoot()
    program(root.tools.helper, `# fleet-node-helper version 4\n${"#".repeat(70_000)}`)
    expect(helperVersion(root.tools).isNone()).toBe(true)
  })
})

describe("fleet-node status", () => {
  it("names the actions that this version doesn't know", async () => {
    const p = joined(places(), "https://hub.example/")
    mkdirSync(p.config, { recursive: true })
    const actions = { "run-job": "allow", "paint-the-moon": "approve" }
    put(`${p.config}/policy.json`, JSON.stringify({ policyVersion: 1, actions, jobs: {} }))
    const { code, out } = await call(p, "status")
    expect([code, out]).toEqual([0, expect.stringContaining("allowed   run-job\nignored   paint-the-moon (")])
  })
})
