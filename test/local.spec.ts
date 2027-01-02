/** What the machine's owner turns on and off in `local.json`. */
import { chmodSync, existsSync, mkdirSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { isIndexed, loadLocal, localIn, localPath } from "../src/local"
import { places, put } from "./fixture"

const written = (text: string, mode = 0o600) => {
  const p = places()
  mkdirSync(p.config, { recursive: true, mode: 0o700 })
  put(localPath(p), text, mode)
  return p
}

describe("local.json", () => {
  it("has the sessions read only when it says so, and only among those that are counted", () => {
    const isOn = (more: object) => isIndexed(localIn({ localVersion: 1, ...more }).orThrow())
    expect([isOn({}), isOn({ sessionIndex: false }), isOn({ sessionIndex: true })]).toEqual([false, false, true])
    expect(isOn({ sessionIndex: true, inventory: false })).toBe(false)
    expect(isOn({ sessionIndex: true, agentSessions: false })).toBe(false)
    for (const no of ["yes", 1, null])
      expect(localIn({ localVersion: 1, sessionIndex: no }).swap().orThrow().message).toBe(
        "sessionIndex must be true or false",
      )
  })
  it("is not needed: then history, tools and inventory are on, and there are no rules", () => {
    const p = places()
    expect(loadLocal(p).orThrow()).toEqual({
      ...{
        history: true,
        tools: true,
        inventory: true,
        agentSetup: true,
        agentSessions: true,
        sessionIndex: false,
        tellSessions: false,
        projects: [],
        projectFaults: [],
        agentRunning: true,
        counts: true,
        toolDirs: [],
        toolDirFaults: [],
        repoDirs: [],
        repoDirFaults: [],
        heal: [],
        unknown: [],
      },
    })
    expect(existsSync(p.config)).toBe(false)
  })
  it("turns each of them off, and what it leaves out is on", () => {
    expect(loadLocal(written(`{"localVersion":1,"history":false}`)).orThrow()).toMatchObject({
      ...{
        history: false,
        tools: true,
        inventory: true,
        agentSetup: true,
        agentSessions: true,
        agentRunning: true,
        counts: true,
        repoDirs: [],
        repoDirFaults: [],
        heal: [],
      },
    })
    expect(localIn({ localVersion: 1, inventory: false }).orThrow()).toMatchObject({
      ...{ history: true, tools: true, inventory: false, unknown: [] },
    })
    expect(localIn({ localVersion: 1, tools: false, heal: [{ name: "x" }] }).orThrow()).toMatchObject({
      ...{ history: true, tools: false, heal: [{ name: "x" }] },
    })
  })
  it("names folders for the tools, and a bad one turns nothing else off", () => {
    const dirs = (toolDirs: unknown) => {
      const { toolDirs: good, toolDirFaults, ...rest } = localIn({ localVersion: 1, tools: true, toolDirs }).orThrow()
      expect(rest).toEqual({
        history: true,
        tools: true,
        inventory: true,
        agentSetup: true,
        agentSessions: true,
        sessionIndex: false,
        tellSessions: false,
        projects: [],
        projectFaults: [],
        agentRunning: true,
        counts: true,
        repoDirs: [],
        repoDirFaults: [],
        heal: [],
        unknown: [],
      })
      return [good, toolDirFaults]
    }
    const eight = Array.from({ length: 8 }, (_, i) => `/srv/tools-${i}`)
    expect(dirs(eight)).toEqual([eight, []])
    expect(dirs([])).toEqual([[], []])
    const no = "it is not a full path"
    expect(dirs(["/a", "~/b", 1, "/c:/d", "/e\u001b[2J", "", "/f"])).toEqual([
      ["/a", "/f"],
      [1, 2, 3, 4, 5].map((i) => `toolDirs[${i}]: ${no}`),
    ])
    for (const bad of [[...eight, "/one-more"], "/a", null, {}, 1])
      expect(dirs(bad)).toEqual([[], ["toolDirs: it is not a list of at most 8 folders"]])
  })
  it("may have keys that this version doesn't know, and only plain names are told", () => {
    const v = { localVersion: 1, later: 1, "\u001b[2J": 1, [`a${"b".repeat(63)}`]: 1 }
    const strange = "one that is no plain name"
    expect(localIn(v).orThrow().unknown).toEqual(["later", strange, strange])
  })
  it.each([
    ["no object", `[]`, "it is not a version 1 file"],
    ["null", `null`, "it is not a version 1 file"],
    ["another version", `{"localVersion":2}`, "it is not a version 1 file"],
    [
      "a history that is a word",
      `{"localVersion":1,"history":"no"}`,
      "history, tools and inventory must be true or false",
    ],
    ["tools that are null", `{"localVersion":1,"tools":null}`, "history, tools and inventory must be true or false"],
    [
      "an inventory that is a number",
      `{"localVersion":1,"inventory":0}`,
      "history, tools and inventory must be true or false",
    ],
    ["counts that are a number", `{"localVersion":1,"counts":0}`, "counts must be true or false"],
    ["rules that are no list", `{"localVersion":1,"heal":{}}`, "heal must be a list"],
  ])("is refused with %s", (_, text, why) => {
    expect(loadLocal(written(text)).fold(String, () => "")).toBe(`Error: local.json can't be used: ${why}`)
  })
  it("is refused when somebody else can write to it", () => {
    const p = written(`{"localVersion":1}`)
    chmodSync(localPath(p), 0o666)
    expect(loadLocal(p).fold(String, () => "")).toContain("others can write to it")
  })
})
