/**
 * Messages of every kind that a hub and a node send each other, as plain data. Both sides test with them, so both take the same
 * messages and sign the same bytes. Every host, id and hash here is made up.
 */
import type { Batch, HighAction, NodeInfo, Order, OrderResult, SyncAnswer, SyncRequest, WaitingOrder } from "./contract"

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
/** What two nodes say of themselves: one that the launcher started, on trial, and one that runs without it. */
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
