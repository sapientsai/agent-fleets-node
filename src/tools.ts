/** Which tools this machine has, where, and their versions. Nothing else that a tool prints leaves this file. */
import { spawn } from "node:child_process"
import { homedir, release } from "node:os"
import { delimiter } from "node:path"

import { List, Map, None, Option, Ref, Try } from "functype"

import { type Inventory, inventoryIn } from "./contract"
import { findTool, SYSTEM_DIRS, type ToolDir, toolDirs } from "./find"

/** Those that work by themselves on what a person asks for. */
export const AGENTS: ReadonlyArray<string> = ["claude", "codex", "gemini", "opencode", "aider"]
export const TOOLS: ReadonlyArray<string> = [
  ...["node", "npm", "pnpm", "bun", "deno", "git", "gh", "docker", "podman", "ollama"],
  ...AGENTS,
  ...["python3", "uv", "rustc", "tailscale"],
]
const LIMIT_MS = 3000
/** A version comes first in what a tool prints. */
const MOST_BYTES = 512
/** Two numbers at least, so that a year or a count is none. */
const VERSION = /\d+\.\d+[A-Za-z0-9.+-]*/
const LONGEST = 32

/** These stand for a tool that may not be there yet, and would get it from the network. To be asked is no reason for that. */
const GET_NOTHING = { MISE_NOT_FOUND_AUTO_INSTALL: "false", RUSTUP_AUTO_INSTALL: "0", COREPACK_ENABLE_NETWORK: "0" }

type Tool = { readonly name: string; readonly version: Option<string>; readonly path: string }
/** What one look found. Where each tool is stays on this machine, so it is apart from what a hub is told. */
export type Look = { readonly inventory: Inventory; readonly paths: Map<string, string> }
export const versionIn = (text: string): Option<string> =>
  Option(VERSION.exec(text)?.[0])
    // The end of a sentence is no part of it.
    .map((v) => v.replace(/[.+-]+$/, ""))
    .filter((v) => v.length <= LONGEST)

export const homeNow = (): string => process.env.HOME ?? homedir()
/** None when it didn't end with 0, or took too long. A name can be there without its tool. */
const ask = (
  name: string,
  path: string,
  dirs: ReadonlyArray<ToolDir>,
  stop: AbortSignal,
  limitMs: number,
): Promise<Option<Tool>> =>
  new Promise((done) => {
    const child = spawn(path, ["--version"], {
      ...{ cwd: "/", detached: true, stdio: ["ignore", "pipe", "ignore"] },
      // All of the folders, because a script asks `PATH` for what runs it.
      env: { PATH: dirs.map((d) => d.dir).join(delimiter), HOME: homeNow(), LANG: "C", ...GET_NOTHING },
    })
    const said = Ref(Buffer.alloc(0))
    const cut = AbortSignal.any([stop, AbortSignal.timeout(limitMs)])
    const giveUp = (): void => {
      // The whole group, or what it started would stay.
      Option(child.pid).forEach((pid) => void Try(() => process.kill(-pid, "SIGKILL")))
      done(None())
    }
    const end = (found: Option<Tool>): void => {
      cut.removeEventListener("abort", giveUp)
      done(found)
    }
    cut.addEventListener("abort", giveUp, { once: true })
    child.stdout.on("data", (b: Buffer) => {
      if (said.get().length < MOST_BYTES) said.set(Buffer.concat([said.get(), b]))
    })
    child.once("error", () => end(None()))
    child.once("close", (code) => {
      const text = said.get().subarray(0, MOST_BYTES).toString("utf8")
      end(Option(code === 0 ? { name, version: versionIn(text), path } : undefined))
    })
  })

/**
 * One tool after the other. None when something else began meanwhile: then it is done again later, from the start. `isOn` is what
 * the owner says of tools in `local.json`, and `more` are the folders that it names. `stop` also ends the one that is asked just then.
 */
export const takeInventory = async (
  at: number,
  isOn: boolean,
  mayGoOn: () => boolean,
  stop: AbortSignal,
  {
    names = TOOLS,
    limitMs = LIMIT_MS,
    more = [],
    system = SYSTEM_DIRS,
  }: {
    readonly names?: ReadonlyArray<string>
    readonly limitMs?: number
    readonly more?: ReadonlyArray<string>
    readonly system?: ReadonlyArray<string>
  } = {},
): Promise<Option<Look>> => {
  const dirs = isOn ? toolDirs(homeNow(), more, system) : []
  const lookAt = (name: string): Promise<Option<Tool>> =>
    findTool(name, dirs).foldAsync(
      () => Promise.resolve(None<Tool>()),
      (path) => ask(name, path, dirs, stop, limitMs),
    )
  const found = await names.reduce<Promise<List<Tool>>>(
    async (before, name) => {
      const soFar = await before
      return isOn && mayGoOn() ? soFar.concat((await lookAt(name)).toList()) : soFar
    },
    Promise.resolve(List<Tool>([])),
  )
  const about = (osRelease: Option<string>): Option<Inventory> =>
    inventoryIn({
      ...{ at, osRelease: osRelease.orNull() },
      tools: isOn ? found.map(({ name, version }) => ({ name, version: version.orNull() })).toArray() : null,
    }).toOption()
  const paths = Map(found.map(({ name, path }) => [name, path] as const).toArray())
  // One that the contract doesn't take is left out, and the rest is still told.
  return mayGoOn()
    ? about(Option(release()))
        .orElse(() => about(None()))
        .map((inventory) => ({ inventory, paths }))
    : None()
}
