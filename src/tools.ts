/** Which tools this machine has, and their versions. Nothing else that a tool prints leaves this file. */
import { spawn } from "node:child_process"
import { homedir, release } from "node:os"

import { List, None, Option, Ref, Try, type Wire } from "functype"

import { type Inventory, inventoryIn } from "./contract"

export const TOOLS = [
  ...[
    "node",
    "npm",
    "pnpm",
    "bun",
    "deno",
    "git",
    "gh",
    "docker",
    "podman",
    "ollama",
    "claude",
    "codex",
    "python3",
    "uv",
  ],
  ...["rustc", "tailscale"],
]
const LIMIT_MS = 3000
/** A version comes first in what a tool prints. */
const MOST_BYTES = 512
/** Two numbers at least, so that a year or a count is none. */
const VERSION = /\d+\.\d+[A-Za-z0-9.+-]*/
const LONGEST = 32

type Tool = Wire<{ readonly name: string; readonly version: string | null }>
export const versionIn = (text: string): Option<string> =>
  Option(VERSION.exec(text)?.[0])
    // The end of a sentence is no part of it.
    .map((v) => v.replace(/[.+-]+$/, ""))
    .filter((v) => v.length <= LONGEST)

/** None when it isn't there, didn't end with 0, or took too long. A name can be there without its tool. */
const lookAt = (name: string, stop: AbortSignal, limitMs: number): Promise<Option<Tool>> =>
  new Promise((done) => {
    const { PATH, HOME = homedir() } = process.env
    const child = spawn(name, ["--version"], {
      ...{ cwd: "/", detached: true, stdio: ["ignore", "pipe", "ignore"] },
      env: {
        ...Option(PATH)
          .map((path) => ({ PATH: path }))
          .orUndefined(),
        HOME,
        LANG: "C",
      },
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
      end(Option(code === 0 ? { name, version: versionIn(text).orNull() } : undefined))
    })
  })

/**
 * One tool after the other. None when something else began meanwhile: then it is done again later, from the start. `isOn` is what
 * the owner says of tools in `local.json`. `stop` also ends the one that is asked just then.
 */
export const takeInventory = async (
  at: number,
  isOn: boolean,
  mayGoOn: () => boolean,
  stop: AbortSignal,
  { names = TOOLS, limitMs = LIMIT_MS }: { readonly names?: ReadonlyArray<string>; readonly limitMs?: number } = {},
): Promise<Option<Inventory>> => {
  const found = await names.reduce<Promise<List<Tool>>>(
    async (before, name) => {
      const soFar = await before
      return isOn && mayGoOn() ? soFar.concat((await lookAt(name, stop, limitMs)).toList()) : soFar
    },
    Promise.resolve(List<Tool>([])),
  )
  const about = (osRelease: Option<string>): Option<Inventory> =>
    inventoryIn({ at, osRelease: osRelease.orNull(), tools: isOn ? found.toArray() : null }).toOption()
  // One that the contract doesn't take is left out, and the rest is still told.
  return mayGoOn() ? about(Option(release())).orElse(() => about(None())) : None()
}
