/** The published fixtures are what this contract takes, so another program can trust them. */
import { createHash } from "node:crypto"

import { hostReadingIn } from "fleet-collector"
import { describe, expect, it } from "vitest"

import {
  batchBytes,
  batchChallenge,
  batchIn,
  changesIn,
  countsIn,
  healIn,
  historyAnswerIn,
  historyRequestIn,
  inventoryIn,
  isHigh,
  orderIn,
  resultIn,
  sampleIn,
  sessionRowIn,
  sessionsIn,
  syncAnswerIn,
  syncRequestIn,
} from "../src/contract"
import {
  batches,
  historyAnswers,
  historyRequests,
  orders,
  results,
  syncAnswers,
  syncRequests,
  waitingOrders,
} from "../src/fixtures"

const ACTIONS = ["os-update", "reboot", "refresh-reading", "run-command", "run-command-root", "run-job", "update-node"]

describe("the fixtures", () => {
  it("have one good order for each action", () => {
    expect(orders.map((o) => orderIn(o).isRight())).toEqual(orders.map(() => true))
    expect(orders.map((o) => o.action).toSorted()).toEqual(ACTIONS)
    expect(Object.keys(waitingOrders).toSorted()).toEqual(ACTIONS.filter(isHigh))
  })
  it.each(batches)("have the bytes and the challenge for $name", ({ batch, bytes, challenge }) => {
    expect(batchIn(batch).isRight()).toBe(true)
    expect(batchBytes(batch).toString("utf8")).toBe(bytes)
    expect(batchChallenge(batch)).toBe(challenge)
    expect(createHash("sha256").update(bytes, "utf8").digest("base64url")).toBe(challenge)
  })
  it("have a batch with every action that needs approval, in another order than the bytes have", () => {
    const last = batches.at(-1)!.batch.orders
    expect(last.map((o) => o.action).toSorted()).toEqual(ACTIONS.filter(isHigh))
    expect(last.map((o) => o.id)).not.toEqual(last.map((o) => o.id).toSorted())
  })
  it("have a good result for each way to end", () => {
    expect(results.map((r) => [r.state, resultIn(r).isRight()])).toEqual([
      ["done", true],
      ["failed", true],
      ["refused", true],
    ])
  })
  it("have good sync messages, with a reading that the collector takes", () => {
    expect(syncRequests.map((r) => syncRequestIn(r).isRight())).toEqual(syncRequests.map(() => true))
    expect(syncRequests.length).toBeGreaterThan(2)
    expect(syncAnswers.map((a) => syncAnswerIn(a).isRight())).toEqual([true, true, true])
    expect(
      hostReadingIn(syncRequests.find((r) => r.reading !== null)!.reading, "box-a", 1_798_000_000_000).isRight(),
    ).toBe(true)
  })
  it.each(historyRequests)("have the bytes of a history, and what is good in it: $name", ({ bytes, ...good }) => {
    const {
      epoch,
      samples,
      inventory,
      heal,
      changes = null,
      counts = null,
      sessions = null,
    } = historyRequestIn(JSON.parse(bytes)).orThrow()
    expect({
      ...{ name: good.name, epoch, samples: samples.flatMap((s) => sampleIn(s).toOption().toArray()) },
      inventory: inventory === null ? null : inventoryIn(inventory).orThrow(),
      heal: heal === null ? null : healIn(heal).orThrow(),
      changes: changes === null ? null : changesIn(changes).orThrow(),
      counts: counts === null ? null : countsIn(counts).orThrow(),
      sessions:
        sessions === null
          ? null
          : {
              epoch: sessionsIn(sessions).orThrow().epoch,
              after: sessionsIn(sessions).orThrow().after,
              rows: sessionsIn(sessions)
                .orThrow()
                .rows.flatMap((r) => sessionRowIn(r).toOption().toArray()),
            },
    }).toEqual(good)
  })
  it("have bytes of a history as a node writes them, of before the changes, of before the counts and of now", () => {
    const names = (of: typeof historyRequests) => of.map((h) => h.name)
    const before = historyRequests.filter(({ bytes, epoch, samples, inventory, heal }) => {
      return JSON.stringify({ historyVersion: 1, epoch, samples, inventory, heal }) === bytes
    })
    expect(names(before)).toEqual(names(historyRequests.slice(0, 3)))
    const second = historyRequests.filter(({ bytes, epoch, samples, inventory, heal, changes }) => {
      return JSON.stringify({ historyVersion: 1, epoch, samples, inventory, heal, changes }) === bytes
    })
    expect(names(second)).toEqual(names(historyRequests.slice(5, 7)))
    expect(second.map((h) => h.changes?.length)).toEqual([5, undefined])
    const now = historyRequests.filter(({ bytes, epoch, samples, inventory, heal, changes, counts }) => {
      return JSON.stringify({ historyVersion: 1, epoch, samples, inventory, heal, changes, counts }) === bytes
    })
    expect(names(now)).toEqual(names(historyRequests.slice(7, 10)))
    // Only a request that is about the sessions has the key at all.
    const last = historyRequests.filter(({ bytes, epoch, samples, inventory, heal, changes, counts, sessions }) => {
      return JSON.stringify({ historyVersion: 1, epoch, samples, inventory, heal, changes, counts, sessions }) === bytes
    })
    expect(names(last)).toEqual(names(historyRequests.slice(10)))
    expect(last.map((h) => h.sessions?.rows.length)).toEqual([2, 0, 1])
    expect(now.map((h) => h.counts?.rows.length)).toEqual([4, 0, undefined])
  })
  it.each(historyAnswers)("have the bytes of an answer to a history: $name", ({ bytes, answer }) => {
    expect(historyAnswerIn(JSON.parse(bytes)).orThrow()).toEqual(answer)
    expect(JSON.stringify(answer)).toBe(bytes)
  })
})
