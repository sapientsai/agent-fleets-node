/** What a hub and a node say to each other. Every host, job and secret here is made up. */
import * as fc from "fast-check"
import type { Either } from "functype"
import { describe, expect, it } from "vitest"

import {
  type Batch,
  BATCH_LIFE_MS,
  batchBytes,
  batchChallenge,
  batchIn,
  idIn,
  isHigh,
  joinAnswerIn,
  joinRequestIn,
  MOST_AT_ONCE,
  MOST_BATCH,
  MOST_BODY_BYTES,
  MOST_TAIL_BYTES,
  MOST_TEXT_BYTES,
  orderIn,
  OS_UPDATE_MOST_MS,
  resultIn,
  RUN_COMMAND_MOST_MS,
  syncAnswerIn,
  syncRequestIn,
  tailOf,
} from "../src/contract"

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
const BATCH = {
  ...{ batchVersion: 1, id: APPROVAL.batch, nonce: "a7".repeat(32), expiresAt: AT + HOUR / 6 },
  orders: [WAITING, { ...WAITING, id: ID.replace("0b", "0a"), target: "box-b", action: "reboot", args: {} }],
} as const satisfies Batch
const DONE = { id: ID, state: "done", why: null, exitCode: 0, startedAt: AT, endedAt: AT + 5, tail: "ok\n" }
const FAILED = { ...DONE, state: "failed", why: "it ended with 3", exitCode: 3 }
const REFUSED = { ...DONE, state: "refused", why: "denied here", exitCode: null, startedAt: null, tail: null }
const SYNC = { syncVersion: 1, reading: null, results: [] }
const ANSWER = { reading: "none", orders: [] }
const JOIN = { joinVersion: 1, token: SECRET, host: "box-a" }

/** Why it was refused, or null when it was taken. */
const why = (e: Either<Error, unknown>): string | null =>
  e.fold<string | null>(
    (error) => error.message,
    () => null,
  )
const without = (v: object, key: string): object => Object.fromEntries(Object.entries(v).filter(([k]) => k !== key))

const KINDS = [
  ["an order", orderIn, ORDER],
  ["an approved order", orderIn, COMMAND],
  ["a batch", batchIn, BATCH],
  ["a result", resultIn, DONE],
  ["a sync request", syncRequestIn, SYNC],
  ["a sync answer", syncAnswerIn, ANSWER],
  ["a join request", joinRequestIn, JOIN],
  ["a join answer", joinAnswerIn, { credential: SECRET }],
] as const

describe.each(KINDS)("%s", (_, check, good) => {
  it("is given back as it came", () => {
    expect(check(good).orThrow()).toEqual(good)
  })
  it("needs every key, and knows no other", () => {
    for (const key of Object.keys(good)) expect([key, why(check(without(good, key)))]).not.toEqual([key, null])
    expect(why(check({ ...good, extra: 1 }))).toBe("it has a key that version 1 doesn't know")
    expect(why(check(JSON.parse(`{"__proto__":{},${JSON.stringify(good).slice(1)}`)))).toMatch(/a key that version 1/)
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
    expect(why(check({ ...good, [mark]: mark }))).not.toContain(mark)
  })
})

describe("orderIn", () => {
  it("takes every action", () => {
    for (const o of [ORDER, REFRESH, COMMAND, { ...COMMAND, action: "run-command-root" }, REBOOT])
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
    expect(why(orderIn({ ...REFRESH, args: { job: "x" } }))).toBe("args has a key that version 1 doesn't know")
    expect(why(orderIn({ ...ORDER, args: {} }))).toBe("args.job is not there")
    expect(why(orderIn({ ...ORDER, args: { job: "x", cwd: "/" } }))).toBe("args has a key that version 1 doesn't know")
    for (const action of ["reboot", "os-update"])
      expect(why(orderIn({ ...REBOOT, action, args: { text: "x" } }))).toBe(
        "args has a key that version 1 doesn't know",
      )
    expect(why(orderIn({ ...COMMAND, args: {} }))).toBe("args.text is not there")
    expect(why(orderIn({ ...COMMAND, args: { text: "x", root: true } }))).toMatch(/^args has a key/)
    for (const args of [null, [], "x"]) expect(why(orderIn({ ...ORDER, args }))).toBe("args must be an object")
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
      expect(why(orderIn({ ...order, approval: APPROVAL }))).toBe("it has a key that version 1 doesn't know")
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
    expect(fault({ key: "x" })).toBe("approval has a key that version 1 doesn't know")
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
      [{ ...COMMAND, id: second.id }, "order 2: it has a key that version 1 doesn't know"],
      [{ ...second, expiresAt: AT }, "order 2: expiresAt must be after issuedAt"],
      [{ ...second, args: { text: "x" } }, "order 2: args has a key that version 1 doesn't know"],
      [null, "order 2: it must be an object"],
    ] as const)
      expect(why(batchIn({ ...BATCH, orders: [first, order] }))).toBe(fault)
  })
  it("has each order once", () => {
    expect(why(batchIn({ ...BATCH, orders: [first, { ...second, id: first.id }] }))).toBe("two orders have the same id")
  })
  it("has a nonce of 32 bytes in hex, and is of version 1", () => {
    for (const nonce of ["", "a7", "A7".repeat(32), 1])
      expect(why(batchIn({ ...BATCH, nonce }))).toBe("nonce must be 64 hex digits in small letters")
    expect(why(batchIn({ ...BATCH, batchVersion: 2 }))).toBe("batchVersion is not 1")
  })
  it("has exactly these bytes, which can't change in version 1", () => {
    const order = (id: string, rest: string): string =>
      `{"actionVersion":1,"id":"${id}",${rest},"issuedAt":1798000000000,"expiresAt":1798003600000}`
    expect(textOf(BATCH)).toBe(
      `{"batchVersion":1,"id":"5d0c7a1e-0f3b-4c52-8a94-b1e6d7f80213","nonce":"${"a7".repeat(32)}","expiresAt":1798000600000,"orders":[${[
        order("0a8f5a52-6c1e-4d3a-9f27-3d5b1c2e4a60", '"target":"box-b","action":"reboot","args":{}'),
        order(ID, '"target":"box-a","action":"run-command","args":{"text":"uname -a"}'),
      ].join(",")}]}`,
    )
    expect(batchChallenge(BATCH)).toBe("IP9J0cMgy2IoaeM-zcWAwU7xXhaxpQOPhfQVHk483PE")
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
