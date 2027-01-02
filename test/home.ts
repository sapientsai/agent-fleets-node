/** A node with a made-up home that has files of the agent programs. */
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

import { None } from "functype"
import { vi } from "vitest"

import { readItems } from "../src/facts"
import type { Places } from "../src/files"
import { localPath } from "../src/local"
import { type Limits, openNode } from "../src/node"
import type { ProcessSource } from "../src/running"
import { fakeHub, HOLDS, joined, noProcesses, PATIENT, places, put, reading, tempHome, writePolicy } from "./fixture"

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
  writePolicy(p, { long: HOLDS })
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
/** The look at the operating system is done. It goes on beside those at the agent programs. */
export const hasSystem = (p: Places): boolean => readItems(p).exists((all) => all.some((i) => i.kind === "os"))
export const someSyncs = async (n: { readonly sync: () => Promise<void> }) => {
  for (const _ of [1, 2, 3, 4]) {
    await n.sync()
    await wait(40)
  }
}
/**
 * Syncs until it holds. Each wait for the next sync is longer than the one before: a sync cuts off what is still being told of the
 * sessions, so a slow hub would never hear all of them.
 */
export const until = async (n: { readonly sync: () => Promise<void> }, holds: () => unknown) => {
  const end = Date.now() + PATIENT.timeout
  for (let timeout = 50; ; timeout = Math.min(timeout * 1.5, 5000)) {
    await n.sync()
    try {
      await vi.waitFor(holds, { timeout, interval: 20 })
      return
    } catch (e) {
      if (Date.now() > end) throw e
    }
  }
}
