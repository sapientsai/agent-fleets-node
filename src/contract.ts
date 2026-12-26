/**
 * What a hub and a node say to each other, version 1. Both sides check with this file, and neither trusts what it was sent.
 * Pure.
 *
 * - A message is taken whole or refused whole. A refusal never repeats what is in it.
 * - `SyncRequest` and `SyncAnswer` are envelopes. What they carry is `unknown` until it is checked by itself, so that one bad
 *   reading, result or order can't hold up the others.
 * - Whether an order is for this machine, still in time and allowed is for the node to say, not for this file.
 * - Four actions can change a machine for good. An order for one of them is only good with the mark of a person's approval, which
 *   the hub adds once a passkey has signed the batch that the order is in.
 */
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"

import { HOST } from "fleet-collector"
import { type Either, Left, List, Map, None, Option, Right, Set, type Wire } from "functype"

export const ACTION_VERSION = 1
export const SYNC_VERSION = 1
export const JOIN_VERSION = 1
export const BATCH_VERSION = 1
/** The most results that one sync brings, and the most orders that one answer does. */
export const MOST_AT_ONCE = 32
/** Of a request's body, as it is sent. */
export const MOST_BODY_BYTES = 256 * 1024
export const MOST_TAIL_BYTES = 2000
export const MOST_ORDER_LIFE_MS = 24 * 60 * 60_000
/** Of a command. In a message it can take twice that, and 32 of them still fit in one body. */
export const MOST_TEXT_BYTES = 2000
/** The most orders that one approval is for. */
export const MOST_BATCH = 64
export const BATCH_LIFE_MS = 10 * 60_000
export const OS_UPDATE_MOST_MS = 60 * 60_000
export const RUN_COMMAND_MOST_MS = 10 * 60_000
const MOST_REASON = 200
const MOST_READING_ANSWER = 500

export const JOB = /^[a-z0-9][a-z0-9-]{0,62}$/
export const PASSKEY = /^[a-z0-9][a-z0-9-]{0,31}$/
/** In small letters only: the id is what tells an order that was seen before, and names a file on the node. */
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
/** 32 random bytes in hex. In base64url it could start with a dash, and a command line would take it for an option. */
const SECRET = /^[0-9a-f]{64}$/

type NoArgs = Readonly<Record<string, never>>
type OrderOf<Action extends string, Args> = {
  readonly actionVersion: typeof ACTION_VERSION
  readonly id: string
  /** The host that it is for. */
  readonly target: string
  readonly action: Action
  readonly args: Args
  readonly issuedAt: number
  /** After `issuedAt`, by 24 hours at most. */
  readonly expiresAt: number
}
/** Which passkey approved an order, as part of which batch, and when. */
export type Approval = { readonly batch: string; readonly at: number; readonly passkey: string }
/** One that waits for its approval. It is never sent like this. */
export type WaitingOrder =
  | OrderOf<"os-update", NoArgs>
  | OrderOf<"reboot", NoArgs>
  | OrderOf<"run-command", { readonly text: string }>
  | OrderOf<"run-command-root", { readonly text: string }>
export type HighAction = WaitingOrder["action"]
export type Order =
  | OrderOf<"refresh-reading", NoArgs>
  | OrderOf<"run-job", { readonly job: string }>
  | (WaitingOrder & { readonly approval: Approval })
export type Action = Order["action"]
/** What one tap of a passkey is for. */
export type Batch = {
  readonly batchVersion: typeof BATCH_VERSION
  readonly id: string
  /** Made by the hub, so that no two batches are ever signed alike. */
  readonly nonce: string
  readonly expiresAt: number
  /** 1 to 64 of them, in any order. */
  readonly orders: ReadonlyArray<WaitingOrder>
}

export type OrderResult = Wire<{
  /** The order's. */
  readonly id: string
  readonly state: "done" | "failed" | "refused"
  /** One line. Null when it is done, and only then. */
  readonly why: string | null
  /** Null when no program ended by itself. */
  readonly exitCode: number | null
  /** Null when nothing started, or when the node can't tell. */
  readonly startedAt: number | null
  /** When the node settled it. It can be before `startedAt`, since a clock can be set back while a job runs. */
  readonly endedAt: number
  /** The end of what the job printed, in at most 2,000 bytes. It can hold anything: never print it as it is. */
  readonly tail: string | null
}>

export type SyncRequest = {
  readonly syncVersion: typeof SYNC_VERSION
  /** For `hostReadingIn`, with the name that the node joined under. Null when it has none. */
  readonly reading: unknown
  /** For `resultIn`, each by itself. */
  readonly results: ReadonlyArray<unknown>
}
export type SyncAnswer = {
  readonly reading: "kept" | "none" | `refused: ${string}`
  /** For `orderIn`, each by itself. */
  readonly orders: ReadonlyArray<unknown>
}
export type JoinRequest = {
  readonly joinVersion: typeof JOIN_VERSION
  readonly token: string
  readonly host: string
}
export type JoinAnswer = { readonly credential: string }

/** What is wrong with a value, if anything, and where. */
type Check = (v: unknown, at: string) => ReadonlyArray<string>
type Fields = Readonly<Record<string, unknown>>
const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v)
const checkIf =
  (good: (v: unknown) => boolean, must: string): Check =>
  (v, at) =>
    good(v) ? [] : [`${at} must be ${must}`]
const matches = (shape: RegExp, must: string): Check => checkIf((v) => typeof v === "string" && shape.test(v), must)
const isLine = (v: unknown, most: number): v is string =>
  typeof v === "string" && v.trim() !== "" && v.length <= most && !/[\p{Cc}\u2028\u2029]/u.test(v)
const line = (most: number): Check => checkIf((v) => isLine(v, most), `one line of 1 to ${most} characters`)
const whole = checkIf((v) => Number.isSafeInteger(v) && (v as number) >= 0, "a whole number, 0 or more")
const orNull =
  (check: Check): Check =>
  (v, at) =>
    v === null ? [] : check(v, at)
const anything: Check = () => []
const upTo = (most: number, what: string): Check =>
  checkIf((v) => Array.isArray(v) && v.length <= most, `a list of at most ${most} ${what}`)
/** Every key must be there, and no other. A key that isn't known is not told, since it can hold anything. */
const object =
  (keys: Readonly<Record<string, Check>>): Check =>
  (v, at) => {
    const name = at === "" ? "it" : at
    if (!isObject(v)) return [`${name} must be an object`]
    const known = Map(Object.entries(keys))
    const inside = (k: string): string => (at === "" ? k : `${at}.${k}`)
    return [
      ...Object.keys(keys).flatMap((k) => (Object.hasOwn(v, k) ? [] : [`${inside(k)} is not there`])),
      ...Object.entries(v).flatMap(([k, x]) =>
        known.get(k).fold(
          () => [`${name} has a key that version 1 doesn't know`],
          (check) => check(x, inside(k)),
        ),
      ),
    ]
  }

const isId = (v: unknown): v is string => typeof v === "string" && ID.test(v)
const id = checkIf(isId, "a UUID in small letters")
const host = matches(HOST, "a host's name in small letters")
const secret = matches(SECRET, "64 hex digits in small letters")
const version = (n: number): Check => checkIf((v) => v === n, String(n))

/**
 * A person approves what a page shows of it. So it can't hold what a page would not show as it is: control characters but for a
 * new line and a tab, format characters, which have no sign of their own or turn the direction of the text round, the two
 * separators of lines and paragraphs, and half of a pair, which has no bytes of its own.
 */
const isText = (v: unknown): boolean =>
  typeof v === "string" &&
  v !== "" &&
  Buffer.byteLength(v) <= MOST_TEXT_BYTES &&
  !/[\p{Cf}\p{Zl}\p{Zp}\p{Cs}]|(?![\n\t])\p{Cc}/u.test(v)
const textArgs = object({
  text: checkIf(
    isText,
    `a text of 1 to ${MOST_TEXT_BYTES} bytes, with no control characters or others that can't be seen`,
  ),
})
const HIGH: Readonly<Record<HighAction, Check>> = {
  ...{ "os-update": object({}), reboot: object({}) },
  ...{ "run-command": textArgs, "run-command-root": textArgs },
}
const ARGS: Readonly<Record<Action, Check>> = {
  "refresh-reading": object({}),
  "run-job": object({ job: matches(JOB, "a job's name in small letters, digits and dashes") }),
  ...HIGH,
}
const isAction = (v: unknown): v is Action => typeof v === "string" && Object.hasOwn(ARGS, v)
/** Whether an action needs a person's approval. */
export const isHigh = (v: unknown): v is HighAction => typeof v === "string" && Object.hasOwn(HIGH, v)
const orderKeys = {
  ...{ actionVersion: version(ACTION_VERSION), id, target: host },
  action: checkIf(isAction, "an action that version 1 knows"),
  ...{ args: anything, issuedAt: whole, expiresAt: whole },
}
const lowShape = object(orderKeys)
const highShape = object({
  ...orderKeys,
  approval: object({ batch: id, at: whole, passkey: matches(PASSKEY, "a passkey's name") }),
})
const orderShape: Check = (v, at) => (isObject(v) && isHigh(v.action) ? highShape : lowShape)(v, at)
const waitingShape = object({ ...orderKeys, action: checkIf(isHigh, "an action that needs approval") })
const batchShape = object({
  ...{ batchVersion: version(BATCH_VERSION), id, nonce: secret, expiresAt: whole },
  orders: checkIf(
    (v) => Array.isArray(v) && v.length >= 1 && v.length <= MOST_BATCH,
    `a list of 1 to ${MOST_BATCH} orders`,
  ),
})
const resultShape = object({
  id,
  state: checkIf((v) => v === "done" || v === "failed" || v === "refused", '"done", "failed" or "refused"'),
  ...{ why: orNull(line(MOST_REASON)), exitCode: orNull(whole), startedAt: orNull(whole), endedAt: whole },
  tail: orNull(
    checkIf(
      (v) => typeof v === "string" && Buffer.byteLength(v) <= MOST_TAIL_BYTES,
      `a text of at most ${MOST_TAIL_BYTES} bytes`,
    ),
  ),
})
const syncRequestShape = object({
  ...{ syncVersion: version(SYNC_VERSION), reading: anything, results: upTo(MOST_AT_ONCE, "results") },
})
const syncAnswerShape = object({
  reading: checkIf(
    (v) => v === "kept" || v === "none" || (isLine(v, MOST_READING_ANSWER) && /^refused: ./.test(v)),
    '"kept", "none" or "refused: " and why',
  ),
  orders: upTo(MOST_AT_ONCE, "orders"),
})
const joinRequestShape = object({ joinVersion: version(JOIN_VERSION), token: secret, host })
const joinAnswerShape = object({ credential: secret })

const when = (bad: boolean, why: string): ReadonlyArray<string> => (bad ? [why] : [])
/** What only shows when the whole order is seen. */
const orderSense = (o: Order | WaitingOrder): ReadonlyArray<string> => [
  ...ARGS[o.action](o.args, "args"),
  ...when(o.expiresAt <= o.issuedAt, "expiresAt must be after issuedAt"),
  ...when(o.expiresAt - o.issuedAt > MOST_ORDER_LIFE_MS, "expiresAt must be at most 24 hours after issuedAt"),
]
const batchSense = ({ orders }: Batch): ReadonlyArray<string> => {
  const faults = orders.flatMap((o, i) => {
    const inShape = waitingShape(o, "")
    return (inShape.length > 0 ? inShape : orderSense(o)).map((why) => `order ${i + 1}: ${why}`)
  })
  return faults.length > 0
    ? faults
    : when(Set(orders.map((o) => o.id)).size !== orders.length, "two orders have the same id")
}
const resultSense = (r: OrderResult): ReadonlyArray<string> => [
  ...when((r.why === null) !== (r.state === "done"), "why must be null when it is done, and only then"),
  ...when(r.state === "done" && r.startedAt === null, "startedAt must be there when it is done"),
  ...when(
    r.state === "done" && Option(r.exitCode).exists((n) => n !== 0),
    "exitCode must be 0 or null when it is done",
  ),
  ...when(
    r.state === "refused" && (r.startedAt !== null || r.exitCode !== null || r.tail !== null),
    "startedAt, exitCode and tail must be null when it was refused",
  ),
]

/** Goes on only when nothing is wrong. The first fault is told, and how many more there are. */
const passes = (faults: ReadonlyArray<string>): Either<Error, void> =>
  List(faults)
    .headOption()
    .fold<Either<Error, void>>(
      () => Right(undefined),
      (first) => Left(new Error(faults.length === 1 ? first : `${first} (and ${faults.length - 1} more)`)),
    )
/** With another version, only that is told: the rest of it can't be judged. */
const checked =
  <T>(shape: Check, sense: (v: T) => ReadonlyArray<string> = () => [], versioned?: readonly [string, number]) =>
  (v: unknown): Either<Error, T> =>
    Option(versioned)
      .filter(([key, n]) => isObject(v) && v[key] !== n)
      .fold(
        () =>
          passes(shape(v, ""))
            .flatMap(() => passes(sense(v as T)))
            .map(() => v as T),
        ([key, n]) => Left<Error, T>(new Error(`${key} is not ${n}`)),
      )

export const orderIn = checked<Order>(orderShape, orderSense, ["actionVersion", ACTION_VERSION])
export const batchIn = checked<Batch>(batchShape, batchSense, ["batchVersion", BATCH_VERSION])
export const resultIn = checked<OrderResult>(resultShape, resultSense)
/** Only the envelope. The reading and each result still have to be checked. */
export const syncRequestIn = checked<SyncRequest>(syncRequestShape, undefined, ["syncVersion", SYNC_VERSION])
/** Only the envelope. Each order still has to be checked. */
export const syncAnswerIn = checked<SyncAnswer>(syncAnswerShape)
export const joinRequestIn = checked<JoinRequest>(joinRequestShape, undefined, ["joinVersion", JOIN_VERSION])
export const joinAnswerIn = checked<JoinAnswer>(joinAnswerShape)
/** The id of what may be a bad order or result, so that it can still be answered or told of. None when that is bad too. */
export const idIn = (v: unknown): Option<string> => (isObject(v) && isId(v.id) ? Option(v.id) : None())

/**
 * What a passkey signs for: always the same bytes for the same batch. Each key is named here, in this order, so a key that is
 * added to an order later, such as its approval, doesn't change them. This form can't change without a new `batchVersion`.
 * It checks nothing: a batch must have passed `batchIn` first.
 */
export const batchBytes = ({ batchVersion, id: batch, nonce, expiresAt, orders }: Batch): Buffer =>
  Buffer.from(
    JSON.stringify({
      ...{ batchVersion, id: batch, nonce, expiresAt },
      orders: orders
        .toSorted((a, b) => (a.id < b.id ? -1 : 1))
        .map((o) => ({
          ...{ actionVersion: o.actionVersion, id: o.id, target: o.target, action: o.action },
          args: "text" in o.args ? { text: o.args.text } : {},
          ...{ issuedAt: o.issuedAt, expiresAt: o.expiresAt },
        })),
    }),
  )
/** The SHA-256 of those bytes, in base64url, which is how a browser gives a challenge back. */
export const batchChallenge = (batch: Batch): string =>
  createHash("sha256").update(batchBytes(batch)).digest("base64url")

/** The last bytes that a tail has room for, from where a character starts. */
const endOf = (bytes: Buffer): Buffer => {
  if (bytes.length <= MOST_TAIL_BYTES) return bytes
  const end = bytes.subarray(-MOST_TAIL_BYTES)
  return end.subarray(
    Math.max(
      0,
      end.findIndex((b) => (b & 0xc0) !== 0x80),
    ),
  )
}
/**
 * The end of what a job printed, as a result holds it. A byte that is no text becomes a mark of 3 bytes, so it is cut again
 * after that.
 */
export const tailOf = (printed: Uint8Array): string =>
  endOf(Buffer.from(endOf(Buffer.from(printed)).toString("utf8"))).toString("utf8")
