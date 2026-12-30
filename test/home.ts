/** A node with a made-up home that has files of the agent programs. */
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

import { None } from "functype"
import { vi } from "vitest"

import { localPath } from "../src/local"
import { type Limits, openNode } from "../src/node"
import type { ProcessSource } from "../src/running"
import { fakeHub, joined, noProcesses, places, put, reading, script, tempHome, writePolicy } from "./fixture"

export type Files = Readonly<Record<string, string>>
export const write = (home: string, files: Files): string => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, name)), { recursive: true })
    writeFileSync(join(home, name), text)
  }
  return home
}
export const homeWith = (files: Files): string => write(tempHome(), files)
export const node = async (
  files: Files,
  more: object = {},
  launcher = None<number>(),
  processes?: Partial<ProcessSource>,
) => {
  const hub = await fakeHub()
  const p = joined(places(), hub.url)
  const home = homeWith(files)
  vi.stubEnv("HOME", home)
  writePolicy(p, { long: script("setTimeout(() => {}, 20_000)") })
  const settings = (local: object) => put(localPath(p), JSON.stringify({ localVersion: 1, tools: false, ...local }))
  settings(more)
  const read = (host: string) => Promise.resolve(reading(host))
  const open = (limits: Partial<Limits> = {}) =>
    openNode({
      ...{ places: p, read, launcher, systemDirs: [], processes: processes ?? noProcesses() },
      limits: { tellMs: 0, firstLookMs: 0, clonesMs: 0, ...limits },
    })
  return { hub, p, home, open, settings }
}
export const someSyncs = async (n: { readonly sync: () => Promise<void> }) => {
  for (const _ of [1, 2, 3, 4]) {
    await n.sync()
    await wait(40)
  }
}
export const until = async (n: { readonly sync: () => Promise<void> }, holds: () => void) =>
  vi.waitFor(async () => {
    await n.sync()
    holds()
  }, 4000)
