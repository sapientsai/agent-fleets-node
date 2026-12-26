/**
 * Made-up messages, for the tests of any program that speaks this contract. Plain data: nothing here is worked out, so a program
 * that signs or reads differently fails against it.
 */
import type { Batch, Order, OrderResult, SyncAnswer, SyncRequest, WaitingOrder } from "./contract"

const AT = 1_798_000_000_000
const HOUR = 60 * 60_000
const times = { issuedAt: AT, expiresAt: AT + HOUR }
const id = (n: number): string => `00000000-0000-4000-8000-00000000000${n}`
const forBox = (n: number, target: string) => ({
  actionVersion: 1 as const,
  id: id(n),
  target,
  ...times,
})

/** One waiting order for each action that needs approval. */
export const waitingOrders = {
  "os-update": { ...forBox(1, "box-a"), action: "os-update", args: {} },
  reboot: { ...forBox(2, "box-b"), action: "reboot", args: {} },
  "run-command": {
    ...forBox(3, "box-a"),
    action: "run-command",
    args: { text: "ls -l\n\techo \"é\" '$HOME'" },
  },
  "run-command-root": {
    ...forBox(4, "box-c.lan"),
    action: "run-command-root",
    args: { text: "id" },
  },
} as const satisfies {
  readonly [A in WaitingOrder["action"]]: WaitingOrder & { readonly action: A }
}

const approval = { batch: id(9), at: AT + 1000, passkey: "made-up-key" }
/** One good order for each action, as a hub sends it. */
export const orders: ReadonlyArray<Order> = [
  { ...forBox(5, "box-a"), action: "refresh-reading", args: {} },
  { ...forBox(6, "box-a"), action: "run-job", args: { job: "nightly-tests" } },
  { ...waitingOrders["os-update"], approval },
  { ...waitingOrders.reboot, approval },
  { ...waitingOrders["run-command"], approval },
  { ...waitingOrders["run-command-root"], approval },
]

export type SignedBatch = {
  readonly name: string
  readonly batch: Batch
  /** What `batchBytes` must give, as UTF-8 text. */
  readonly bytes: string
  /** What `batchChallenge` must give. */
  readonly challenge: string
}
const NONCE = "ab".repeat(32)
export const batches: ReadonlyArray<SignedBatch> = [
  {
    name: "one order",
    batch: {
      batchVersion: 1,
      id: id(8),
      nonce: NONCE,
      expiresAt: AT + 600_000,
      orders: [waitingOrders.reboot],
    },
    bytes: `{"batchVersion":1,"id":"00000000-0000-4000-8000-000000000008","nonce":"${NONCE}","expiresAt":1798000600000,"orders":[{"actionVersion":1,"id":"00000000-0000-4000-8000-000000000002","target":"box-b","action":"reboot","args":{},"issuedAt":1798000000000,"expiresAt":1798003600000}]}`,
    challenge: "_z1SFqlBCmuaIAdwZ_yPXpR8lGKL8Gbrz44pPBqdvkc",
  },
  {
    name: "every action, and not in the order of their ids",
    batch: {
      ...{ batchVersion: 1, id: id(9), nonce: NONCE, expiresAt: AT + 600_000 },
      orders: [
        waitingOrders["run-command-root"],
        waitingOrders["os-update"],
        waitingOrders["run-command"],
        waitingOrders.reboot,
      ],
    },
    bytes: `{"batchVersion":1,"id":"00000000-0000-4000-8000-000000000009","nonce":"${NONCE}","expiresAt":1798000600000,"orders":[{"actionVersion":1,"id":"00000000-0000-4000-8000-000000000001","target":"box-a","action":"os-update","args":{},"issuedAt":1798000000000,"expiresAt":1798003600000},{"actionVersion":1,"id":"00000000-0000-4000-8000-000000000002","target":"box-b","action":"reboot","args":{},"issuedAt":1798000000000,"expiresAt":1798003600000},{"actionVersion":1,"id":"00000000-0000-4000-8000-000000000003","target":"box-a","action":"run-command","args":{"text":"ls -l\\n\\techo \\"é\\" '$HOME'"},"issuedAt":1798000000000,"expiresAt":1798003600000},{"actionVersion":1,"id":"00000000-0000-4000-8000-000000000004","target":"box-c.lan","action":"run-command-root","args":{"text":"id"},"issuedAt":1798000000000,"expiresAt":1798003600000}]}`,
    challenge: "qhBb2aaCh4XZATEqV8IpYX_8Iy9nEKWeLLFlWrR9s7E",
  },
]

/** One good result for each way that an order can end. */
export const results: ReadonlyArray<OrderResult> = [
  {
    id: id(5),
    state: "done",
    why: null,
    exitCode: null,
    startedAt: AT,
    endedAt: AT + 500,
    tail: null,
  },
  {
    id: id(6),
    state: "failed",
    why: "it ended with 3",
    exitCode: 3,
    startedAt: AT,
    endedAt: AT + 900,
    tail: "no\n",
  },
  {
    ...{ id: id(3), state: "refused", why: "the policy denies run-command" },
    ...{ exitCode: null, startedAt: null, endedAt: AT, tail: null },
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
]
export const syncAnswers: ReadonlyArray<SyncAnswer> = [
  { reading: "none", orders: [] },
  { reading: "kept", orders },
  { reading: "refused: it is too old", orders: [] },
]
