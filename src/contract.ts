/**
 * What a hub and a node say to each other, version 1. Both sides check with this file, and neither trusts what it was sent.
 * Pure.
 *
 * - A message is taken whole or refused whole. A refusal never repeats what is in it.
 * - `SyncRequest`, `SyncAnswer` and `HistoryRequest` are envelopes. What they carry is `unknown` until it is checked by itself, so
 *   that one bad reading, result, order or sample can't hold up the others.
 * - Whether an order is for this machine, still in time and allowed is for the node to say, not for this file.
 * - A sync, a result and a history may have keys that this version doesn't know. They are left out, so that a newer side can say
 *   more. An order, a batch and a join may not: what a person approved, or what lets a machine in, must be known whole.
 * - Five actions can change a machine for good. An order for one of them is only good with the mark of a person's approval, which
 *   the hub adds once a passkey has signed the batch that the order is in.
 */
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"

import { HOST } from "fleet-collector"
import { type Either, Left, List, Map, None, Option, Right, Set, type Wire } from "functype"

export const ACTION_VERSION = 1
export const SYNC_VERSION = 1
export const JOIN_VERSION = 1
export const HISTORY_VERSION = 1
/** 2 since what is signed names the args of every action. */
export const BATCH_VERSION = 2
/** Of all that a node and a hub say to each other. A hub works with a node that is one behind it or one ahead. */
export const CONTRACT = 1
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
/** The most samples that one request for the history brings. */
export const MOST_SAMPLES = 500
export const MOST_TOOLS = 64
export const MOST_RULES = 8
/** The most changes of what a machine has that one request tells. */
export const MOST_CHANGES = 200
/** The most rows of counts that one request tells. */
export const MOST_COUNTS = 64
/** What a number in one of them can be at most. */
export const MOST_COUNT = 1_000_000
/** The most rows of sessions that one request tells, and the most bytes of that request. */
export const MOST_SESSION_ROWS = 100
export const MOST_SESSION_BYTES = 128 * 1024
/** The most models in one of them. */
const MOST_SESSION_MODELS = 16
const MOST_OS_RELEASE = 64
const MOST_CHANGE_VALUE = 64
const MOST_REASON = 200
const MOST_READING_ANSWER = 500
const MOST_CAPABILITIES = 32
const MOST_NODE_VERSION = 64

export const JOB = /^[a-z0-9][a-z0-9-]{0,62}$/
/** Of any action, also one that this version doesn't know. */
const ACTION_NAME = /^[a-z][a-z0-9-]{0,62}$/
export const PASSKEY = /^[a-z0-9][a-z0-9-]{0,31}$/
/** In small letters only: the id is what tells an order that was seen before, and names a file on the node. */
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
/** 32 random bytes in hex. In base64url it could start with a dash, and a command line would take it for an option. */
const SECRET = /^[0-9a-f]{64}$/
/**
 * One exact version, such as `1.2.3` or `1.2.3-next.0`: no range, no tag and no build. It names a folder on the node, so it is in
 * small letters only, because some disks take `A` and `a` for the same. Each number is short enough to be compared as one.
 */
const NUMBER = "(?:0|[1-9][0-9]{0,14})"
const PART = `(?:${NUMBER}|[0-9]*[a-z-][0-9a-z-]*)`
const PROGRAM_VERSION = new RegExp(`^${NUMBER}(?:\\.${NUMBER}){2}(?:-${PART}(?:\\.${PART})*)?$`)
const MOST_PROGRAM_VERSION = 64
export const isProgramVersion = (v: unknown): v is string =>
  typeof v === "string" && v.length <= MOST_PROGRAM_VERSION && PROGRAM_VERSION.test(v)
/** The SHA-512 of the package, as npm writes it. The last letter has only 2 bits to say, so there is one spelling of each. */
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/

type NoArgs = Readonly<Record<string, never>>
type TextArgs = { readonly text: string }
/** Which `fleet-node` to change to. The hash is of the very file, so it doesn't matter who hands it over. */
export type UpdateArgs = { readonly version: string; readonly integrity: string }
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
  | OrderOf<"run-command", TextArgs>
  | OrderOf<"run-command-root", TextArgs>
  | OrderOf<"update-node", UpdateArgs>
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

/** What a node says of itself. The hub shows it, and goes by it to know what the node can do. Nobody signs it. */
export type NodeInfo = Wire<{
  /** Of the `fleet-node` that runs. */
  readonly programVersion: string
  readonly contract: number
  readonly runtime: { readonly node: string; readonly platform: string; readonly arch: string }
  /** Null with no root helper. */
  readonly helperVersion: number | null
  /** Null when the launcher did not start it. */
  readonly launcherVersion: number | null
  /** The helper that this program would install. An earlier node doesn't send it. */
  readonly helperWanted?: number
  /** The actions that this program can do, whatever its policy says. A newer one may name some that the hub doesn't know. */
  readonly capabilities: ReadonlyArray<string>
  /** A version that waits for the switch, or that has yet to prove itself. */
  readonly update: { readonly state: "staged" | "trial"; readonly version: string } | null
}>
export type SyncRequest = {
  readonly syncVersion: typeof SYNC_VERSION
  /** For `hostReadingIn`, with the name that the node joined under. Null when it has none. */
  readonly reading: unknown
  /** For `resultIn`, each by itself. */
  readonly results: ReadonlyArray<unknown>
  /** For `nodeInfoIn`. An earlier node doesn't send it. */
  readonly node?: unknown
}
export type SyncAnswer = {
  readonly reading: "kept" | "none" | `refused: ${string}`
  /** For `orderIn`, each by itself. */
  readonly orders: ReadonlyArray<unknown>
}
/**
 * How busy the machine was in one minute. Each share is a percent from 0 to 100 with at most one decimal, or null when it was not
 * read. `gpu` and `vram` are the highest among the cards.
 */
export type Sample = Wire<{
  /** 1 or more, and higher for each later one of the same epoch. */
  readonly seq: number
  readonly at: number
  readonly cpu: number | null
  readonly ram: number | null
  readonly disk: number | null
  readonly gpu: number | null
  readonly vram: number | null
}>
/** What the machine has. Names and versions only: no path, no host's name, and nothing that a tool printed. */
export type Inventory = Wire<{
  readonly at: number
  readonly osRelease: string | null
  /** Null when the machine's owner turned it off. A version is null when the tool is there and gave none. */
  readonly tools: ReadonlyArray<{ readonly name: string; readonly version: string | null }> | null
}>
/**
 * One change of what the machine has, as the node itself noted it. The newest of a kind and name says how that is now. The rule of
 * `Inventory` holds here too.
 */
export type Change = Wire<{
  /** When the node saw it. */
  readonly at: number
  /** Such as `os`, `program` or `tool`. A later node may tell of more. */
  readonly kind: string
  readonly name: string
  /** Its version, or null when it gave none or went away. */
  readonly value: string | null
  /** False when it went away. */
  readonly there: boolean
}>
/**
 * How many things the machine has of the kinds that are not told by name. No name, no path and nothing else of what is counted is
 * in it.
 */
export type Counts = {
  /** When the node made it. */
  readonly at: number
  /** One for each kind and agent of which something is here. */
  readonly rows: ReadonlyArray<CountRow>
}
export type CountRow = Wire<{
  /** Such as `repo`, `agent-skill` or `agent-running`. A later node may tell of more. */
  readonly kind: string
  /** The agent program that it is of, such as `claude`. Null for a kind that is of none. */
  readonly agent: string | null
  /** How many things of that kind and agent are here. */
  readonly items: number
  /** What those stand for together, when each of them is a number itself: the sessions, or the processes that run. Else null. */
  readonly total: number | null
}>
/** The tokens of one model. */
export type SessionTokens = Wire<{
  /** Null for all whose name is no good or is the path of a file, or that came after the most that a node keeps. */
  readonly model: string | null
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite5m: number
  readonly cacheWrite1h: number
  /** Written to the cache, where the program doesn't say for how long. */
  readonly cacheWrite: number
}>
/**
 * One session of an agent program, with what its helpers spent. It has no folder, branch or clone, and no word that anybody said. A
 * later one of the same agent and id goes in its place.
 */
export type SessionRow = Wire<{
  /** 1 or more, and higher for each later row of the same epoch. */
  readonly seq: number
  /** The agent program, such as `claude`, and the id that it gave the session. */
  readonly agent: string
  readonly id: string
  readonly startedAt: number
  readonly lastAt: number
  /** Who did the last thing: `call` is a tool that was asked for, and `result` is one that gave something back. */
  readonly last: "person" | "program" | "said" | "call" | "result" | "stopped" | null
  readonly startedBy: "person" | "program" | null
  /** How many requests a person typed. */
  readonly asked: number
  /** How many replies the tokens are of, or null where the program names none. */
  readonly replies: number | null
  readonly helpers: number
  readonly tokens: ReadonlyArray<SessionTokens>
  /** Only there when the machine's owner gave the project a name to be told. */
  readonly project?: string
  /**
   * Only there when the session's own file has no time. Then `startedAt` and `lastAt` are of the first and the last thing that its
   * helpers did, and the session itself can have gone on after that. An `asked` of 0 and a null in `last` and `startedBy` mean that it
   * is not known.
   */
  readonly timesFrom?: "helpers"
}>
/** How one rule by which the machine mends itself is doing. It never says what the rule runs. */
export type HealState = Wire<{
  readonly name: string
  readonly state: "ok" | "failing" | "gave-up" | "off"
  /** Checks that failed in a row. */
  readonly failures: number
  /** Fixes in the last 24 hours. */
  readonly ranToday: number
  readonly lastRanAt: number | null
}>
/** The body of `POST v1/history`. With no samples it asks how far the hub is. */
export type HistoryRequest = {
  readonly historyVersion: typeof HISTORY_VERSION
  /** Made with the node's database. With another one, `seq` begins again. */
  readonly epoch: string
  /** For `sampleIn`, each by itself, in the order of their `seq`. */
  readonly samples: ReadonlyArray<unknown>
  /** For `inventoryIn`. Null when there is nothing new to say. */
  readonly inventory: unknown
  /** For `healIn`. Null when there is nothing new to say. */
  readonly heal: unknown
  /**
   * For `changesIn`: the newest changes, whole, to be put in place of what the hub held. Null when there is nothing new to say. An
   * earlier node doesn't send it, and that says the same.
   */
  readonly changes?: unknown
  /** For `countsIn`: all the counts as they are now, to be put in place of what the hub held. The rest is as with `changes`. */
  readonly counts?: unknown
  /**
   * For `sessionsIn`: some sessions that are new or changed, to be put among those that the hub holds. With no rows it asks how far
   * the hub is. It is only there when the machine's owner turned it on, and then in requests of its own.
   */
  readonly sessions?: unknown
}
/** The sessions of one request. */
export type SessionsTold = {
  /** Made with the node's file of the sessions. With another one, `seq` begins again. */
  readonly epoch: string
  /**
   * What the node takes the hub to have, so it left out nothing between this and the rows. 0 when it only asks. A hub that holds less
   * of this epoch was put back from a copy, or lost some. It must take none of the rows then, and answer with what it holds.
   */
  readonly after: number
  /** For `sessionRowIn`, each by itself, in the order of their `seq`. */
  readonly rows: ReadonlyArray<unknown>
}
export type HistoryAnswer = {
  readonly historyVersion: typeof HISTORY_VERSION
  /** The one that was asked with. */
  readonly epoch: string
  /**
   * The highest `seq` of that epoch that the hub has looked at, kept or passed over, or 0. The node goes on after it, also when it
   * is lower than before: a hub that crashed can be behind what it said.
   */
  readonly upTo: number
  /**
   * There when the request had a list of changes and the hub put it in place of what it held. Without it the node doesn't count
   * them as told, so a hub of before is told again once it knows them.
   */
  readonly changes?: "kept"
  /** The same for the counts. */
  readonly counts?: "kept"
  /**
   * There when the request had sessions and the hub takes them: the epoch of those, and the highest `seq` of it that the hub has
   * looked at, kept or passed over, or 0. The node goes on after it.
   */
  readonly sessions?: { readonly epoch: string; readonly upTo: number }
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
/** Each thing in it is checked as well. */
const listOf =
  (most: number, what: string, check: Check): Check =>
  (v, at) => {
    const faults = upTo(most, what)(v, at)
    return faults.length > 0 ? faults : (v as ReadonlyArray<unknown>).flatMap((x, i) => check(x, `${at}[${i}]`))
  }
type Keys = Readonly<Record<string, Check>>
/** Every key must be there. What becomes of one that isn't known is for `others` to say. */
const objectWith =
  (others: (name: string) => ReadonlyArray<string>) =>
  (keys: Keys): Check =>
  (v, at) => {
    const name = at === "" ? "it" : at
    if (!isObject(v)) return [`${name} must be an object`]
    const known = Map(Object.entries(keys))
    const inside = (k: string): string => (at === "" ? k : `${at}.${k}`)
    return [
      ...Object.keys(keys).flatMap((k) => (Object.hasOwn(v, k) ? [] : [`${inside(k)} is not there`])),
      ...Object.entries(v).flatMap(([k, x]) =>
        known.get(k).fold(
          () => others(name),
          (check) => check(x, inside(k)),
        ),
      ),
    ]
  }
/** No other key may be there. It is not told which one is, since it can hold anything. */
const object = objectWith((name) => [`${name} has a key that isn't known`])
/** Other keys may be there. `known` leaves them out. */
const open = objectWith(() => [])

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
const programVersion = checkIf(
  isProgramVersion,
  `one exact version, such as 1.2.3 or 1.2.3-next.0, of at most ${MOST_PROGRAM_VERSION} characters`,
)
const updateArgs = object({
  version: programVersion,
  integrity: matches(INTEGRITY, '"sha512-" and the 88 characters of a SHA-512 in base64'),
})
const HIGH: Readonly<Record<HighAction, Check>> = {
  ...{ "os-update": object({}), reboot: object({}) },
  ...{ "run-command": textArgs, "run-command-root": textArgs, "update-node": updateArgs },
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
const resultKeys: Keys = {
  id,
  state: checkIf((v) => v === "done" || v === "failed" || v === "refused", '"done", "failed" or "refused"'),
  ...{ why: orNull(line(MOST_REASON)), exitCode: orNull(whole), startedAt: orNull(whole), endedAt: whole },
  tail: orNull(
    checkIf(
      (v) => typeof v === "string" && Buffer.byteLength(v) <= MOST_TAIL_BYTES,
      `a text of at most ${MOST_TAIL_BYTES} bytes`,
    ),
  ),
}
const syncRequestKeys: Keys = {
  ...{ syncVersion: version(SYNC_VERSION), reading: anything, results: upTo(MOST_AT_ONCE, "results") },
}
const NAME = matches(/^[a-z0-9_]{1,32}$/, "a name in small letters")
const runtimeKeys: Keys = { node: line(MOST_NODE_VERSION), platform: NAME, arch: NAME }
const updateKeys: Keys = {
  state: checkIf((v) => v === "staged" || v === "trial", '"staged" or "trial"'),
  version: programVersion,
}
const nodeKeys: Keys = {
  ...{ programVersion, contract: whole, runtime: open(runtimeKeys) },
  ...{ helperVersion: orNull(whole), launcherVersion: orNull(whole), update: orNull(open(updateKeys)) },
  capabilities: checkIf(
    (v) =>
      Array.isArray(v) && v.length <= MOST_CAPABILITIES && v.every((a) => typeof a === "string" && ACTION_NAME.test(a)),
    `a list of at most ${MOST_CAPABILITIES} names of actions`,
  ),
}
/** Those that an earlier node doesn't send. */
const laterNodeKeys: Keys = { helperWanted: whole }
const nodeShape: Check = (v, at) => [
  ...open(nodeKeys)(v, at),
  ...Object.entries(laterNodeKeys).flatMap(([k, check]) => (isObject(v) && Object.hasOwn(v, k) ? check(v[k], k) : [])),
]
const syncAnswerKeys: Keys = {
  reading: checkIf(
    (v) => v === "kept" || v === "none" || (isLine(v, MOST_READING_ANSWER) && /^refused: ./.test(v)),
    '"kept", "none" or "refused: " and why',
  ),
  orders: upTo(MOST_AT_ONCE, "orders"),
}
const share = checkIf(
  (v) => typeof v === "number" && v >= 0 && v <= 100 && Math.round(v * 10) / 10 === v,
  "a percent from 0 to 100 with at most one decimal",
)
const plainName = matches(JOB, "a name in small letters, digits and dashes")
const sampleKeys: Keys = {
  ...{ seq: checkIf((v) => Number.isSafeInteger(v) && (v as number) >= 1, "a whole number, 1 or more"), at: whole },
  ...{ cpu: orNull(share), ram: orNull(share), disk: orNull(share), gpu: orNull(share), vram: orNull(share) },
}
const plainLine = (most: number): Check =>
  checkIf((v) => isLine(v, most) && /^[ -~]+$/.test(v), `one line of 1 to ${most} plain characters`)
const toolKeys: Keys = {
  name: plainName,
  version: orNull(matches(/^[A-Za-z0-9.+-]{1,32}$/, "1 to 32 letters, digits, dots, pluses and dashes")),
}
const inventoryKeys: Keys = {
  at: whole,
  osRelease: orNull(plainLine(MOST_OS_RELEASE)),
  tools: orNull(listOf(MOST_TOOLS, "tools", open(toolKeys))),
}
const changeKeys: Keys = {
  ...{ at: whole, kind: plainName, name: plainName, value: orNull(plainLine(MOST_CHANGE_VALUE)) },
  there: checkIf((v) => typeof v === "boolean", "true or false"),
}
const changesShape: Check = (v) => listOf(MOST_CHANGES, "changes", open(changeKeys))(v, "changes")
const count = checkIf(
  (v) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MOST_COUNT,
  `a whole number from 0 to ${MOST_COUNT}`,
)
const countKeys: Keys = { kind: plainName, agent: orNull(plainName), items: count, total: orNull(count) }
const countsKeys: Keys = { at: whole, rows: listOf(MOST_COUNTS, "rows", open(countKeys)) }
const countsShape: Check = (v) => open(countsKeys)(v, "counts")
/** A model on the machine itself can have the path of its file as its name, and a path may not be told. */
const modelName = matches(
  /^(?![/.])(?!.*:\/)[\w.:@/[\]-]{1,100}$/,
  "a model's name of 1 to 100 letters, digits and some signs, and no path",
)
const tokenKeys: Keys = {
  model: orNull(modelName),
  ...{ input: whole, output: whole, cacheRead: whole, cacheWrite5m: whole, cacheWrite1h: whole, cacheWrite: whole },
}
const byWhom = checkIf((v) => v === "person" || v === "program", '"person" or "program"')
const WHO: ReadonlyArray<unknown> = ["person", "program", "said", "call", "result", "stopped"]
const sessionKeys: Keys = {
  seq: checkIf((v) => Number.isSafeInteger(v) && (v as number) >= 1, "a whole number, 1 or more"),
  ...{ agent: plainName, id: matches(/^[\w-]{1,100}$/, "1 to 100 letters, digits, underscores and dashes") },
  ...{ startedAt: whole, lastAt: whole },
  last: orNull(checkIf((v) => WHO.includes(v), '"person", "program", "said", "call", "result" or "stopped"')),
  ...{ startedBy: orNull(byWhom), asked: whole, replies: orNull(whole), helpers: whole },
  tokens: listOf(MOST_SESSION_MODELS, "models", open(tokenKeys)),
}
/** The project is left out when it has no name that may be told, and the other when the times are the session's own. */
const sometimesKeys: Keys = { project: plainName, timesFrom: checkIf((v) => v === "helpers", '"helpers"') }
const sessionShape: Check = (v, at) => [
  ...open(sessionKeys)(v, at),
  ...(isObject(v)
    ? Object.entries(sometimesKeys).flatMap(([key, check]) => (Object.hasOwn(v, key) ? check(v[key], key) : []))
    : []),
]
const sessionsKeys: Keys = { epoch: id, after: whole, rows: upTo(MOST_SESSION_ROWS, "rows") }
const sessionsKeptKeys: Keys = { epoch: id, upTo: whole }
const healKeys: Keys = {
  name: plainName,
  state: checkIf(
    (v) => v === "ok" || v === "failing" || v === "gave-up" || v === "off",
    '"ok", "failing", "gave-up" or "off"',
  ),
  ...{ failures: whole, ranToday: whole, lastRanAt: orNull(whole) },
}
const healShape: Check = (v) => listOf(MOST_RULES, "rules", open(healKeys))(v, "heal")
const historyRequestKeys: Keys = {
  ...{ historyVersion: version(HISTORY_VERSION), epoch: id, samples: upTo(MOST_SAMPLES, "samples") },
  ...{ inventory: anything, heal: anything },
}
const historyAnswerKeys: Keys = { historyVersion: version(HISTORY_VERSION), epoch: id, upTo: whole }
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

/** The same without the keys that aren't known, so that nothing which was never checked is kept or passed on. */
const known =
  <T extends object>(keys: Keys) =>
  (v: T): T =>
    Object.fromEntries(Object.entries(v).filter(([k]) => Object.hasOwn(keys, k))) as T

export const orderIn = checked<Order>(orderShape, orderSense, ["actionVersion", ACTION_VERSION])
export const batchIn = checked<Batch>(batchShape, batchSense, ["batchVersion", BATCH_VERSION])
export const resultIn = (v: unknown): Either<Error, OrderResult> =>
  checked<OrderResult>(open(resultKeys), resultSense)(v).map(known(resultKeys))
/** Only the envelope. The reading, each result and what the node says of itself still have to be checked. */
export const syncRequestIn = (v: unknown): Either<Error, SyncRequest> =>
  checked<SyncRequest>(open(syncRequestKeys), undefined, ["syncVersion", SYNC_VERSION])(v).map(
    known({ ...syncRequestKeys, node: anything }),
  )
export const nodeInfoIn = (v: unknown): Either<Error, NodeInfo> =>
  checked<NodeInfo>(nodeShape)(v)
    .map(known({ ...nodeKeys, ...laterNodeKeys }))
    .map((n) => ({
      ...{ ...n, runtime: known<NodeInfo["runtime"]>(runtimeKeys)(n.runtime) },
      update: n.update === null ? null : known<NonNullable<NodeInfo["update"]>>(updateKeys)(n.update),
    }))
/** Whether a hub of this version can give orders to a node of that one. */
export const isNear = (contract: number): boolean => Math.abs(contract - CONTRACT) <= 1
/** Only the envelope. Each order still has to be checked. */
export const syncAnswerIn = (v: unknown): Either<Error, SyncAnswer> =>
  checked<SyncAnswer>(open(syncAnswerKeys))(v).map(known(syncAnswerKeys))
/** Only the envelope. Each sample, the inventory, the rules, the changes, the counts and the sessions still have to be checked. */
export const historyRequestIn = (v: unknown): Either<Error, HistoryRequest> =>
  checked<HistoryRequest>(open(historyRequestKeys), undefined, ["historyVersion", HISTORY_VERSION])(v).map(
    known({ ...historyRequestKeys, changes: anything, counts: anything, sessions: anything }),
  )
export const historyAnswerIn = (v: unknown): Either<Error, HistoryAnswer> =>
  checked<HistoryAnswer>(open(historyAnswerKeys), undefined, ["historyVersion", HISTORY_VERSION])(v).map(
    ({ historyVersion, epoch, upTo: at, changes, counts, sessions }) => ({
      ...{ historyVersion, epoch, upTo: at },
      // Any other word is as none, and the rest still counts.
      ...(changes === "kept" ? { changes } : {}),
      ...(counts === "kept" ? { counts } : {}),
      ...checked<NonNullable<HistoryAnswer["sessions"]>>(open(sessionsKeptKeys))(sessions)
        .map((s) => ({ sessions: known<typeof s>(sessionsKeptKeys)(s) }))
        .getOrElse(() => ({})),
    }),
  )
export const sampleIn = (v: unknown): Either<Error, Sample> =>
  checked<Sample>(open(sampleKeys))(v).map(known(sampleKeys))
export const inventoryIn = (v: unknown): Either<Error, Inventory> =>
  checked<Inventory>(open(inventoryKeys))(v)
    .map(known(inventoryKeys))
    .map((i) => ({ ...i, tools: i.tools === null ? null : i.tools.map(known(toolKeys)) }))
export const healIn = (v: unknown): Either<Error, ReadonlyArray<HealState>> =>
  checked<ReadonlyArray<HealState>>(healShape)(v).map((rules) => rules.map(known(healKeys)))
/** The oldest first, by the order in which the node noted them: its clock can have been set back between two. */
export const changesIn = (v: unknown): Either<Error, ReadonlyArray<Change>> =>
  checked<ReadonlyArray<Change>>(changesShape)(v).map((changes) => changes.map(known(changeKeys)))
export const countsIn = (v: unknown): Either<Error, Counts> =>
  checked<Counts>(countsShape)(v).map(({ at, rows }) => ({ at, rows: rows.map(known(countKeys)) }))
/** Only the envelope. Each row still has to be checked, so that a bad one doesn't hold up the rest. */
export const sessionsIn = (v: unknown): Either<Error, SessionsTold> =>
  checked<SessionsTold>((s) => open(sessionsKeys)(s, "sessions"))(v).map(known(sessionsKeys))
export const sessionRowIn = (v: unknown): Either<Error, SessionRow> =>
  checked<SessionRow>(sessionShape)(v)
    .map(known({ ...sessionKeys, ...sometimesKeys }))
    .map((row) => ({ ...row, tokens: row.tokens.map(known(tokenKeys)) }))
export const joinRequestIn = checked<JoinRequest>(joinRequestShape, undefined, ["joinVersion", JOIN_VERSION])
export const joinAnswerIn = checked<JoinAnswer>(joinAnswerShape)
/** The id of what may be a bad order or result, so that it can still be answered or told of. None when that is bad too. */
export const idIn = (v: unknown): Option<string> => (isObject(v) && isId(v.id) ? Option(v.id) : None())

/**
 * The args of an order as they are signed, and so all that a page has to show. Every action is named here and there is no other
 * way out, so a new one doesn't compile until it says what is signed.
 */
export const signedArgs = (o: WaitingOrder): NoArgs | TextArgs | UpdateArgs => {
  switch (o.action) {
    case "os-update":
    case "reboot":
      return {}
    case "run-command":
    case "run-command-root":
      return { text: o.args.text }
    case "update-node":
      return { version: o.args.version, integrity: o.args.integrity }
  }
}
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
          args: signedArgs(o),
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
