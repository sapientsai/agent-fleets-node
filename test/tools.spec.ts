/** The tools of a machine, from made-up programs in a folder of their own. No test runs a real one. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

import { afterEach, describe, expect, it, vi } from "vitest"

import { inventoryIn } from "../src/contract"
import { takeInventory, TOOLS, versionIn } from "../src/tools"
import { holding, PATIENT, program, tempHome, textOf } from "./fixture"

afterEach(() => void vi.unstubAllEnvs())
const never = new AbortController().signal
/** Only these are on the PATH, besides what `sh` itself needs. */
const machine = (tools: Readonly<Record<string, string>>) => {
  const dir = tempHome()
  for (const [name, text] of Object.entries(tools)) program(join(dir, name), text)
  vi.stubEnv("PATH", dir)
  vi.stubEnv("HOME", dir)
  return dir
}
/** With none of the folders that every machine may have. */
const lookOf = async (more: ReadonlyArray<string> = [], limitMs = 2000) =>
  (await takeInventory(1, true, () => true, never, { limitMs, more, system: [] })).orThrow()
const toolsOf = async (limitMs = 2000) => (await lookOf([], limitMs)).inventory.tools

describe("the version in what a tool prints", () => {
  it.each([
    ["v24.20.0\n", "24.20.0"],
    ["git version 2.43.0", "2.43.0"],
    ["Docker version 27.3.1, build ce12230", "27.3.1"],
    ["gh version 2.63.2 (2026-12-05)\nhttps://hub.example/v9.9.9", "2.63.2"],
    ["1.106.6\n  long version: 1.106.6-1-t30c5", "1.106.6"],
    ["5.0.1-rc.1+build.7 x", "5.0.1-rc.1+build.7"],
    ["It is 3.12.", "3.12"],
    ["made in 2026, 3 of them", null],
    ["", null],
    [`1.${"2".repeat(40)}`, null],
  ])("%j", (text, version) => {
    expect(versionIn(text).orNull()).toBe(version)
  })
})
describe("the tools", () => {
  it("are a fixed list of plain names, which the contract takes", () => {
    expect(TOOLS).toEqual([
      ...["node", "npm", "pnpm", "bun", "deno", "git", "gh", "docker", "podman", "ollama"],
      ...["claude", "codex", "gemini", "opencode", "aider"],
      ...["python3", "uv", "rustc", "tailscale"],
    ])
    const tools = TOOLS.map((name) => ({ name, version: null }))
    expect(inventoryIn({ at: 1, osRelease: null, tools }).isRight()).toBe(true)
  })
  it("are told by name and version, and one that isn't there is left out", async () => {
    machine({ git: "echo git version 2.43.0", node: "echo v24.20.0", other: "echo 1.0.0" })
    expect(await toolsOf()).toEqual([
      { name: "node", version: "24.20.0" },
      { name: "git", version: "2.43.0" },
    ])
  })
  it("are left out when they don't end with 0, as the name of a tool that WSL has only a hint for", async () => {
    const hint = "echo The command could not be found in this WSL 2 distro, see 1.2.3; exit 1"
    machine({ docker: hint, podman: "echo 4.5.6; kill -9 $$", uv: "exit 0" })
    expect(await toolsOf()).toEqual([{ name: "uv", version: null }])
  })
  it("tell nothing that they print but the version, and only from the first 512 bytes", async () => {
    const long = `i=0; while [ $i -lt 60 ]; do echo "secret-path"; i=$((i+1)); done; echo 1.2.3`
    machine({ gh: long, git: "echo /srv/someone git 2.43.0 secret; echo 9.9.9 >&2" })
    expect(await toolsOf()).toEqual([
      { name: "git", version: "2.43.0" },
      { name: "gh", version: null },
    ])
  })
  it("get only a PATH, a HOME, a plain language and a no to the network, start in /, and are asked for nothing but the version", async () => {
    vi.stubEnv("MADE_UP_SECRET", "x")
    const dir = machine({ node: `/usr/bin/env >"$HOME/env"; echo "$PWD $*" >"$HOME/how"; echo 1.0` })
    await toolsOf()
    const names = textOf(join(dir, "env"))
      .split("\n")
      .map((l) => l.split("=")[0])
      // These three are the shell's own.
      .filter((n) => n !== "" && !["PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"].includes(n!))
    // The last three keep a shim from getting a tool from the network, only because it was asked for its version.
    expect(names.toSorted()).toEqual([
      "COREPACK_ENABLE_NETWORK",
      "HOME",
      "LANG",
      "MISE_NOT_FOUND_AUTO_INSTALL",
      "PATH",
      "RUSTUP_AUTO_INSTALL",
    ])
    expect(textOf(join(dir, "env"))).toMatch(/^MISE_NOT_FOUND_AUTO_INSTALL=false$/m)
    expect(textOf(join(dir, "env"))).toMatch(/^RUSTUP_AUTO_INSTALL=0$/m)
    expect(textOf(join(dir, "env"))).toMatch(/^COREPACK_ENABLE_NETWORK=0$/m)
    expect(textOf(join(dir, "how"))).toBe("/ --version\n")
  })
  it("are given up at the time limit, with all that they started", async () => {
    const held = holding()
    const dir = machine({ node: `(${held.sh}; echo x >"$HOME/late") & /bin/sleep 180`, npm: "echo 11.0.0" })
    expect(await toolsOf(3000)).toEqual([{ name: "npm", version: "11.0.0" }])
    held.letGo()
    // Time enough for what should have been ended.
    await wait(300)
    expect(existsSync(join(dir, "late"))).toBe(false)
  })
  it("are not asked when the owner turned them off", async () => {
    const dir = machine({ node: `echo x >"$HOME/ran"` })
    const has = (await takeInventory(7, false, () => true, never)).orThrow().inventory
    expect(has).toEqual({ at: 7, osRelease: expect.any(String), tools: null })
    expect(existsSync(join(dir, "ran"))).toBe(false)
  })
  it("are asked one by one, and no more once something else begins", async () => {
    const dir = machine({ node: `echo x >"$HOME/begun"; echo 1.0`, npm: `echo x >"$HOME/next"` })
    const mayGoOn = (): boolean => !existsSync(join(dir, "begun"))
    expect((await takeInventory(1, true, mayGoOn, never)).isNone()).toBe(true)
    expect(existsSync(join(dir, "next"))).toBe(false)
  })
  it("end at once with the node", async () => {
    const dir = machine({ node: `echo x >"$HOME/begun"; /bin/sleep 180` })
    const stop = new AbortController()
    const taken = takeInventory(1, true, () => !stop.signal.aborted, stop.signal, { limitMs: 180_000 })
    await vi.waitFor(() => expect(existsSync(join(dir, "begun"))).toBe(true), PATIENT)
    stop.abort()
    expect((await taken).isNone()).toBe(true)
  })
  it("may be none at all, and with no PATH either", async () => {
    vi.stubEnv("PATH", undefined)
    expect(
      (await takeInventory(1, true, () => true, never, { names: ["made-up-tool"] })).orThrow().inventory.tools,
    ).toEqual([])
  })
})
