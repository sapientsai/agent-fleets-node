/** A made-up hub on loopback, and a node's folders, for the tests of `src`. */
import { randomUUID } from "node:crypto"
import { type ChildProcess, spawn, type SpawnOptions } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { HostReading } from "fleet-collector"
import { afterAll, vi } from "vitest"

import { nodeCommand } from "../src/command"
import { saveConfig } from "../src/config"
import {
  type HistoryRequest,
  type Order,
  type OrderResult,
  type Sample,
  type SessionRow,
  sessionRowIn,
  sessionsIn,
} from "../src/contract"
import { type Places, placesIn } from "../src/files"
import type { RootTools } from "../src/root"
import type { ProcessSource } from "../src/running"

const undo: Array<() => void> = []
afterAll(() => undo.splice(0).forEach((f) => f()))

export const CREDENTIAL = "c4".repeat(32)
export const TOKEN = "7a".repeat(32)
export const HOST_NAME = "box-a"
export const NODE = process.execPath

/** For a wait that ends as soon as it sees what it waits for. A long one costs nothing, and a short one fails on a slow machine. */
export const PATIENT = { timeout: 30_000 }

export const tempHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-node-test-"))
  undo.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}
/** No test looks at what the agent programs of this machine's own user are set up with. */
process.env.HOME = tempHome()
export const places = (): Places => placesIn(tempHome())
export const put = (path: string, text: string, mode = 0o600): void => writeFileSync(path, text, { mode })
type JobFile = { readonly command: ReadonlyArray<string>; readonly cwd: string; readonly timeoutSec: number }
/**
 * Starts a launcher in a group of its own. `endAll` ends it with every program that it started, also when what should have ended
 * them is broken, so that a test that fails leaves nothing behind.
 */
export const spawnGroup = (args: ReadonlyArray<string>, options: SpawnOptions) => {
  const child: ChildProcess = spawn(NODE, [...args], { ...options, detached: true })
  const endAll = (): void => {
    try {
      process.kill(-child.pid!, "SIGKILL")
    } catch {
      // All of them have ended.
    }
  }
  return { child, endAll }
}
/** A program that stays, and ends with its launcher as the real one does. In braces, so that it can follow an `if`. */
export const HANGS = `{ process.on("disconnect", () => process.exit(0)); setInterval(() => {}, 1000) }`
/** A job that runs this script with Node. */
export const script = (code: string, timeoutSec = 20): JobFile => ({
  command: [NODE, "-e", code],
  cwd: "/",
  timeoutSec,
})
/** A job that somebody must end. By itself it is there for longer than a test may take, and so is its time limit. */
export const HOLDS = script("setTimeout(() => {}, 180_000)", 180)
/** Something that goes on until `letGo`, however long that takes. `sh` is a line of shell that does, and `js` the same for Node. */
export const holding = () => {
  const file = join(tempHome(), "held")
  put(file, "")
  return {
    sh: `while [ -e '${file}' ]; do sleep 0.02; done`,
    js: `{ const held = setInterval(() => require("fs").existsSync(${JSON.stringify(file)}) || clearInterval(held), 20) }`,
    letGo: () => rmSync(file),
  }
}
export const writePolicy = (p: Places, jobs: Readonly<Record<string, JobFile>> = {}, word = "allow"): void => {
  mkdirSync(p.config, { recursive: true, mode: 0o700 })
  const actions = { "refresh-reading": word, "run-job": word }
  put(join(p.config, "policy.json"), JSON.stringify({ policyVersion: 1, actions, jobs }))
}
export const auditOf = (p: Places): ReadonlyArray<Readonly<Record<string, unknown>>> =>
  readFileSync(join(p.state, "audit.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Readonly<Record<string, unknown>>)
export const events = (p: Places): ReadonlyArray<unknown> => auditOf(p).map((l) => l.event)

const HOUR = 60 * 60_000
const base = (more: object) => {
  const at = Date.now()
  return { ...{ actionVersion: 1, id: randomUUID(), target: HOST_NAME, issuedAt: at, expiresAt: at + HOUR }, ...more }
}
export const refresh = (more: object = {}): Order => base({ action: "refresh-reading", args: {}, ...more }) as Order
export const jobOrder = (job: string, more: object = {}): Order =>
  base({ action: "run-job", args: { job }, ...more }) as Order

const APPROVAL = { batch: "5d1f0a52-6c1e-4d3a-9f27-000000000001", at: 1, passkey: "made-up-key" }
/** An order that a person approved. */
export const high = (action: string, more: object = {}): Order =>
  base({ action, args: {}, approval: APPROVAL, ...more }) as Order
export const command = (text: string, more: object = {}): Order => high("run-command", { args: { text }, ...more })
export const rootCommand = (text: string, more: object = {}): Order =>
  high("run-command-root", { args: { text }, ...more })
export const approveAll = (p: Places, jobs: Readonly<Record<string, JobFile>> = {}, word = "approve"): void => {
  mkdirSync(p.config, { recursive: true, mode: 0o700 })
  const lows = { "refresh-reading": "allow", "run-job": "allow" }
  const highs = Object.fromEntries(
    ["os-update", "reboot", "run-command", "run-command-root", "update-node"].map((a) => [a, word]),
  )
  put(join(p.config, "policy.json"), JSON.stringify({ policyVersion: 1, actions: { ...lows, ...highs }, jobs }))
}
export const program = (path: string, text: string): void => {
  put(path, `#!/bin/sh\n${text}\n`)
  chmodSync(path, 0o755)
}
export const textOf = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "")
/**
 * A `sudo` and a helper of our own, that this very user owns. This `sudo` makes nobody root: it writes down what it was asked, and
 * runs the helper as it is. No test ever calls the real ones.
 */
export const fakeRoot = (helper = "exit 0") => {
  const dir = tempHome()
  const at = (name: string): string => join(dir, name)
  mkdirSync(at("libexec"), { mode: 0o755 })
  const calls = at("calls")
  program(
    at("sudo"),
    `echo "$*" >>'${calls}'\nshift\nif [ "$1" = -l ]; then [ ! -e '${at("no")}' ]; exit; fi\nexec "$@"`,
  )
  program(at("libexec/helper"), helper)
  program(at("systemctl"), `cat '${at("unit")}' 2>/dev/null || echo inactive`)
  put(at("apt-get"), "")
  const tools: RootTools = {
    ...{ sudo: at("sudo"), helper: at("libexec/helper"), owner: process.getuid!(), systemctl: at("systemctl") },
    ...{ systemd: dir, apt: at("apt-get") },
  }
  /** The verbs that ran, and not those that were only asked about. */
  const ran = (): ReadonlyArray<string> =>
    textOf(calls)
      .split("\n")
      .filter((l) => l !== "" && !l.includes(" -l "))
      .map((l) => l.split(" ").slice(2).join(" "))
  return { dir, at, tools, ran, calls: () => textOf(calls) }
}

/** A machine on which nothing runs, or a test would look at the real one. */
export const noProcesses = (): Partial<ProcessSource> => ({ platform: "linux", proc: tempHome() })
export const reading = (host: string): HostReading => ({
  ...{ hostReadingVersion: 1, host, at: Date.now(), guest: false },
  collector: { name: "made-up", version: "1.0.0", platform: "linux" },
  ...{ cpu: null, ram: { usedBytes: 1, totalBytes: 2 }, disk: null, gpu: null },
  missing: { cpu: "not read", disk: "not read", gpu: "not read" },
})

type Seen = {
  readonly path: string
  readonly auth: string | undefined
  readonly body: { readonly node?: unknown; readonly reading: unknown; readonly results: ReadonlyArray<OrderResult> }
}
export type FakeHub = {
  readonly url: string
  readonly seen: Array<Seen>
  /** What waits. Each is sent until its result comes, as the real one does. */
  readonly orders: Array<unknown>
  readonly results: Array<OrderResult>
  /** Answers in place of the hub, while it is set. */
  answer: ((req: IncomingMessage, res: ServerResponse) => void) | null
  /** Each request of a history. They are not in `seen`. */
  readonly histories: Array<HistoryRequest>
  /** For each epoch, how far this hub is. */
  readonly keptUpTo: Map<string, number>
  /** False for a hub of before, which passes over the changes and says nothing of them. */
  takesChanges: boolean
  /** The same for the counts. */
  takesCounts: boolean
  /** The same for the sessions. */
  takesSessions: boolean
  /** For each epoch of the sessions, how far it is, and for each session the row that it holds, by agent and id. */
  readonly sessionsUpTo: Map<string, number>
  readonly sessionRows: Map<string, SessionRow>
  /** What it says to one in place of that, while it is set: a status, an answer, or nothing at all with null. */
  onHistory: ((r: HistoryRequest) => unknown) | null
  readonly close: () => void
}
/** What was told but for how many there are, which `counts.spec.ts` looks at. */
export const besidesCounts = (hub: FakeHub): string =>
  JSON.stringify([hub.histories.map(({ counts: _, ...rest }) => rest), hub.seen])
const tellHistory = (hub: FakeHub, r: HistoryRequest, res: ServerResponse): void => {
  hub.histories.push(r)
  if (hub.onHistory === null) {
    const last = r.samples.at(-1) as Sample | undefined
    const upTo = Math.max(hub.keptUpTo.get(r.epoch) ?? 0, last?.seq ?? 0)
    hub.keptUpTo.set(r.epoch, upTo)
    const told = hub.takesSessions ? sessionsIn(r.sessions).toOption().orNull() : null
    // The rule for a hub: when the node goes on after more than is held here, take none, and say what is held.
    const held = hub.sessionsUpTo.get(told?.epoch ?? "") ?? 0
    const rows = (told?.after ?? 0) > held ? [] : (told?.rows ?? [])
    for (const row of rows) {
      const good = sessionRowIn(row).orThrow()
      hub.sessionRows.set(`${good.agent}/${good.id}`, good)
    }
    const seq = Math.max(held, (rows.at(-1) as SessionRow | undefined)?.seq ?? 0)
    if (told !== null) hub.sessionsUpTo.set(told.epoch, seq)
    const kept = {
      ...(told === null ? {} : { sessions: { epoch: told.epoch, upTo: seq } }),
      ...(hub.takesChanges && Array.isArray(r.changes) ? { changes: "kept" } : {}),
      ...(hub.takesCounts && (r.counts ?? null) !== null ? { counts: "kept" } : {}),
    }
    res.end(JSON.stringify({ historyVersion: 1, epoch: r.epoch, upTo, ...kept }))
    return
  }
  const said = hub.onHistory(r)
  if (typeof said === "number") res.writeHead(said).end()
  else if (said !== null) res.end(JSON.stringify(said))
}
export const fakeHub = async (): Promise<FakeHub> => {
  const server = createServer((req, res) => {
    const parts: Array<Buffer> = []
    req.on("data", (b: Buffer) => parts.push(b))
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as Seen["body"]
      if (req.url === "/v1/history") return tellHistory(hub, body as unknown as HistoryRequest, res)
      hub.seen.push({ path: req.url ?? "", auth: req.headers.authorization, body })
      if (hub.answer !== null) return hub.answer(req, res)
      if (req.url === "/v1/join") return res.end(JSON.stringify({ credential: CREDENTIAL }))
      hub.results.push(...body.results)
      const waiting = hub.orders.filter((o) => !hub.results.some((r) => r.id === (o as { id?: unknown } | null)?.id))
      return res.end(JSON.stringify({ reading: body.reading === null ? "none" : "kept", orders: waiting }))
    })
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const close = (): void => {
    server.closeAllConnections()
    server.close()
  }
  undo.push(close)
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const hub: FakeHub = {
    url,
    seen: [],
    orders: [],
    results: [],
    answer: null,
    ...{
      histories: [],
      keptUpTo: new Map(),
      takesChanges: true,
      takesCounts: true,
      takesSessions: true,
      onHistory: null,
    },
    ...{ sessionsUpTo: new Map(), sessionRows: new Map() },
    close,
  }
  return hub
}
export const joined = (p: Places, hub: string): Places => {
  saveConfig(p, { hub, host: HOST_NAME, credential: CREDENTIAL }).orThrow()
  // No test asks the real tools of this machine.
  put(join(p.config, "local.json"), `{"localVersion":1,"tools":false}`)
  return p
}

/** `fleet-node` with these words, and what it said on stdout and on stderr. No process of this machine is looked at. */
export const call = (p: Places, ...argv: ReadonlyArray<string>) => callWith(noProcesses(), p, ...argv)
export const callWith = async (processes: Partial<ProcessSource>, p: Places, ...argv: ReadonlyArray<string>) => {
  const said: Array<string> = []
  const noted: Array<unknown> = []
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((t) => noted.push(t) > 0)
  const spies = (["log", "error", "warn", "info"] as const).map((k) =>
    vi.spyOn(console, k).mockImplementation((...t) => void noted.push(...t)),
  )
  try {
    const code = await nodeCommand(argv, p, (t) => said.push(t), undefined, processes)
    return { code, out: said.join("\n"), err: noted.join("\n") }
  } finally {
    ;[spy, ...spies].forEach((s) => s.mockRestore())
  }
}
