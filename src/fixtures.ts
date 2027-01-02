/**
 * Messages of every kind that a hub and a node send each other, as plain data. Both sides test with them, so both take the same
 * messages and sign the same bytes. Every host, id and hash here is made up.
 */
import type { Wire } from "functype"

import type {
  Batch,
  Change,
  Counts,
  HealState,
  HighAction,
  HistoryAnswer,
  Inventory,
  NodeInfo,
  Order,
  OrderResult,
  Sample,
  SessionRow,
  SyncAnswer,
  SyncRequest,
  WaitingOrder,
} from "./contract"

const AT = 1_798_000_000_000
const UNTIL = AT + 60 * 60_000
const BATCH = "5d0c7a1e-0f3b-4c52-8a94-b1e6d7f80213"
const NONCE = "a7".repeat(32)
const INTEGRITY = `sha512-${"Ab3+/".repeat(17)}Q==`
const idOf = (n: number): string => `0b8f5a52-6c1e-4d3a-9f27-${String(n).padStart(12, "0")}`
const base = { actionVersion: 1, issuedAt: AT, expiresAt: UNTIL } as const

/** One of each action that needs approval, as it waits for it. */
export const waitingOrders: { readonly [A in HighAction]: Extract<WaitingOrder, { readonly action: A }> } = {
  "os-update": { ...base, id: idOf(1), target: "box-a", action: "os-update", args: {} },
  reboot: { ...base, id: idOf(2), target: "box-b", action: "reboot", args: {} },
  "run-command": { ...base, id: idOf(3), target: "box-a", action: "run-command", args: { text: 'echo "é"\n\tid' } },
  "run-command-root": { ...base, id: idOf(4), target: "box-b", action: "run-command-root", args: { text: "id" } },
  "update-node": {
    ...{ ...base, id: idOf(5), target: "box-a", action: "update-node" },
    args: { version: "1.2.3-next.0", integrity: INTEGRITY },
  },
}
const approval = { batch: BATCH, at: AT + 5, passkey: "desk-key" }
/** One of each action, as a node gets it. */
export const orders: ReadonlyArray<Order> = [
  { ...base, id: idOf(6), target: "box-a", action: "refresh-reading", args: {} },
  { ...base, id: idOf(7), target: "box-a", action: "run-job", args: { job: "nightly-tests" } },
  ...Object.values(waitingOrders).map((o): Order => ({ ...o, approval })),
]

export type SignedBatch = {
  readonly name: string
  readonly batch: Batch
  /** What `batchBytes` must give for it, to the byte. Written out here, and never made from the batch. */
  readonly bytes: string
  /** The SHA-256 of those bytes, in base64url. */
  readonly challenge: string
}
const batchOf = (some: ReadonlyArray<WaitingOrder>): Batch => ({
  ...{ batchVersion: 2, id: BATCH, nonce: NONCE, expiresAt: AT + 10 * 60_000, orders: some },
})
const HEAD = `{"batchVersion":2,"id":"5d0c7a1e-0f3b-4c52-8a94-b1e6d7f80213","nonce":"a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7","expiresAt":1798000600000,"orders":[`
const TAIL = `"issuedAt":1798000000000,"expiresAt":1798003600000}`
const BYTES = {
  "os-update": `{"actionVersion":1,"id":"0b8f5a52-6c1e-4d3a-9f27-000000000001","target":"box-a","action":"os-update","args":{},${TAIL}`,
  reboot: `{"actionVersion":1,"id":"0b8f5a52-6c1e-4d3a-9f27-000000000002","target":"box-b","action":"reboot","args":{},${TAIL}`,
  "run-command": `{"actionVersion":1,"id":"0b8f5a52-6c1e-4d3a-9f27-000000000003","target":"box-a","action":"run-command","args":{"text":"echo \\"é\\"\\n\\tid"},${TAIL}`,
  "run-command-root": `{"actionVersion":1,"id":"0b8f5a52-6c1e-4d3a-9f27-000000000004","target":"box-b","action":"run-command-root","args":{"text":"id"},${TAIL}`,
  "update-node": `{"actionVersion":1,"id":"0b8f5a52-6c1e-4d3a-9f27-000000000005","target":"box-a","action":"update-node","args":{"version":"1.2.3-next.0","integrity":"sha512-Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Ab3+/Q=="},${TAIL}`,
} as const satisfies Readonly<Record<HighAction, string>>
/** A batch of each action, and one of all of them, which are not in the order that they are signed in. */
export const batches: ReadonlyArray<SignedBatch> = [
  {
    ...{ name: "os-update", batch: batchOf([waitingOrders["os-update"]]), bytes: `${HEAD}${BYTES["os-update"]}]}` },
    challenge: "JR8SosatHIhH9_Lh6KmmLh1z97vYlO1xGtU69OZDXH4",
  },
  {
    name: "reboot",
    batch: batchOf([waitingOrders.reboot]),
    bytes: `${HEAD}${BYTES.reboot}]}`,
    challenge: "rC3UfoFgzryi5xqg87k-9us-1orX-IACFMQDc_W9YiU",
  },
  {
    ...{
      name: "run-command",
      batch: batchOf([waitingOrders["run-command"]]),
      bytes: `${HEAD}${BYTES["run-command"]}]}`,
    },
    challenge: "hp4Ug2dDfXoR-4HA-TlmyaU8eJuy2Hz8QwcN0PC3Q9Y",
  },
  {
    ...{ name: "run-command-root", batch: batchOf([waitingOrders["run-command-root"]]) },
    ...{ bytes: `${HEAD}${BYTES["run-command-root"]}]}`, challenge: "5zy0HjVLYPW9vzv-gwzM3uZQYEOwOj7TUs8TX1JjM9I" },
  },
  {
    ...{
      name: "update-node",
      batch: batchOf([waitingOrders["update-node"]]),
      bytes: `${HEAD}${BYTES["update-node"]}]}`,
    },
    challenge: "t6ePYLnmo1yBpAYC8k6bPUvfrSS5T22EX-d27vDztkc",
  },
  {
    ...{ name: "all of them", batch: batchOf(Object.values(waitingOrders).toReversed()) },
    ...{
      bytes: `${HEAD}${Object.values(BYTES).join(",")}]}`,
      challenge: "029pI_5UAI3r72JPKPuJgzyfKNDA7obaJM4Z-_wPUj0",
    },
  },
]

/** One for each way that an order can end. */
export const results: ReadonlyArray<OrderResult> = [
  { id: idOf(7), state: "done", why: null, exitCode: 0, startedAt: AT, endedAt: AT + 5, tail: "ok\n" },
  { id: idOf(3), state: "failed", why: "it ended with 3", exitCode: 3, startedAt: AT, endedAt: AT + 5, tail: "" },
  { id: idOf(5), state: "refused", why: "denied here", exitCode: null, startedAt: null, endedAt: AT, tail: null },
]
/** What three nodes say of themselves: one that the launcher started, on trial, one that runs without it, and a later one. */
export const nodes: ReadonlyArray<NodeInfo> = [
  {
    ...{ programVersion: "1.2.3-next.0", contract: 1 },
    runtime: { node: "24.15.0", platform: "linux", arch: "x64" },
    ...{ helperVersion: 1, launcherVersion: 1 },
    capabilities: [
      "refresh-reading",
      "run-job",
      "os-update",
      "reboot",
      "run-command",
      "run-command-root",
      "update-node",
    ],
    update: { state: "trial", version: "1.2.3-next.0" },
  },
  {
    ...{ programVersion: "1.2.2", contract: 1 },
    runtime: { node: "24.15.0", platform: "darwin", arch: "arm64" },
    ...{ helperVersion: null, launcherVersion: null },
    ...{ capabilities: ["refresh-reading", "run-job", "reboot", "run-command", "run-command-root"], update: null },
  },
  {
    ...{ programVersion: "1.3.0", contract: 1 },
    runtime: { node: "24.15.0", platform: "linux", arch: "arm64" },
    ...{ helperVersion: 1, launcherVersion: 1, helperWanted: 2 },
    ...{ capabilities: ["refresh-reading", "run-job", "update-node"], update: null },
  },
]
export const syncRequests: ReadonlyArray<SyncRequest> = [
  { syncVersion: 1, reading: null, results: [] },
  {
    syncVersion: 1,
    reading: {
      ...{ hostReadingVersion: 1, host: "box-a", at: AT, guest: false },
      collector: { name: "made-up", version: "1.0.0", platform: "linux" },
      ...{ cpu: null, ram: { usedBytes: 1, totalBytes: 2 }, disk: null, gpu: null },
      missing: { cpu: "not read", disk: "not read", gpu: "not read" },
    },
    results,
  },
  ...nodes.map((node): SyncRequest => ({ syncVersion: 1, reading: null, results: [], node })),
]
export const syncAnswers: ReadonlyArray<SyncAnswer> = [
  { reading: "none", orders: [] },
  { reading: "kept", orders },
  { reading: "refused: it is too old", orders: [] },
]

const EPOCH = "7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27"
const SESSIONS_EPOCH = "3b9d1f62-84a7-4c05-b2de-6f10c9a8e743"
export type HistoryBytes = Wire<{
  readonly name: string
  /** The body as it is sent. Written out here, and never made from what is below. */
  readonly bytes: string
  readonly epoch: string
  /** Those of its samples that are good, without the keys that aren't known. The same goes for the others. */
  readonly samples: ReadonlyArray<Sample>
  readonly inventory: Inventory | null
  readonly heal: ReadonlyArray<HealState> | null
  /** Also null when the key is not there, as from a node of 0.3.0 or before. */
  readonly changes: ReadonlyArray<Change> | null
  /** The same, as from a node of 0.4.0 or before. */
  readonly counts: Counts | null
  /** Those of its rows that are good. Null from every node that was not told to tell them. */
  readonly sessions: { readonly epoch: string; readonly after: number; readonly rows: ReadonlyArray<SessionRow> } | null
}>
/** Bodies of `POST v1/history`, and what a hub must read in each. The first five are of nodes that don't tell their changes, and the first seven of nodes that don't tell their counts. */
export const historyRequests: ReadonlyArray<HistoryBytes> = [
  {
    name: "the first of a run",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[],"inventory":{"at":1798000000000,"osRelease":"Debian GNU/Linux 13 (trixie)","tools":[{"name":"node","version":"24.15.0"},{"name":"python3","version":"3.13.5+dfsg-2"},{"name":"tailscale","version":null}]},"heal":[{"name":"web-is-up","state":"ok","failures":0,"ranToday":0,"lastRanAt":null},{"name":"disk-has-room","state":"gave-up","failures":3,"ranToday":2,"lastRanAt":1797999000000}]}`,
    ...{ epoch: EPOCH, samples: [] },
    inventory: {
      ...{ at: AT, osRelease: "Debian GNU/Linux 13 (trixie)" },
      tools: [
        { name: "node", version: "24.15.0" },
        { name: "python3", version: "3.13.5+dfsg-2" },
        { name: "tailscale", version: null },
      ],
    },
    heal: [
      { name: "web-is-up", state: "ok", failures: 0, ranToday: 0, lastRanAt: null },
      { name: "disk-has-room", state: "gave-up", failures: 3, ranToday: 2, lastRanAt: AT - 1_000_000 },
    ],
    ...{ changes: null, counts: null, sessions: null },
  },
  {
    name: "two minutes",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[{"seq":1,"at":1798000000000,"cpu":12.5,"ram":40,"disk":71.3,"gpu":null,"vram":null},{"seq":2,"at":1798000060000,"cpu":0,"ram":100,"disk":71.3,"gpu":98.7,"vram":33.3}],"inventory":null,"heal":null}`,
    epoch: EPOCH,
    samples: [
      { seq: 1, at: AT, cpu: 12.5, ram: 40, disk: 71.3, gpu: null, vram: null },
      { seq: 2, at: AT + 60_000, cpu: 0, ram: 100, disk: 71.3, gpu: 98.7, vram: 33.3 },
    ],
    ...{ inventory: null, heal: null, changes: null, counts: null, sessions: null },
  },
  {
    name: "what the owner turned off, and no rules",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[],"inventory":{"at":1798000000000,"osRelease":null,"tools":null},"heal":[]}`,
    ...{ epoch: EPOCH, samples: [], inventory: { at: AT, osRelease: null, tools: null }, heal: [] },
    ...{ changes: null, counts: null, sessions: null },
  },
  {
    name: "a bad sample between two good ones",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[{"seq":3,"at":1798000120000,"cpu":1,"ram":null,"disk":null,"gpu":null,"vram":null},{"seq":4,"at":1798000180000,"cpu":101,"ram":null,"disk":null,"gpu":null,"vram":null},{"seq":5,"at":1798000240000,"cpu":2,"ram":null,"disk":null,"gpu":null,"vram":null}],"inventory":null,"heal":null}`,
    epoch: EPOCH,
    samples: [
      { seq: 3, at: AT + 120_000, cpu: 1, ram: null, disk: null, gpu: null, vram: null },
      { seq: 5, at: AT + 240_000, cpu: 2, ram: null, disk: null, gpu: null, vram: null },
    ],
    ...{ inventory: null, heal: null, changes: null, counts: null, sessions: null },
  },
  {
    name: "keys of a later version",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[{"seq":6,"at":1798000300000,"cpu":3,"ram":null,"disk":null,"gpu":null,"vram":null,"later":1}],"inventory":{"at":1798000000000,"osRelease":"macOS 26.1","tools":[{"name":"git","version":"2.51.0","later":1}],"later":1},"heal":[{"name":"web-is-up","state":"failing","failures":1,"ranToday":0,"lastRanAt":null,"later":1}],"later":1}`,
    epoch: EPOCH,
    samples: [{ seq: 6, at: AT + 300_000, cpu: 3, ram: null, disk: null, gpu: null, vram: null }],
    inventory: { at: AT, osRelease: "macOS 26.1", tools: [{ name: "git", version: "2.51.0" }] },
    heal: [{ name: "web-is-up", state: "failing", failures: 1, ranToday: 0, lastRanAt: null }],
    ...{ changes: null, counts: null, sessions: null },
  },
  {
    name: "each change that the hub is to hold",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[],"inventory":null,"heal":null,"changes":[{"at":1797990000000,"kind":"os","name":"release","value":"Debian GNU/Linux 13 (trixie)","there":true},{"at":1797990000000,"kind":"tool","name":"uv","value":null,"there":true},{"at":1797990000000,"kind":"tool","name":"bun","value":"1.3.0","there":true},{"at":1797995000000,"kind":"program","name":"fleet-node","value":"1.2.3","there":true},{"at":1798000000000,"kind":"tool","name":"bun","value":null,"there":false}]}`,
    ...{ epoch: EPOCH, samples: [], inventory: null, heal: null },
    changes: [
      { at: AT - 10_000_000, kind: "os", name: "release", value: "Debian GNU/Linux 13 (trixie)", there: true },
      { at: AT - 10_000_000, kind: "tool", name: "uv", value: null, there: true },
      { at: AT - 10_000_000, kind: "tool", name: "bun", value: "1.3.0", there: true },
      { at: AT - 5_000_000, kind: "program", name: "fleet-node", value: "1.2.3", there: true },
      { at: AT, kind: "tool", name: "bun", value: null, there: false },
    ],
    counts: null,
    sessions: null,
  },
  {
    name: "a minute, and no change",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[{"seq":7,"at":1798000360000,"cpu":4,"ram":null,"disk":null,"gpu":null,"vram":null}],"inventory":null,"heal":null,"changes":null}`,
    epoch: EPOCH,
    samples: [{ seq: 7, at: AT + 360_000, cpu: 4, ram: null, disk: null, gpu: null, vram: null }],
    ...{ inventory: null, heal: null, changes: null, counts: null, sessions: null },
  },
  {
    name: "how many there are, with no name",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[],"inventory":null,"heal":null,"changes":null,"counts":{"at":1798000000000,"rows":[{"kind":"agent-rule","agent":"claude","items":4,"total":null},{"kind":"agent-running","agent":"codex","items":1,"total":2},{"kind":"agent-sessions","agent":"claude","items":3,"total":41},{"kind":"repo","agent":null,"items":7,"total":null}]}}`,
    ...{ epoch: EPOCH, samples: [], inventory: null, heal: null, changes: null },
    counts: {
      at: AT,
      rows: [
        { kind: "agent-rule", agent: "claude", items: 4, total: null },
        { kind: "agent-running", agent: "codex", items: 1, total: 2 },
        { kind: "agent-sessions", agent: "claude", items: 3, total: 41 },
        { kind: "repo", agent: null, items: 7, total: null },
      ],
    },
    sessions: null,
  },
  {
    name: "nothing left to count",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[],"inventory":null,"heal":null,"changes":null,"counts":{"at":1798000000000,"rows":[]}}`,
    ...{
      epoch: EPOCH,
      samples: [],
      inventory: null,
      heal: null,
      changes: null,
      counts: { at: AT, rows: [] },
      sessions: null,
    },
  },
  {
    name: "a minute, and no count that differs",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[{"seq":8,"at":1798000420000,"cpu":5,"ram":null,"disk":null,"gpu":null,"vram":null}],"inventory":null,"heal":null,"changes":null,"counts":null}`,
    epoch: EPOCH,
    samples: [{ seq: 8, at: AT + 420_000, cpu: 5, ram: null, disk: null, gpu: null, vram: null }],
    ...{ inventory: null, heal: null, changes: null, counts: null, sessions: null },
  },
  {
    name: "two sessions, of which one is of a project that may be named",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[],"inventory":null,"heal":null,"changes":null,"counts":null,"sessions":{"epoch":"3b9d1f62-84a7-4c05-b2de-6f10c9a8e743","after":40,"rows":[{"seq":41,"agent":"claude","id":"0f0f0f0f-0000-4000-8000-00000000000c","startedAt":1798000000000,"lastAt":1798000360000,"last":"said","startedBy":"person","asked":3,"replies":12,"helpers":1,"tokens":[{"model":"model-a","input":120,"output":4500,"cacheRead":90000,"cacheWrite5m":0,"cacheWrite1h":800,"cacheWrite":0},{"model":null,"input":1,"output":2,"cacheRead":0,"cacheWrite5m":0,"cacheWrite1h":0,"cacheWrite":0}],"project":"shop"},{"seq":43,"agent":"codex","id":"0f0f0f0f-0000-4000-8000-00000000000d","startedAt":1798000000000,"lastAt":1798000000000,"last":null,"startedBy":null,"asked":0,"replies":null,"helpers":0,"tokens":[]}]}}`,
    ...{ epoch: EPOCH, samples: [], inventory: null, heal: null, changes: null, counts: null },
    sessions: {
      epoch: SESSIONS_EPOCH,
      after: 40,
      rows: [
        {
          ...{ seq: 41, agent: "claude", id: "0f0f0f0f-0000-4000-8000-00000000000c" },
          ...{ startedAt: AT, lastAt: AT + 360_000, last: "said", startedBy: "person" },
          ...{ asked: 3, replies: 12, helpers: 1 },
          tokens: [
            {
              ...{ model: "model-a", input: 120, output: 4500, cacheRead: 90_000 },
              ...{ cacheWrite5m: 0, cacheWrite1h: 800, cacheWrite: 0 },
            },
            { model: null, input: 1, output: 2, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0 },
          ],
          project: "shop",
        },
        {
          ...{ seq: 43, agent: "codex", id: "0f0f0f0f-0000-4000-8000-00000000000d" },
          ...{ startedAt: AT, lastAt: AT, last: null, startedBy: null },
          ...{ asked: 0, replies: null, helpers: 0, tokens: [] },
        },
      ],
    },
  },
  {
    name: "how far the hub is with the sessions",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[],"inventory":null,"heal":null,"changes":null,"counts":null,"sessions":{"epoch":"3b9d1f62-84a7-4c05-b2de-6f10c9a8e743","after":0,"rows":[]}}`,
    ...{ epoch: EPOCH, samples: [], inventory: null, heal: null, changes: null, counts: null },
    sessions: { epoch: SESSIONS_EPOCH, after: 0, rows: [] },
  },
  {
    name: "a session with the times of its helpers",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","samples":[],"inventory":null,"heal":null,"changes":null,"counts":null,"sessions":{"epoch":"3b9d1f62-84a7-4c05-b2de-6f10c9a8e743","after":43,"rows":[{"seq":44,"agent":"claude","id":"0f0f0f0f-0000-4000-8000-00000000000e","startedAt":1798000000000,"lastAt":1798000060000,"last":null,"startedBy":null,"asked":0,"replies":5,"helpers":2,"tokens":[{"model":"model-a","input":10,"output":700,"cacheRead":0,"cacheWrite5m":0,"cacheWrite1h":0,"cacheWrite":0}],"timesFrom":"helpers"}]}}`,
    ...{ epoch: EPOCH, samples: [], inventory: null, heal: null, changes: null, counts: null },
    sessions: {
      epoch: SESSIONS_EPOCH,
      after: 43,
      rows: [
        {
          ...{ seq: 44, agent: "claude", id: "0f0f0f0f-0000-4000-8000-00000000000e" },
          ...{ startedAt: AT, lastAt: AT + 60_000, last: null, startedBy: null },
          ...{ asked: 0, replies: 5, helpers: 2 },
          tokens: [
            {
              ...{ model: "model-a", input: 10, output: 700, cacheRead: 0 },
              ...{ cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0 },
            },
          ],
          timesFrom: "helpers",
        },
      ],
    },
  },
]
export type HistoryAnswerBytes = { readonly name: string; readonly bytes: string; readonly answer: HistoryAnswer }
export const historyAnswers: ReadonlyArray<HistoryAnswerBytes> = [
  {
    name: "nothing kept yet",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","upTo":0}`,
    answer: { historyVersion: 1, epoch: EPOCH, upTo: 0 },
  },
  {
    name: "two minutes kept",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","upTo":2}`,
    answer: { historyVersion: 1, epoch: EPOCH, upTo: 2 },
  },
  {
    name: "two minutes kept, and the changes too",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","upTo":2,"changes":"kept"}`,
    answer: { historyVersion: 1, epoch: EPOCH, upTo: 2, changes: "kept" },
  },
  {
    name: "two minutes kept, and the counts too",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","upTo":2,"counts":"kept"}`,
    answer: { historyVersion: 1, epoch: EPOCH, upTo: 2, counts: "kept" },
  },
  {
    name: "two minutes kept, and both of these",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","upTo":2,"changes":"kept","counts":"kept"}`,
    answer: { historyVersion: 1, epoch: EPOCH, upTo: 2, changes: "kept", counts: "kept" },
  },
  {
    name: "the sessions up to one that was sent",
    bytes: `{"historyVersion":1,"epoch":"7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27","upTo":2,"sessions":{"epoch":"3b9d1f62-84a7-4c05-b2de-6f10c9a8e743","upTo":43}}`,
    answer: { historyVersion: 1, epoch: EPOCH, upTo: 2, sessions: { epoch: SESSIONS_EPOCH, upTo: 43 } },
  },
]
