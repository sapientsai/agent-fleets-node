/** What a hub and a node say to each other. Every host, job and secret here is made up. */
import * as fc from "fast-check"
import { hostReadingIn } from "fleet-collector"
import type { Either } from "functype"
import { describe, expect, it } from "vitest"

import {
  type Batch,
  BATCH_LIFE_MS,
  batchBytes,
  batchChallenge,
  batchIn,
  changesIn,
  countsIn,
  healIn,
  type HighAction,
  historyAnswerIn,
  historyRequestIn,
  idIn,
  inventoryIn,
  isHigh,
  isNear,
  joinAnswerIn,
  joinRequestIn,
  MOST_AT_ONCE,
  MOST_BATCH,
  MOST_BODY_BYTES,
  MOST_CHANGES,
  MOST_COUNT,
  MOST_COUNTS,
  MOST_SESSION_ROWS,
  MOST_RULES,
  MOST_SAMPLES,
  MOST_TAIL_BYTES,
  MOST_TEXT_BYTES,
  MOST_TOOLS,
  nodeInfoIn,
  orderIn,
  OS_UPDATE_MOST_MS,
  resultIn,
  RUN_COMMAND_MOST_MS,
  sampleIn,
  sessionRowIn,
  sessionsIn,
  signedArgs,
  syncAnswerIn,
  type SyncRequest,
  syncRequestIn,
  tailOf,
  type WaitingOrder,
} from "../src/contract"
import { batches, nodes, orders, results, syncAnswers, syncRequests, waitingOrders } from "../src/fixtures"

const AT = 1_798_000_000_000
const HOUR = 60 * 60_000
const ID = "0b8f5a52-6c1e-4d3a-9f27-3d5b1c2e4a60"
const SECRET = "5e".repeat(32)
const ORDER = {
  ...{ actionVersion: 1, id: ID, target: "box-a", action: "run-job", args: { job: "nightly-tests" } },
  ...{ issuedAt: AT, expiresAt: AT + HOUR },
}
const REFRESH = { ...ORDER, action: "refresh-reading", args: {} }
const APPROVAL = { batch: "5d0c7a1e-0f3b-4c52-8a94-b1e6d7f80213", at: AT + 5, passkey: "desk-key" }
const WAITING = { ...ORDER, actionVersion: 1, action: "run-command", args: { text: "uname -a" } } as const
const COMMAND = { ...WAITING, approval: APPROVAL }
const REBOOT = { ...COMMAND, action: "reboot", args: {} }
const INTEGRITY = `sha512-${"Ab3+/".repeat(17)}Q==`
const UPDATE = { ...COMMAND, action: "update-node", args: { version: "1.2.3", integrity: INTEGRITY } }
const BATCH = {
  ...{ batchVersion: 2, id: APPROVAL.batch, nonce: "a7".repeat(32), expiresAt: AT + HOUR / 6 },
  orders: [WAITING, { ...WAITING, id: ID.replace("0b", "0a"), target: "box-b", action: "reboot", args: {} }],
} as const satisfies Batch
const DONE = { id: ID, state: "done", why: null, exitCode: 0, startedAt: AT, endedAt: AT + 5, tail: "ok\n" }
const FAILED = { ...DONE, state: "failed", why: "it ended with 3", exitCode: 3 }
const REFUSED = { ...DONE, state: "refused", why: "denied here", exitCode: null, startedAt: null, tail: null }
const SYNC = { syncVersion: 1, reading: null, results: [] }
const ANSWER = { reading: "none", orders: [] }
const SAMPLE = { seq: 1, at: AT, cpu: 12.5, ram: 0, disk: 100, gpu: null, vram: null }
const TOOL = { name: "node", version: "24.15.0" }
const INVENTORY = { at: AT, osRelease: "Debian GNU/Linux 13 (trixie)", tools: [TOOL] }
const RULE = { name: "web-is-up", state: "failing", failures: 2, ranToday: 1, lastRanAt: AT }
const CHANGE = { at: AT, kind: "tool", name: "node", value: "24.15.0", there: true }
const COUNTS = {
  at: AT,
  rows: [
    { kind: "agent-sessions", agent: "claude", items: 3, total: 41 },
    { kind: "repo", agent: null, items: 7, total: null },
  ],
} as const
/** As a node of before the changes sends it. */
const HISTORY = { historyVersion: 1, epoch: ID, samples: [], inventory: null, heal: null }
const JOIN = { joinVersion: 1, token: SECRET, host: "box-a" }

/** Why it was refused, or null when it was taken. */
const why = (e: Either<Error, unknown>): string | null =>
  e.fold<string | null>(
    (error) => error.message,
    () => null,
  )
const without = (v: object, key: string): object => Object.fromEntries(Object.entries(v).filter(([k]) => k !== key))

const NO_OTHER = true
const KINDS = [
  ["an order", orderIn, ORDER, NO_OTHER],
  ["an approved order", orderIn, COMMAND, NO_OTHER],
  ["an order to update", orderIn, UPDATE, NO_OTHER],
  ["a batch", batchIn, BATCH, NO_OTHER],
  ["a result", resultIn, DONE, false],
  ["a sync request", syncRequestIn, SYNC, false],
  ["a sync answer", syncAnswerIn, ANSWER, false],
  ["what a node says of itself", nodeInfoIn, nodes[0]!, false],
  ["a request for the history", historyRequestIn, HISTORY, false],
  ["an answer to it", historyAnswerIn, { historyVersion: 1, epoch: ID, upTo: 7 }, false],
  ["a sample", sampleIn, SAMPLE, false],
  ["what a machine has", inventoryIn, INVENTORY, false],
  ["a join request", joinRequestIn, JOIN, NO_OTHER],
  ["a join answer", joinAnswerIn, { credential: SECRET }, NO_OTHER],
] as const

describe.each(KINDS)("%s", (_, check, good, isStrict) => {
  it("is given back as it came", () => {
    expect(check(good).orThrow()).toEqual(good)
  })
  it("needs every key", () => {
    for (const key of Object.keys(good)) expect([key, why(check(without(good, key)))]).not.toEqual([key, null])
  })
  it(isStrict ? "takes no other key" : "leaves out a key that it doesn't know", () => {
    const others = [{ ...good, extra: 1 }, JSON.parse(`{"__proto__":{"x":1},${JSON.stringify(good).slice(1)}`)]
    for (const v of others) {
      expect(why(check(v))).toBe(isStrict ? "it has a key that isn't known" : null)
      if (!isStrict) expect(JSON.stringify(check(v).orThrow())).toBe(JSON.stringify(good))
    }
  })
  it("must be an object", () => {
    for (const v of [null, undefined, 1, "x", [], [good]]) expect(why(check(v))).toBe("it must be an object")
  })
  it("never throws, and never repeats what it was sent", () => {
    fc.assert(
      fc.property(fc.anything(), fc.constantFrom(...Object.keys(good)), (v, key) => {
        check(v)
        check({ ...good, [key]: v })
      }),
    )
    const mark = "SECRET-WORDS"
    for (const key of Object.keys(good)) {
      expect(String(why(check({ ...good, [key]: mark })))).not.toContain(mark)
      expect(String(why(check({ ...good, [key]: { [mark]: mark } })))).not.toContain(mark)
    }
    expect(String(why(check({ ...good, [mark]: mark })))).not.toContain(mark)
  })
})

describe("orderIn", () => {
  it("takes every action", () => {
    for (const o of [ORDER, REFRESH, COMMAND, { ...COMMAND, action: "run-command-root" }, REBOOT, UPDATE])
      expect([o.action, why(orderIn(o))]).toEqual([o.action, null])
    expect(why(orderIn({ ...REBOOT, action: "os-update" }))).toBeNull()
  })
  it("takes no other version, and says only that", () => {
    for (const actionVersion of [0, 2, "1", null])
      expect(why(orderIn({ ...ORDER, actionVersion, more: 1 }))).toBe("actionVersion is not 1")
  })
  it("takes no action that it doesn't know", () => {
    for (const action of ["shutdown", "REBOOT", "RUN-JOB", "", "toString", "__proto__", null, ["run-job"], ["reboot"]])
      expect(why(orderIn({ ...ORDER, action }))).toBe("action must be an action that version 1 knows")
  })
  it("holds each action to its own args", () => {
    expect(why(orderIn({ ...REFRESH, args: { job: "x" } }))).toBe("args has a key that isn't known")
    expect(why(orderIn({ ...ORDER, args: {} }))).toBe("args.job is not there")
    expect(why(orderIn({ ...ORDER, args: { job: "x", cwd: "/" } }))).toBe("args has a key that isn't known")
    for (const action of ["reboot", "os-update"])
      expect(why(orderIn({ ...REBOOT, action, args: { text: "x" } }))).toBe("args has a key that isn't known")
    expect(why(orderIn({ ...COMMAND, args: {} }))).toBe("args.text is not there")
    expect(why(orderIn({ ...COMMAND, args: { text: "x", root: true } }))).toMatch(/^args has a key/)
    for (const args of [null, [], "x"]) expect(why(orderIn({ ...ORDER, args }))).toBe("args must be an object")
  })
  it("takes an update to one exact version", () => {
    const fault = (version: unknown) => why(orderIn({ ...UPDATE, args: { version, integrity: INTEGRITY } }))
    const long = `1.2.3-${"a".repeat(58)}`
    for (const version of [
      "0.1.0",
      "10.20.30",
      "1.2.3-next.0",
      "1.2.3-0a.x-y",
      "1.2.3--",
      `${"9".repeat(15)}.0.0`,
      long,
    ])
      expect([version, fault(version)]).toEqual([version, null])
    const BAD = "args.version must be one exact version, such as 1.2.3 or 1.2.3-next.0, of at most 64 characters"
    for (const version of [
      ...["", "1", "1.2", "1.2.3.4", "v1.2.3", "=1.2.3", "^1.2.3", "~1.2.3", "1.2.x", "*", "latest", "next", ">=1.2.3"],
      ...["01.2.3", "1.2.03", "1.2.3-", "1.2.3-01", "1.2.3-a..b", "1.2.3-a.", "1.2.3+build", "1.2.3-Next.0", "1.2.3-é"],
      ...["1.2.3 ", " 1.2.3", "1.2.3\n", "1.2.3/..", "1.2.3-../x", "-1.2.3", "1.2.3-a_b", `${"9".repeat(16)}.0.0`],
      ...[`${long}a`, 1, null, ["1.2.3"], { toString: "1.2.3" }],
    ])
      expect([version, fault(version)]).toEqual([version, BAD])
  })
  it("takes a SHA-512 in its one spelling only", () => {
    const fault = (integrity: unknown) => why(orderIn({ ...UPDATE, args: { version: "1.2.3", integrity } }))
    const of = (byte: number): string => `sha512-${Buffer.alloc(64, byte).toString("base64")}`
    for (const byte of Array(256).keys()) expect([byte, fault(of(byte))]).toEqual([byte, null])
    const BAD = 'args.integrity must be "sha512-" and the 88 characters of a SHA-512 in base64'
    const good = of(7)
    for (const bad of [
      ...["", "sha512-", good.slice(7), good.slice(0, -1), `${good}=`, `${good} ${good}`, `${good}\n`, ` ${good}`],
      ...[
        good.replace("sha512", "sha256"),
        good.replace("sha512", "SHA512"),
        good.replace("sha512-", "sha512-_").slice(0, 95),
      ],
      // The same bytes to a reader that is not strict.
      ...[INTEGRITY.replace("Q==", "R=="), `${good}?opt`, 1, null, [good]],
    ])
      expect([bad, fault(bad)]).toEqual([bad, BAD])
  })
  it("takes an update with both of its args and no other", () => {
    const { version, integrity } = UPDATE.args
    expect(why(orderIn({ ...UPDATE, args: { version } }))).toBe("args.integrity is not there")
    expect(why(orderIn({ ...UPDATE, args: { integrity } }))).toBe("args.version is not there")
    for (const more of [{ registry: "https://registry.example" }, { text: "id" }, { name: "x" }])
      expect(why(orderIn({ ...UPDATE, args: { version, integrity, ...more } }))).toBe("args has a key that isn't known")
  })
  it("takes a job by name only", () => {
    for (const job of ["a", "9", "a-b-", "a".repeat(63)]) expect(why(orderIn({ ...ORDER, args: { job } }))).toBeNull()
    for (const job of ["", "-a", "A", "a b", "a/b", "../a", "a.b", "a;b", "a\n", "a".repeat(64), 1, ["a"]])
      expect(why(orderIn({ ...ORDER, args: { job } }))).toMatch(/^args\.job must be a job's name/)
  })
  it("takes an id in one spelling only, since the id is what stops a second run", () => {
    for (const id of [ID.toUpperCase(), ID.replaceAll("-", ""), `{${ID}}`, `${ID}\n`, ` ${ID}`, "../../x", 1, [ID]])
      expect(why(orderIn({ ...ORDER, id }))).toBe("id must be a UUID in small letters")
  })
  it("is for a host by its name", () => {
    for (const target of ["", "Box-A", "box a", "*", "../box-a", null])
      expect(why(orderIn({ ...ORDER, target }))).toBe("target must be a host's name in small letters")
  })
  it("ends after it starts, and within 24 hours", () => {
    const until = (expiresAt: unknown) => why(orderIn({ ...ORDER, expiresAt }))
    expect([until(AT + 1), until(AT + 24 * HOUR)]).toEqual([null, null])
    expect([until(AT), until(AT - 1)]).toEqual(Array(2).fill("expiresAt must be after issuedAt"))
    expect(until(AT + 24 * HOUR + 1)).toBe("expiresAt must be at most 24 hours after issuedAt")
    for (const bad of [1.5, -1, Infinity, NaN, String(AT), null])
      expect(until(bad)).toBe("expiresAt must be a whole number, 0 or more")
  })
  it("tells the first fault, and how many more there are", () => {
    expect(why(orderIn({ ...ORDER, id: 1, target: 1 }))).toBe("id must be a UUID in small letters (and 1 more)")
  })
})

describe("an approval", () => {
  const HIGH = [
    ["os-update", {}],
    ["reboot", {}],
    ["run-command", { text: "x" }],
    ["run-command-root", { text: "x" }],
    ["update-node", UPDATE.args],
  ] as const
  it("must be on each action that needs one", () => {
    for (const [action, args] of HIGH) {
      const order = { ...COMMAND, action, args }
      expect([action, isHigh(action), why(orderIn(order))]).toEqual([action, true, null])
      expect(why(orderIn(without(order, "approval")))).toBe("approval is not there")
      for (const approval of [null, true, "yes", []])
        expect(why(orderIn({ ...order, approval }))).toBe("approval must be an object")
    }
  })
  it("can't be on the others", () => {
    for (const order of [ORDER, REFRESH]) {
      expect(isHigh(order.action)).toBe(false)
      expect(why(orderIn({ ...order, approval: APPROVAL }))).toBe("it has a key that isn't known")
    }
    for (const v of ["toString", "", null, ["reboot"]]) expect(isHigh(v)).toBe(false)
  })
  it("names its batch, its time and its passkey, and no more", () => {
    const fault = (more: object) => why(orderIn({ ...COMMAND, approval: { ...APPROVAL, ...more } }))
    for (const passkey of ["a", "9", "a".repeat(32)]) expect(fault({ passkey })).toBeNull()
    for (const passkey of ["", "-a", "A", "a b", "a_b", "a".repeat(33), 1])
      expect(fault({ passkey })).toBe("approval.passkey must be a passkey's name")
    expect(fault({ batch: ID.toUpperCase() })).toBe("approval.batch must be a UUID in small letters")
    expect(fault({ at: -1 })).toBe("approval.at must be a whole number, 0 or more")
    expect(fault({ key: "x" })).toBe("approval has a key that isn't known")
    for (const key of Object.keys(APPROVAL))
      expect(why(orderIn({ ...COMMAND, approval: without(APPROVAL, key) }))).toBe(`approval.${key} is not there`)
  })
})

describe("the text of a command", () => {
  const fault = (text: unknown) => why(orderIn({ ...COMMAND, args: { text } }))
  const BAD = "args.text must be a text of 1 to 2000 bytes, with no control characters or others that can't be seen"
  it("can hold lines, tabs, and any signs and letters", () => {
    for (const text of [" ", "a\n\tb\n", `echo "$HOME" 'x' \\ \`y\` <b>&amp;</b> %s`, "é 日本 😀 \u05d0\u05d1"])
      expect([text, fault(text)]).toEqual([text, null])
  })
  it("has 1 to 2,000 bytes", () => {
    for (const text of ["x".repeat(2000), "é".repeat(1000)]) expect(fault(text)).toBeNull()
    for (const text of ["", "x".repeat(2001), "é".repeat(1000) + "x", 1, null, ["x"]]) expect(fault(text)).toBe(BAD)
  })
  it("holds no other control character", () => {
    const controls = [...Array(0x20).keys(), ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i)]
    for (const code of controls.filter((c) => c !== 0x09 && c !== 0x0a))
      expect([code, fault(`a${String.fromCharCode(code)}b`)]).toEqual([code, BAD])
  })
  it("holds nothing that changes the direction of what a page shows", () => {
    for (const code of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x061c, 0x200e, 0x200f])
      expect([code, fault(`a${String.fromCharCode(code)}b`)]).toEqual([code, BAD])
  })
  it("holds nothing that can't be seen", () => {
    const hidden = [0xad, 0x180e, 0x200b, 0x200c, 0x200d, 0x2028, 0x2029, 0x2060, 0xfeff, 0xe0001, 0xe0061]
    for (const code of hidden) expect([code, fault(`a${String.fromCodePoint(code)}b`)]).toEqual([code, BAD])
  })
  it("holds no half of a pair, which would be other bytes by the time it runs", () => {
    for (const text of ["a\ud83d", "\ude00b", "\ude00\ud83d"]) expect(fault(text)).toBe(BAD)
  })
  it("leaves room for as many orders as one answer can have", () => {
    const text = '"'.repeat(MOST_TEXT_BYTES)
    const largest = {
      ...COMMAND,
      args: { text },
      target: "x".repeat(63),
      approval: { ...APPROVAL, passkey: "x".repeat(32) },
    }
    expect(why(orderIn(largest))).toBeNull()
    const answer = { reading: `refused: ${"x".repeat(400)}`, orders: Array(MOST_AT_ONCE).fill(largest) }
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(MOST_BODY_BYTES)
  })
})

describe("a batch", () => {
  const [first, second] = BATCH.orders
  const textOf = (batch: Batch): string => batchBytes(batch).toString("utf8")
  it("has 1 to 64 orders, all of which need approval and none of which has it", () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...first, id: `${String(i).padStart(8, "0")}${ID.slice(8)}` }))
    expect([1, MOST_BATCH].map((n) => why(batchIn({ ...BATCH, orders: many(n) })))).toEqual([null, null])
    for (const orders of [[], many(MOST_BATCH + 1), null, {}])
      expect(why(batchIn({ ...BATCH, orders }))).toBe("orders must be a list of 1 to 64 orders")
    for (const [order, fault] of [
      [{ ...second, action: "refresh-reading" }, "order 2: action must be an action that needs approval"],
      [{ ...COMMAND, id: second.id }, "order 2: it has a key that isn't known"],
      [{ ...second, expiresAt: AT }, "order 2: expiresAt must be after issuedAt"],
      [{ ...second, args: { text: "x" } }, "order 2: args has a key that isn't known"],
      [null, "order 2: it must be an object"],
    ] as const)
      expect(why(batchIn({ ...BATCH, orders: [first, order] }))).toBe(fault)
  })
  it("has each order once", () => {
    expect(why(batchIn({ ...BATCH, orders: [first, { ...second, id: first.id }] }))).toBe("two orders have the same id")
  })
  it("has a nonce of 32 bytes in hex, and is of version 2", () => {
    for (const nonce of ["", "a7", "A7".repeat(32), 1])
      expect(why(batchIn({ ...BATCH, nonce }))).toBe("nonce must be 64 hex digits in small letters")
    expect(why(batchIn({ ...BATCH, batchVersion: 1 }))).toBe("batchVersion is not 2")
  })
  it("has exactly these bytes, which can't change in version 2", () => {
    const order = (id: string, rest: string): string =>
      `{"actionVersion":1,"id":"${id}",${rest},"issuedAt":1798000000000,"expiresAt":1798003600000}`
    expect(textOf(BATCH)).toBe(
      `{"batchVersion":2,"id":"5d0c7a1e-0f3b-4c52-8a94-b1e6d7f80213","nonce":"${"a7".repeat(32)}","expiresAt":1798000600000,"orders":[${[
        order("0a8f5a52-6c1e-4d3a-9f27-3d5b1c2e4a60", '"target":"box-b","action":"reboot","args":{}'),
        order(ID, '"target":"box-a","action":"run-command","args":{"text":"uname -a"}'),
      ].join(",")}]}`,
    )
    expect(batchChallenge(BATCH)).toBe("ddUefqvzxdNMloJXQ4p2I-CyARP9Y5RAoNBJRzp_FFk")
  })
  it("has the same bytes in whatever order its orders and keys come, and once they are approved", () => {
    const turned = (v: object): object => Object.fromEntries(Object.entries(v).toReversed())
    const other = { ...turned(BATCH), orders: [turned(second), turned(first)] } as unknown as Batch
    expect(textOf(other)).toBe(textOf(BATCH))
    const approved = { ...BATCH, orders: BATCH.orders.map((o) => ({ ...o, approval: APPROVAL })) }
    expect(textOf(approved)).toBe(textOf(BATCH))
    const ids = fc.uniqueArray(fc.uuid({ version: 4 }), { minLength: 2, maxLength: 8 })
    fc.assert(
      fc.property(ids, (all) => {
        const orders = all.map((id) => ({ ...first, id }))
        expect(textOf({ ...BATCH, orders: orders.toReversed() })).toBe(textOf({ ...BATCH, orders }))
      }),
    )
  })
  it("has other bytes, and another challenge, when anything in it is another", () => {
    const orders = (more: object) => ({ ...BATCH, orders: [{ ...first, ...more }, second] }) as unknown as Batch
    const others: ReadonlyArray<Batch> = [
      { ...BATCH, id: ID },
      { ...BATCH, nonce: `b${BATCH.nonce.slice(1)}` },
      { ...BATCH, expiresAt: BATCH.expiresAt + 1 },
      { ...BATCH, orders: [first] },
      ...[{ id: ID.replace("0b", "0c") }, { target: "box-c" }, { action: "run-command-root" }].map(orders),
      ...[{ args: { text: "uname -a " } }, { issuedAt: AT + 1 }, { expiresAt: AT + HOUR + 1 }].map(orders),
    ]
    for (const b of others) expect(why(batchIn(b))).toBeNull()
    expect(new Set([BATCH, ...others].map(textOf)).size).toBe(others.length + 1)
    expect(new Set([BATCH, ...others].map(batchChallenge)).size).toBe(others.length + 1)
  })
  it("has other bytes for another version, and for another hash", () => {
    const of = (version: string, integrity: string): string =>
      textOf({ ...BATCH, orders: [{ ...first, action: "update-node", args: { version, integrity } }] })
    const all = [of("1.2.3", INTEGRITY), of("1.2.4", INTEGRITY), of("1.2.3", INTEGRITY.replace("Q==", "g=="))]
    expect(new Set(all).size).toBe(3)
  })
  it("has all of the args of every action in what is signed", () => {
    for (const o of Object.values(waitingOrders)) {
      expect([o.action, signedArgs(o)]).toEqual([o.action, o.args])
      expect(textOf({ ...BATCH, orders: [o] })).toContain(`"args":${JSON.stringify(o.args)}`)
    }
  })
  it("has another challenge for every other text", () => {
    const of = (text: string): string => batchChallenge({ ...BATCH, orders: [{ ...first, args: { text } }] })
    const text = fc.string({ unit: "binary", minLength: 1 })
    fc.assert(
      fc.property(text, text, (a, b) => {
        expect(of(a) === of(b)).toBe(a === b)
      }),
    )
  })
})

describe("the fixtures", () => {
  it("are all good messages, with every action among them", () => {
    for (const o of orders) expect([o.action, orderIn(o).orThrow()]).toEqual([o.action, o])
    for (const r of results) expect(resultIn(r).orThrow()).toEqual(r)
    for (const r of syncRequests) expect(syncRequestIn(r).orThrow()).toEqual(r)
    const [, { reading }] = syncRequests as [SyncRequest, SyncRequest]
    expect(why(hostReadingIn(reading, "box-a", AT))).toBeNull()
    for (const n of nodes) expect(nodeInfoIn(n).orThrow()).toEqual(n)
    for (const a of syncAnswers) expect(syncAnswerIn(a).orThrow()).toEqual(a)
    const all: Readonly<Record<HighAction, WaitingOrder>> = waitingOrders
    for (const [action, o] of Object.entries(all)) expect([o.action, isHigh(action)]).toEqual([action, true])
  })
  it.each(batches)("have the exact bytes of a batch: $name", ({ batch, bytes, challenge }) => {
    expect(batchIn(batch).orThrow()).toEqual(batch)
    expect(batchBytes(batch).toString("utf8")).toBe(bytes)
    expect(batchChallenge(batch)).toBe(challenge)
  })
})

describe("the time limits", () => {
  it("are these", () => {
    expect([BATCH_LIFE_MS, RUN_COMMAND_MOST_MS, OS_UPDATE_MOST_MS]).toEqual([HOUR / 6, HOUR / 6, HOUR])
  })
})

describe("resultIn", () => {
  it("takes each state", () => {
    const stopped = { ...FAILED, why: "the node stopped while it ran", exitCode: null, startedAt: null, tail: null }
    for (const r of [DONE, { ...DONE, exitCode: null, tail: null }, FAILED, stopped, REFUSED])
      expect(why(resultIn(r))).toBeNull()
    expect(why(resultIn({ ...DONE, state: "expired" }))).toBe('state must be "done", "failed" or "refused"')
  })
  it("has a reason when it isn't done, and only then", () => {
    const fault = "why must be null when it is done, and only then"
    expect(why(resultIn({ ...DONE, why: "x" }))).toBe(fault)
    expect(why(resultIn({ ...FAILED, why: null }))).toBe(fault)
    expect(why(resultIn({ ...REFUSED, why: null }))).toBe(fault)
  })
  it("has a reason of one line", () => {
    expect(why(resultIn({ ...FAILED, why: "x".repeat(200) }))).toBeNull()
    for (const bad of ["", " ", "a\nb", "a\u001b[2J", "a\u0085b", "a\u2028b", "x".repeat(201), 1])
      expect(why(resultIn({ ...FAILED, why: bad }))).toBe("why must be one line of 1 to 200 characters")
  })
  it("is not done when the program said otherwise, or never started", () => {
    expect(why(resultIn({ ...DONE, exitCode: 1 }))).toBe("exitCode must be 0 or null when it is done")
    expect(why(resultIn({ ...DONE, startedAt: null }))).toBe("startedAt must be there when it is done")
  })
  it("ran nothing when it was refused", () => {
    for (const more of [{ startedAt: AT }, { exitCode: 0 }, { tail: "" }])
      expect(why(resultIn({ ...REFUSED, ...more }))).toBe(
        "startedAt, exitCode and tail must be null when it was refused",
      )
  })
  it("is taken when the clock was set back while the job ran", () => {
    expect(why(resultIn({ ...DONE, endedAt: AT - HOUR }))).toBeNull()
  })
  it("counts a tail in bytes, not in characters", () => {
    expect(why(resultIn({ ...DONE, tail: "x".repeat(2000) }))).toBeNull()
    expect(why(resultIn({ ...DONE, tail: "é".repeat(1000) }))).toBeNull()
    for (const tail of ["x".repeat(2001), "é".repeat(1001)])
      expect(why(resultIn({ ...DONE, tail }))).toBe("tail must be a text of at most 2000 bytes")
  })
})

describe("what a node says of itself", () => {
  const fault = (more: object) => why(nodeInfoIn({ ...nodes[0]!, ...more }))
  it("comes in a sync, where it is left to be checked by itself", () => {
    for (const node of [nodes[0], null, "x", { bad: true }])
      expect(syncRequestIn({ ...SYNC, node, more: 1 }).orThrow()).toEqual({ ...SYNC, node })
    expect("node" in syncRequestIn(SYNC).orThrow()).toBe(false)
  })
  it("has no key that isn't known by the time it is kept, however deep", () => {
    const { runtime, update } = nodes[0]!
    const more = { ...nodes[0]!, runtime: { ...runtime, extra: 1 }, update: { ...update, extra: 1 }, extra: 1 }
    expect(nodeInfoIn(more).orThrow()).toEqual(nodes[0])
  })
  it("can name actions that this version doesn't know, and at most 32", () => {
    expect(fault({ capabilities: ["brand-new", ...Array(31).fill("reboot")] })).toBeNull()
    expect(fault({ capabilities: [] })).toBeNull()
    for (const capabilities of [
      Array(33).fill("reboot"),
      ["Reboot"],
      ["a b"],
      [""],
      ["-a"],
      [1],
      [["reboot"]],
      "reboot",
      {},
    ])
      expect(fault({ capabilities })).toBe("capabilities must be a list of at most 32 names of actions")
  })
  it("holds each of its parts to a shape", () => {
    for (const more of [
      ...[{ programVersion: "latest" }, { contract: -1 }, { contract: "1" }, { runtime: null }, { helperVersion: 1.5 }],
      ...[{ launcherVersion: "1" }, { update: { state: "done", version: "1.2.3" } }, { update: { state: "trial" } }],
      ...[{ update: { state: "trial", version: "x" } }, { runtime: { node: "a\nb", platform: "linux", arch: "x64" } }],
      ...[
        { runtime: { node: "24.15.0", platform: "<b>", arch: "x64" } },
        { runtime: { node: "24.15.0", arch: "x64" } },
      ],
    ])
      expect([more, fault(more)]).not.toEqual([more, null])
  })
  it("is near enough for orders one contract behind and one ahead", () => {
    expect([0, 1, 2, 3].map(isNear)).toEqual([true, true, true, false])
  })
})

describe("the two envelopes", () => {
  it("leave what they carry to be checked by itself", () => {
    const odd = [null, 1, { any: "thing" }]
    expect(syncRequestIn({ ...SYNC, reading: { bad: true }, results: odd }).orThrow().results).toEqual(odd)
    expect(syncAnswerIn({ ...ANSWER, orders: odd }).orThrow().orders).toEqual(odd)
  })
  it("carry at most 32", () => {
    const most = Array(MOST_AT_ONCE).fill(null)
    expect(why(syncRequestIn({ ...SYNC, results: most }))).toBeNull()
    expect(why(syncAnswerIn({ ...ANSWER, orders: most }))).toBeNull()
    expect(why(syncRequestIn({ ...SYNC, results: [...most, null] }))).toBe(
      "results must be a list of at most 32 results",
    )
    expect(why(syncAnswerIn({ ...ANSWER, orders: [...most, null] }))).toBe("orders must be a list of at most 32 orders")
  })
  it("say what became of the reading", () => {
    for (const reading of ["kept", "none", "refused: it is old"])
      expect(why(syncAnswerIn({ ...ANSWER, reading }))).toBeNull()
    for (const reading of ["", "refused", "refused: ", "refused: a\nb", "Kept", null, `refused: ${"x".repeat(500)}`])
      expect(why(syncAnswerIn({ ...ANSWER, reading }))).toBe('reading must be "kept", "none" or "refused: " and why')
  })
  it("take no other version", () => {
    expect(why(syncRequestIn({ ...SYNC, syncVersion: 2 }))).toBe("syncVersion is not 1")
    expect(why(joinRequestIn({ ...JOIN, joinVersion: 2 }))).toBe("joinVersion is not 1")
  })
})

describe("a secret", () => {
  it("is 32 bytes in hex, which no command line takes for an option", () => {
    for (const bad of ["", "5e", SECRET.toUpperCase(), `${SECRET}\n`, `${SECRET}00`, `-${SECRET.slice(1)}`, 1]) {
      expect(why(joinRequestIn({ ...JOIN, token: bad }))).toBe("token must be 64 hex digits in small letters")
      expect(why(joinAnswerIn({ credential: bad }))).toBe("credential must be 64 hex digits in small letters")
    }
  })
})

describe("idIn", () => {
  it("finds the id of a bad order, so that it can be answered", () => {
    expect(idIn({ id: ID, action: "reboot" }).orNull()).toBe(ID)
  })
  it("finds none that could name another file", () => {
    for (const v of [{ id: "../x" }, { id: ID.toUpperCase() }, { id: [ID] }, {}, null, ID, [ID]])
      expect(idIn(v).isEmpty).toBe(true)
  })
})

describe("tailOf", () => {
  const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
  it("keeps all of what is short, and the end of what is long", () => {
    expect(tailOf(bytes(""))).toBe("")
    expect(tailOf(bytes("a\nb\n"))).toBe("a\nb\n")
    expect(tailOf(bytes(`first${"x".repeat(1996)}last`))).toBe(`${"x".repeat(1996)}last`)
  })
  it("starts where a character starts", () => {
    expect(tailOf(bytes("€".repeat(1000)))).toBe("€".repeat(666))
  })
  it("always fits in a result, whatever was printed", () => {
    const fits = (printed: Uint8Array): void => {
      expect(why(resultIn({ ...DONE, tail: tailOf(printed) }))).toBeNull()
    }
    for (const byte of [0x00, 0x80, 0xbf, 0xc3, 0xf0, 0xff]) fits(new Uint8Array(5000).fill(byte))
    fc.assert(fc.property(fc.uint8Array({ minLength: 1900, maxLength: 4500 }), fits))
  })
  it("leaves room for one result and the largest reading in one body", () => {
    const largest = { ...FAILED, why: '"'.repeat(200), tail: "\u0000".repeat(MOST_TAIL_BYTES) }
    expect(why(resultIn(largest))).toBeNull()
    expect(JSON.stringify({ ...SYNC, results: [largest] }).length + 64 * 1024).toBeLessThan(MOST_BODY_BYTES)
  })
})

describe("the helper that a node would install", () => {
  it("is a whole number, and an earlier node says nothing of it", () => {
    expect("helperWanted" in nodeInfoIn(nodes[0]).orThrow()).toBe(false)
    expect(nodeInfoIn({ ...nodes[0]!, helperWanted: 2 }).orThrow().helperWanted).toBe(2)
    for (const helperWanted of [null, -1, 1.5, "1", undefined])
      expect(why(nodeInfoIn({ ...nodes[0]!, helperWanted }))).toBe("helperWanted must be a whole number, 0 or more")
  })
})

describe("a history", () => {
  it("is of version 1, and else only that is told", () => {
    expect(why(historyRequestIn({ ...HISTORY, historyVersion: 2, epoch: 1 }))).toBe("historyVersion is not 1")
    expect(why(historyAnswerIn({ historyVersion: 2 }))).toBe("historyVersion is not 1")
  })
  it("brings at most 500 samples, and a bad one doesn't spoil the others", () => {
    const samples = Array(MOST_SAMPLES).fill("bad")
    expect(why(historyRequestIn({ ...HISTORY, samples }))).toBeNull()
    expect(why(historyRequestIn({ ...HISTORY, samples: [...samples, SAMPLE] }))).toBe(
      "samples must be a list of at most 500 samples",
    )
    expect(why(historyRequestIn({ ...HISTORY, inventory: "bad", heal: 1 }))).toBeNull()
  })
  it("may tell its changes, and one without them is taken as it was before", () => {
    const { changes, ...old } = historyRequestIn({ ...HISTORY, changes: [CHANGE] }).orThrow()
    // A hub of before the changes reads the same as it always did, since it passes over what it doesn't know.
    expect([changes, old]).toEqual([[CHANGE], HISTORY])
    expect("changes" in historyRequestIn(HISTORY).orThrow()).toBe(false)
    expect(historyRequestIn({ ...HISTORY, changes: null }).orThrow().changes).toBeNull()
    // Bad ones don't hold up the rest.
    for (const bad of ["bad", 1, Array(MOST_CHANGES + 1).fill(CHANGE)])
      expect(why(historyRequestIn({ ...HISTORY, changes: bad }))).toBeNull()
  })
  it("may tell its counts, and one without them is taken as it was before", () => {
    const { counts, ...old } = historyRequestIn({ ...HISTORY, counts: COUNTS }).orThrow()
    expect([counts, old]).toEqual([COUNTS, HISTORY])
    expect("counts" in historyRequestIn(HISTORY).orThrow()).toBe(false)
    expect(historyRequestIn({ ...HISTORY, counts: null }).orThrow().counts).toBeNull()
    for (const bad of ["bad", 1, [], { at: AT }]) expect(why(historyRequestIn({ ...HISTORY, counts: bad }))).toBeNull()
  })
  it("fits in one body when it is as long as it can be", () => {
    const [most, name] = [Number.MAX_SAFE_INTEGER, "a".repeat(63)]
    const shares = { cpu: 99.9, ram: 99.9, disk: 99.9, gpu: 99.9, vram: 99.9 }
    const longest = {
      ...{ ...HISTORY, samples: Array(MOST_SAMPLES).fill({ seq: most, at: most, ...shares }) },
      inventory: {
        ...{ at: most, osRelease: '"'.repeat(64) },
        tools: Array(MOST_TOOLS).fill({ name, version: "1".repeat(32) }),
      },
      heal: Array(MOST_RULES).fill({ name, state: "gave-up", failures: most, ranToday: most, lastRanAt: most }),
      changes: Array(MOST_CHANGES).fill({ at: most, kind: name, name, value: '"'.repeat(64), there: false }),
      counts: {
        at: most,
        rows: Array(MOST_COUNTS).fill({ kind: name, agent: name, items: MOST_COUNT, total: MOST_COUNT }),
      },
    }
    expect(longest.samples.every((s) => sampleIn(s).isRight())).toBe(true)
    expect([why(inventoryIn(longest.inventory)), why(healIn(longest.heal)), why(changesIn(longest.changes))]).toEqual([
      null,
      null,
      null,
    ])
    expect(why(countsIn(longest.counts))).toBeNull()
    expect(Buffer.byteLength(JSON.stringify(longest))).toBeLessThan(MOST_BODY_BYTES)
  })
  it("answers with a whole number, and 0 for nothing", () => {
    const fault = (upTo: unknown) => why(historyAnswerIn({ historyVersion: 1, epoch: ID, upTo }))
    expect(fault(0)).toBeNull()
    for (const upTo of [-1, 1.5, "1", null]) expect(fault(upTo)).toBe("upTo must be a whole number, 0 or more")
  })
})

describe("an answer to a history", () => {
  const ANSWERED = { historyVersion: 1, epoch: ID, upTo: 7 }
  it("may say that the counts were kept, with or without the changes, and any other word is as none", () => {
    for (const said of [{ counts: "kept" }, { changes: "kept", counts: "kept" }])
      expect(historyAnswerIn({ ...ANSWERED, ...said }).orThrow()).toEqual({ ...ANSWERED, ...said })
    for (const counts of ["later", "", null, true, 1, ["kept"], {}, undefined])
      expect(Object.entries(historyAnswerIn({ ...ANSWERED, counts }).orThrow())).toEqual(Object.entries(ANSWERED))
  })
  it("may say that the changes were kept, and any other word is as none", () => {
    expect(historyAnswerIn({ ...ANSWERED, changes: "kept" }).orThrow()).toEqual({ ...ANSWERED, changes: "kept" })
    for (const changes of ["later", "", null, true, 1, ["kept"], {}, undefined])
      expect(Object.entries(historyAnswerIn({ ...ANSWERED, changes }).orThrow())).toEqual(Object.entries(ANSWERED))
  })
})

describe("a sample", () => {
  it("has a number from 1 on, since 0 in an answer is nothing", () => {
    for (const seq of [0, -1, 1.5, "1", null, 2 ** 53])
      expect(why(sampleIn({ ...SAMPLE, seq }))).toBe("seq must be a whole number, 1 or more")
  })
  it.each(["cpu", "ram", "disk", "gpu", "vram"])("has %s as a percent with one decimal, or null", (key) => {
    for (const good of [0, 0.1, 33.3, 98.7, 99.9, 100, null])
      expect(why(sampleIn({ ...SAMPLE, [key]: good }))).toBeNull()
    for (const bad of [-0.1, 100.1, 12.34, Number.NaN, Number.POSITIVE_INFINITY, "12", [1]])
      expect(why(sampleIn({ ...SAMPLE, [key]: bad }))).toBe(
        `${key} must be a percent from 0 to 100 with at most one decimal`,
      )
  })
})

describe("what a machine has", () => {
  const fault = (more: object) => why(inventoryIn({ ...INVENTORY, ...more }))
  it("names at most 64 tools, or none when that is turned off", () => {
    expect([fault({ tools: null }), fault({ tools: [] }), fault({ tools: Array(MOST_TOOLS).fill(TOOL) })]).toEqual([
      ...[null, null, null],
    ])
    expect(fault({ tools: Array(MOST_TOOLS + 1).fill(TOOL) })).toBe("tools must be a list of at most 64 tools")
  })
  it("takes a name and a version of a tool, and no path, no sentence and no markup", () => {
    for (const version of ["24.15.0", "3.13.5+dfsg-2", "v1", "1".repeat(32), null])
      expect(fault({ tools: [{ name: "a-tool", version }] })).toBeNull()
    for (const version of ["", "1".repeat(33), "git version 2", "/usr/bin", "<b>", "1\n2", "~1", "é", 1])
      expect(fault({ tools: [TOOL, { name: "a-tool", version }] })).toBe(
        "tools[1].version must be 1 to 32 letters, digits, dots, pluses and dashes",
      )
    for (const name of ["", "Node", "/bin/node", "a b", "-a", "a".repeat(64), null])
      expect(fault({ tools: [{ name, version: null }] })).toBe(
        "tools[0].name must be a name in small letters, digits and dashes",
      )
    for (const tool of [null, "node", []]) expect(fault({ tools: [tool] })).toBe("tools[0] must be an object")
    expect(fault({ tools: [{ name: "node" }] })).toBe("tools[0].version is not there")
  })
  it("takes a release of 64 plain characters at most, or none", () => {
    for (const osRelease of [null, "macOS 26.1", "x".repeat(64), "<b>"]) expect(fault({ osRelease })).toBeNull()
    for (const osRelease of ["", " ", "x".repeat(65), "a\nb", "é", "a\u202eb", 13])
      expect(fault({ osRelease })).toBe("osRelease must be one line of 1 to 64 plain characters")
  })
  it("has no key that isn't known by the time it is kept, also in a tool", () => {
    const more = { ...INVENTORY, path: "/x", tools: [{ ...TOOL, path: "/x" }] }
    expect(inventoryIn(more).orThrow()).toEqual(INVENTORY)
  })
})

describe("the sessions of a request", () => {
  const TOKENS = { model: "m", input: 1, output: 2, cacheRead: 3, cacheWrite5m: 4, cacheWrite1h: 5, cacheWrite: 6 }
  const ROW = {
    ...{ seq: 1, agent: "claude", id: "one", startedAt: 1, lastAt: 2, last: "said", startedBy: "person" },
    ...{ asked: 1, replies: 2, helpers: 0, tokens: [TOKENS] },
  }
  const fault = (more: object) => why(sessionRowIn({ ...ROW, ...more }))
  it("have an epoch and at most 100 rows, and each row is checked by itself", () => {
    expect(sessionsIn({ epoch: ID, after: 0, rows: [1, "x"], later: 1 }).orThrow()).toEqual({
      epoch: ID,
      after: 0,
      rows: [1, "x"],
    })
    expect(why(sessionsIn({ epoch: ID, after: 0, rows: Array(MOST_SESSION_ROWS).fill(ROW) }))).toBeNull()
    for (const rows of [Array(MOST_SESSION_ROWS + 1).fill(ROW), null, {}])
      expect(why(sessionsIn({ epoch: ID, after: 0, rows }))).toBe("sessions.rows must be a list of at most 100 rows")
    expect(why(sessionsIn({ epoch: "x", after: 0, rows: [] }))).toBe("sessions.epoch must be a UUID in small letters")
    expect(why(sessionsIn({ epoch: ID, rows: [] }))).toBe("sessions.after is not there")
    for (const after of [-1, 1.5, "1", null])
      expect(why(sessionsIn({ epoch: ID, after, rows: [] }))).toBe("sessions.after must be a whole number, 0 or more")
    for (const v of [null, [], "x"]) expect(why(sessionsIn(v))).toBe("sessions must be an object")
  })
  it("say whose times they have, when these are not the session's own, and by no other word", () => {
    const row = { ...ROW, last: null, startedBy: null, asked: 0, timesFrom: "helpers" }
    expect(sessionRowIn(row).orThrow()).toEqual(row)
    expect(sessionRowIn({ ...row, project: "shop" }).orThrow()).toEqual({ ...row, project: "shop" })
    expect(sessionRowIn(ROW).orThrow()).not.toHaveProperty("timesFrom")
    for (const timesFrom of ["copy", "", null, true, undefined])
      expect(fault({ timesFrom })).toBe('timesFrom must be "helpers"')
  })
  it("have all keys in each row but the project, which has a plain name when it is there", () => {
    expect(sessionRowIn(ROW).orThrow()).toEqual(ROW)
    expect(sessionRowIn({ ...ROW, project: "shop" }).orThrow()).toEqual({ ...ROW, project: "shop" })
    for (const key of Object.keys(ROW)) expect(why(sessionRowIn(without(ROW, key)))).toBe(`${key} is not there`)
    for (const project of ["Shop", "/srv/shop", "", null, 1])
      expect(fault({ project })).toBe("project must be a name in small letters, digits and dashes")
    for (const nothing of [{ last: null }, { startedBy: null }, { replies: null }, { tokens: [] }])
      expect(fault(nothing)).toBeNull()
    for (const bad of [
      ...[{ seq: 0 }, { agent: "A b" }, { id: "a/b" }, { id: "a".repeat(101) }, { id: null }, { startedAt: null }],
      ...[{ lastAt: -1 }, { last: "else" }, { startedBy: "said" }, { asked: 1.5 }, { replies: -1 }, { helpers: null }],
      ...[{ tokens: null }, { tokens: Array(17).fill(TOKENS) }, { tokens: [{ ...TOKENS, model: "two words" }] }],
      ...Object.keys(TOKENS).map((key) => ({ tokens: [without(TOKENS, key)] })),
    ])
      expect([bad, fault(bad)]).toEqual([bad, expect.stringContaining(Object.keys(bad)[0]!)])
  })
  it("have no path as the name of a model", () => {
    const named = (model: string) => fault({ tokens: [{ ...TOKENS, model }] })
    for (const good of ["model-a", "maker/model-a:1b", "maker.model[1m]@2"])
      expect([good, named(good)]).toEqual([good, null])
    for (const bad of ["/srv/models/a.gguf", "./a", "../a", "file:///srv/a", "c:/models/a"])
      expect([bad, named(bad)]).toEqual([bad, expect.stringContaining("and no path")])
  })
  it("have no key that isn't known by the time they are kept, and never repeat what was sent", () => {
    const more = { ...ROW, folder: "/srv/a", tokens: [{ ...TOKENS, price: 1 }] }
    expect(sessionRowIn(more).orThrow()).toEqual(ROW)
    fc.assert(fc.property(fc.anything(), (v) => void [sessionsIn(v), sessionRowIn(v), fault({ tokens: v })]))
    const mark = "SECRET-WORDS\n"
    for (const key of [...Object.keys(ROW), "project", "timesFrom", mark])
      expect(String(fault({ [key]: mark }))).not.toContain("SECRET")
    expect(String(fault({ tokens: [{ ...TOKENS, model: mark, [mark]: mark }] }))).not.toContain("SECRET")
  })
  it("may be in a request and an answer, and a bad word of them costs nothing of the rest", () => {
    expect("sessions" in historyRequestIn(HISTORY).orThrow()).toBe(false)
    expect(historyRequestIn({ ...HISTORY, sessions: "bad" }).orThrow()).toEqual({ ...HISTORY, sessions: "bad" })
    const answer = { historyVersion: 1, epoch: ID, upTo: 3 }
    const sessions = { epoch: ID, upTo: 9 }
    expect(historyAnswerIn({ ...answer, sessions: { ...sessions, later: 1 } }).orThrow()).toEqual({
      ...answer,
      sessions,
    })
    for (const bad of ["kept", null, [], { epoch: ID }, { ...sessions, upTo: -1 }, { ...sessions, epoch: "x" }])
      expect(historyAnswerIn({ ...answer, sessions: bad }).orThrow()).toEqual(answer)
  })
})

describe("the counts of what a machine has", () => {
  const [ROW] = COUNTS.rows
  const fault = (more: object) => why(countsIn({ at: AT, rows: [ROW, { ...ROW, ...more }] }))
  it("have a time and at most 64 rows, and may have none", () => {
    expect(countsIn(COUNTS).orThrow()).toEqual(COUNTS)
    expect(countsIn({ at: 0, rows: [] }).orThrow()).toEqual({ at: 0, rows: [] })
    expect(why(countsIn({ at: AT, rows: Array(MOST_COUNTS).fill(ROW) }))).toBeNull()
    for (const rows of [Array(MOST_COUNTS + 1).fill(ROW), null, {}, "x"])
      expect(why(countsIn({ at: AT, rows }))).toBe("counts.rows must be a list of at most 64 rows")
    for (const v of [null, "x", []]) expect(why(countsIn(v))).toBe("counts must be an object")
    for (const at of [-1, 1.5, "1", null, 2 ** 53])
      expect(why(countsIn({ ...COUNTS, at }))).toBe("counts.at must be a whole number, 0 or more")
    for (const key of Object.keys(COUNTS))
      expect(why(countsIn(without(COUNTS, key)))).toBe(`counts.${key} is not there`)
    for (const key of Object.keys(ROW))
      expect(why(countsIn({ at: AT, rows: [without(ROW, key)] }))).toBe(`counts.rows[0].${key} is not there`)
  })
  it("may be of a kind and an agent that isn't known, but only with plain names", () => {
    expect(fault({ kind: "a-later-kind", agent: "another" })).toBeNull()
    const must = "must be a name in small letters, digits and dashes"
    for (const bad of ["", "Repo", "/srv/a", "a/b", "a b", "-a", "a\n", "a".repeat(64), 1]) {
      expect(fault({ kind: bad })).toBe(`counts.rows[1].kind ${must}`)
      expect(fault({ agent: bad })).toBe(`counts.rows[1].agent ${must}`)
    }
    expect([fault({ agent: null }), fault({ kind: null })]).toEqual([null, `counts.rows[1].kind ${must}`])
  })
  it("have whole numbers from 0 to a million", () => {
    for (const good of [0, 1, MOST_COUNT]) expect(fault({ items: good, total: good })).toBeNull()
    expect(fault({ total: null })).toBeNull()
    for (const bad of [-1, 1.5, "1", MOST_COUNT + 1, Number.NaN, true])
      for (const key of ["items", "total"])
        expect(fault({ [key]: bad })).toBe(`counts.rows[1].${key} must be a whole number from 0 to 1000000`)
    expect(fault({ items: null })).toContain("items must be")
  })
  it("have no key that isn't known by the time they are kept", () => {
    const more = { at: AT, host: "x", rows: [{ ...ROW, name: "/srv/a" }] }
    expect(countsIn(more).orThrow()).toEqual({ at: AT, rows: [ROW] })
  })
  it("never throw, and never repeat what was sent", () => {
    fc.assert(fc.property(fc.anything(), (v) => void [countsIn(v), countsIn({ at: 1, rows: v }), fault({ items: v })]))
    const mark = "SECRET-WORDS\n"
    for (const v of [
      mark,
      { at: mark, rows: mark },
      { at: 1, rows: [{ kind: mark, agent: mark, items: mark, total: mark }] },
    ])
      expect(String(why(countsIn(v)))).not.toContain("SECRET")
  })
})

describe("the changes of what a machine has", () => {
  const fault = (more: object) => why(changesIn([CHANGE, { ...CHANGE, ...more }]))
  it("are at most 200, and one bad row spoils them all", () => {
    expect(changesIn([]).orThrow()).toEqual([])
    expect(changesIn(Array(MOST_CHANGES).fill(CHANGE)).orThrow()).toHaveLength(200)
    for (const v of [Array(MOST_CHANGES + 1).fill(CHANGE), null, undefined, {}, "x"])
      expect(why(changesIn(v))).toBe("changes must be a list of at most 200 changes")
    for (const v of [null, "x", []]) expect(why(changesIn([CHANGE, v]))).toBe("changes[1] must be an object")
    for (const key of Object.keys(CHANGE))
      expect(why(changesIn([without(CHANGE, key)]))).toBe(`changes[0].${key} is not there`)
  })
  it("are given back as they came, also when a clock was set back", () => {
    const some = [CHANGE, { ...CHANGE, at: 0, value: null }, { ...CHANGE, at: 5, value: null, there: false }]
    expect(changesIn(some).orThrow()).toEqual(some)
  })
  it("have a time, plain names, a plain value or none, and whether it is there", () => {
    for (const value of [null, "macOS 26.1", "x".repeat(64), "3.13.5+dfsg-2"]) expect(fault({ value })).toBeNull()
    for (const value of ["", " ", "x".repeat(65), "a\nb", "é", "a\u202eb", 13, undefined])
      expect(fault({ value })).toBe("changes[1].value must be one line of 1 to 64 plain characters")
    for (const key of ["kind", "name"]) {
      expect(fault({ [key]: "a".repeat(63) })).toBeNull()
      for (const bad of ["", "Node", "/bin/node", "a b", "-a", "a".repeat(64), null, 1])
        expect(fault({ [key]: bad })).toBe(`changes[1].${key} must be a name in small letters, digits and dashes`)
    }
    for (const at of [-1, 1.5, "1", null, 2 ** 53])
      expect(fault({ at })).toBe("changes[1].at must be a whole number, 0 or more")
    for (const there of [0, 1, "true", null]) expect(fault({ there })).toBe("changes[1].there must be true or false")
  })
  it("have no key that isn't known by the time they are kept", () => {
    expect(changesIn([{ ...CHANGE, path: "/x" }]).orThrow()).toEqual([CHANGE])
  })
  it("never throw, and never repeat what was sent", () => {
    fc.assert(fc.property(fc.anything(), (v) => void [changesIn(v), changesIn([v]), fault({ value: v })]))
    const mark = "SECRET-WORDS\n"
    for (const v of [mark, [mark], [{ ...CHANGE, value: mark, kind: mark, name: mark, there: mark, [mark]: mark }]])
      expect(String(why(changesIn(v)))).not.toContain("SECRET")
  })
})

describe("the rules by which a machine mends itself", () => {
  it("are at most 8, and may be none", () => {
    expect([healIn([]).orThrow(), healIn(Array(MOST_RULES).fill(RULE)).orThrow().length]).toEqual([[], 8])
    for (const v of [Array(MOST_RULES + 1).fill(RULE), null, {}, "x"])
      expect(why(healIn(v))).toBe("heal must be a list of at most 8 rules")
  })
  it("come with a state that is known, and numbers", () => {
    for (const state of ["ok", "failing", "gave-up", "off"]) expect(why(healIn([{ ...RULE, state }]))).toBeNull()
    expect(why(healIn([{ ...RULE, lastRanAt: null }]))).toBeNull()
    for (const [key, bad] of [
      ...[
        ["state", "fine"],
        ["state", null],
        ["name", "Web"],
        ["failures", -1],
        ["ranToday", null],
      ],
      ...[["lastRanAt", "x"]],
    ] as const) {
      const said = why(healIn([RULE, { ...RULE, [key]: bad }]))
      expect(said).toMatch(new RegExp(`^heal\\[1\\]\\.${key} must be `))
    }
    for (const key of Object.keys(RULE)) expect(why(healIn([without(RULE, key)]))).toBe(`heal[0].${key} is not there`)
  })
  it("never say what they run, by the time they are kept", () => {
    expect(healIn([{ ...RULE, fix: "restart-web", command: ["/bin/x"] }]).orThrow()).toEqual([RULE])
  })
  it("never throw, and never repeat what was sent", () => {
    fc.assert(
      fc.property(fc.anything(), (v) => void [healIn(v), healIn([v]), inventoryIn({ ...INVENTORY, tools: [v] })]),
    )
    const mark = "SECRET-WORDS"
    for (const v of [mark, [mark], [{ ...RULE, state: mark, [mark]: mark }]])
      expect(String(why(healIn(v)))).not.toContain(mark)
    expect(String(why(inventoryIn({ ...INVENTORY, tools: [{ name: mark, version: mark }] })))).not.toContain(mark)
  })
})
