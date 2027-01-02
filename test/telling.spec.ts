/** What the node tells of its history, to a made-up hub that keeps as much of it as the real one would. */
import { None, Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { Change, Counts, HistoryRequest, Inventory, Sample } from "../src/contract"
import type { History } from "../src/history"
import type { SessionsToTell } from "../src/session-telling"
import { openTelling, TELLING_LIMITS, type TellingLimits } from "../src/telling"
import { CREDENTIAL, fakeHub, HOST_NAME, PATIENT } from "./fixture"

const EPOCH = "7c2e9a40-15d8-4b6f-9e31-c80d4f5a6b27"
const sample = (seq: number): Sample => ({ seq, at: seq, cpu: 1, ram: null, disk: null, gpu: null, vram: null })
const seqs = (r: HistoryRequest | undefined) => r?.samples.map((s) => (s as Sample).seq)
const TOOLS: Inventory = { at: 1, osRelease: "6.1", tools: [{ name: "git", version: "2.43.0" }] }

const change = (at: number, name = "git"): Change => ({ at, kind: "tool", name, value: `2.${at}`, there: true })

const world = async (count: number, limits: Partial<TellingLimits> = {}) => {
  const hub = await fakeHub()
  const all = { samples: Array.from({ length: count }, (_, i) => sample(i + 1)) }
  const history: History = {
    ...{
      epoch: EPOCH,
      take: () => undefined,
      state: () => ({ kept: 0, off: undefined as never }),
      close: () => undefined,
    },
    after: (seq, most) => all.samples.filter((s) => s.seq > seq).slice(0, most),
  }
  /** What `inventory.db` would give. */
  const kept: { changes: ReadonlyArray<Change> | null; counts: Counts | null } = { changes: null, counts: null }
  const changes = () => Option(kept.changes)
  const counts = () => Option(kept.counts)
  /** What `sessions.db` would give. */
  const index: { now: SessionsToTell | null } = { now: null }
  const sessions = () => Option(index.now)
  const warn = vi.fn<(text: string) => void>()
  const t = openTelling({ ...TELLING_LIMITS, ...limits }, warn)
  opened.push(t)
  const config = { hub: hub.url, host: HOST_NAME, credential: CREDENTIAL }
  const clock = { now: 1_000_000 }
  vi.spyOn(performance, "now").mockImplementation(() => clock.now)
  /** One go, and all the requests that come of it. */
  const go = async (laterMs = 0, to = config) => {
    clock.now += laterMs
    const before = hub.histories.length
    t.go(to, history, { changes, counts, sessions })
    await t.settled()
    return hub.histories.slice(before)
  }
  return { hub, all, kept, index, t, warn, go, config, history }
}
const opened: Array<{ readonly close: () => Promise<void> }> = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(opened.splice(0).map((t) => t.close()))
})
const MINUTE = 60_000
const NOTHING = {
  changes: () => None<ReadonlyArray<Change>>(),
  counts: () => None<Counts>(),
  sessions: () => None<SessionsToTell>(),
}
/** As they are at a time, with so many clones. */
const counted = (at: number, items: number): Counts => ({
  at,
  rows: [{ kind: "repo", agent: null, items, total: null }],
})

describe("telling the hub the history", () => {
  it("first asks how far the hub is, and then sends 500 at a time until it has all", async () => {
    const w = await world(1100)
    const said = await w.go()
    expect(said.map((r) => r.samples.length)).toEqual([0, 500, 500, 100])
    expect(said[0]).toEqual({
      historyVersion: 1,
      epoch: EPOCH,
      samples: [],
      inventory: null,
      heal: null,
      changes: null,
      counts: null,
    })
    expect([seqs(said[1])?.[0], seqs(said[2])?.[0], seqs(said[3])?.at(-1)]).toEqual([1, 501, 1100])
    expect(w.hub.histories.every((r) => r.epoch === EPOCH)).toBe(true)
    expect([w.hub.keptUpTo.get(EPOCH), w.t.fault().isNone()]).toEqual([1100, true])
  })
  it("asks once a minute from then on, and not at all when there is nothing new", async () => {
    const w = await world(1)
    await w.go()
    w.all.samples.push(sample(2))
    expect(await w.go(MINUTE - 1)).toEqual([])
    expect((await w.go(1)).map(seqs)).toEqual([[2]])
    expect(await w.go(MINUTE)).toEqual([])
  })
  it("sends only what the hub lacks after a restart", async () => {
    const w = await world(10)
    w.hub.keptUpTo.set(EPOCH, 7)
    expect((await w.go()).map(seqs)).toEqual([[], [8, 9, 10]])
  })
  it("goes back to where the hub is, also when that is before what it said, and sends nothing twice after that", async () => {
    const w = await world(10)
    w.t.has(TOOLS)
    await w.go()
    // It crashed before it wrote the last ones down, and says so once.
    w.hub.keptUpTo.set(EPOCH, 4)
    w.all.samples.push(sample(11))
    w.hub.onHistory = () => ({ historyVersion: 1, epoch: EPOCH, upTo: 4 })
    expect((await w.go(MINUTE)).map(seqs)).toEqual([[11]])
    w.hub.onHistory = null
    const [again, ...more] = await w.go(MINUTE)
    expect([seqs(again), more, again?.inventory]).toEqual([[5, 6, 7, 8, 9, 10, 11], [], TOOLS])
    expect(await w.go(MINUTE)).toEqual([])
  })
  it("takes what the hub passed over as done", async () => {
    const w = await world(10)
    w.hub.onHistory = (r) => ({ historyVersion: 1, epoch: EPOCH, upTo: r.samples.length === 0 ? 0 : 10 })
    await w.go()
    expect(await w.go(MINUTE)).toEqual([])
  })
  it("waits a minute when the hub doesn't go on, and doesn't ask in a circle", async () => {
    const w = await world(10)
    w.hub.onHistory = () => ({ historyVersion: 1, epoch: EPOCH, upTo: 3 })
    expect((await w.go()).map(seqs)).toEqual([[], [4, 5, 6, 7, 8, 9, 10]])
    expect(await w.go(MINUTE - 1)).toEqual([])
    expect(await w.go(1)).toHaveLength(1)
  })
  it.each([404, 405])(
    "asks a hub that doesn't know the address (%i) again in an hour, and says so once",
    async (status) => {
      const w = await world(1)
      w.hub.onHistory = () => status
      expect(await w.go()).toHaveLength(1)
      expect(await w.go(60 * MINUTE - 1)).toEqual([])
      expect(await w.go(1)).toHaveLength(1)
      expect(w.warn.mock.calls).toEqual([["the history was not told: the hub takes no history"]])
      expect(w.t.fault().orNull()).toBe("the hub takes no history")
    },
  )
  it.each([
    ["an error", 500, "the hub answered 500"],
    ["an answer that is no good", { historyVersion: 1, epoch: EPOCH, upTo: -1 }, "the hub's answer is no good: "],
    ["an epoch that is no id", { historyVersion: 1, epoch: CREDENTIAL.slice(0, 8), upTo: 5 }, "epoch"],
    [
      "the epoch of another",
      { historyVersion: 1, epoch: EPOCH.replace("7c", "8c"), upTo: 5 },
      "the hub's answer is about another history",
    ],
  ])("waits a minute after %s, says so once, and then goes on", async (_, answer, why) => {
    const w = await world(1)
    w.hub.onHistory = () => answer
    await w.go()
    expect(await w.go(MINUTE - 1)).toEqual([])
    await w.go(1)
    expect(w.warn).toHaveBeenCalledTimes(1)
    expect(w.t.fault().getOrElse(() => "")).toContain(why)
    w.hub.onHistory = null
    expect((await w.go(MINUTE)).map(seqs)).toEqual([[], [1]])
    expect(w.t.fault().isNone()).toBe(true)
  })
  it("tells what the machine has once, and again when it changed", async () => {
    const w = await world(0)
    w.t.has(TOOLS)
    expect((await w.go()).map((r) => r.inventory)).toEqual([TOOLS])
    w.t.has({ ...TOOLS, at: 2 })
    expect(await w.go(MINUTE)).toEqual([])
    const other = { ...TOOLS, at: 3, osRelease: "6.2" }
    w.t.has(other)
    w.hub.onHistory = () => 500
    await w.go(MINUTE)
    w.hub.onHistory = null
    expect((await w.go(MINUTE)).map((r) => r.inventory)).toEqual([other])
    expect(await w.go(MINUTE)).toEqual([])
  })
  it("tells the changes once after a start and once after each new one, whole and beside the samples", async () => {
    const w = await world(1)
    w.kept.changes = [change(1)]
    expect((await w.go()).map((r) => [r.samples.length, r.changes])).toEqual([
      [0, [change(1)]],
      [1, null],
    ])
    expect(await w.go(MINUTE)).toEqual([])
    w.kept.changes = [change(1), change(2)]
    w.all.samples.push(sample(2))
    expect(await w.go(MINUTE - 1)).toEqual([])
    expect((await w.go(1)).map((r) => [seqs(r), r.changes])).toEqual([[[2], [change(1), change(2)]]])
    expect(await w.go(MINUTE)).toEqual([])
    // With no new sample too.
    w.kept.changes = [change(2), change(3)]
    expect((await w.go(MINUTE)).map((r) => [seqs(r), r.changes])).toEqual([[[], [change(2), change(3)]]])
    expect([w.warn.mock.calls, w.t.changesFault().isNone()]).toEqual([[], true])
  })
  it("tells the changes again when the hub didn't take them, went back, or is another", async () => {
    const w = await world(5)
    w.kept.changes = [change(1)]
    w.hub.onHistory = () => 500
    await w.go()
    w.hub.onHistory = null
    expect((await w.go(MINUTE)).map((r) => r.changes)).toEqual([[change(1)], null])
    w.all.samples.push(sample(6))
    w.hub.keptUpTo.set(EPOCH, 2)
    w.hub.onHistory = () => ({ historyVersion: 1, epoch: EPOCH, upTo: 2 })
    expect((await w.go(MINUTE)).map((r) => r.changes)).toEqual([null])
    w.hub.onHistory = null
    expect((await w.go(MINUTE)).map((r) => r.changes)).toEqual([[change(1)]])
    expect(await w.go(MINUTE)).toEqual([])
    const other = { ...w.config, credential: "d5".repeat(32) }
    expect((await w.go(1, other)).map((r) => r.changes)).toEqual([[change(1)]])
  })
  it.each([
    ["says nothing of the changes, as one of before", {}],
    ["says a word of them that isn't known", { changes: "later" }],
  ])("doesn't count the changes as told when the hub %s, and tells them again in an hour", async (_, more) => {
    const w = await world(1, { tellMs: 0 })
    const HOUR = 60 * MINUTE
    w.t.has(TOOLS)
    w.kept.changes = [change(1)]
    w.hub.onHistory = (r) => {
      const last = (r.samples.at(-1) as Sample | undefined)?.seq ?? 0
      w.hub.keptUpTo.set(EPOCH, Math.max(w.hub.keptUpTo.get(EPOCH) ?? 0, last))
      return { historyVersion: 1, epoch: EPOCH, upTo: w.hub.keptUpTo.get(EPOCH), ...more }
    }
    const told = async (laterMs: number) => (await w.go(laterMs)).map((r) => [seqs(r), r.inventory, r.changes])
    expect(await told(0)).toEqual([
      [[], TOOLS, [change(1)]],
      [[1], null, null],
    ])
    expect(w.t.changesFault().orNull()).toBe("the hub doesn't take the changes")
    // The samples go on, and a new change waits with the others.
    w.all.samples.push(sample(2))
    w.kept.changes = [change(1), change(2)]
    expect(await told(MINUTE)).toEqual([[[2], null, null]])
    w.all.samples.push(sample(3))
    expect(await told(HOUR - MINUTE - 1)).toEqual([[[3], null, null]])
    expect(await told(1)).toEqual([[[], null, [change(1), change(2)]]])
    expect(await told(HOUR - 1)).toEqual([])
    // The hub was updated meanwhile.
    w.hub.onHistory = null
    expect(await told(1)).toEqual([[[], null, [change(1), change(2)]]])
    expect(await told(2 * HOUR)).toEqual([])
    expect(w.t.changesFault().isNone()).toBe(true)
    expect([w.warn.mock.calls, w.t.fault().isNone()]).toEqual([
      [["the changes of what this machine has were not told: the hub doesn't take the changes"]],
      true,
    ])
    // From then on a change is told at once again.
    w.kept.changes = [change(2), change(3)]
    expect(await told(1)).toEqual([[[], null, [change(2), change(3)]]])
  })
  it("tells the changes at once to another hub than the one that didn't take them, and warns only once", async () => {
    const w = await world(0)
    w.kept.changes = [change(1)]
    w.hub.takesChanges = false
    await w.go()
    const other = { ...w.config, credential: "d5".repeat(32) }
    expect((await w.go(1, other)).map((r) => r.changes)).toEqual([[change(1)]])
    expect([w.warn.mock.calls.length, w.t.changesFault().isSome()]).toEqual([1, true])
    w.hub.takesChanges = true
    expect((await w.go(1)).map((r) => r.changes)).toEqual([[change(1)]])
    expect(w.t.changesFault().isNone()).toBe(true)
  })
  it("forgets what another hub said of the changes, also before the new one has answered", async () => {
    const w = await world(0)
    w.kept.changes = [change(1)]
    w.hub.takesChanges = false
    await w.go()
    w.hub.onHistory = () => 500
    await w.go(1, { ...w.config, credential: "d5".repeat(32) })
    expect(w.t.changesFault().isNone()).toBe(true)
  })
  it("tells the rest when the changes can't be read, and them once they can", async () => {
    const w = await world(1)
    w.t.has(TOOLS)
    expect((await w.go()).map((r) => [seqs(r), r.inventory, r.changes])).toEqual([
      [[], TOOLS, null],
      [[1], null, null],
    ])
    w.kept.changes = [change(1)]
    expect((await w.go(MINUTE)).map((r) => r.changes)).toEqual([[change(1)]])
  })
  it("tells the counts after a start and when they differ, and that they were made anew is no difference", async () => {
    const w = await world(1)
    w.kept.counts = counted(1, 3)
    expect((await w.go()).map((r) => [r.samples.length, r.counts])).toEqual([
      [0, counted(1, 3)],
      [1, null],
    ])
    w.kept.counts = counted(2, 3)
    expect(await w.go(MINUTE)).toEqual([])
    w.kept.counts = counted(3, 4)
    expect(await w.go(MINUTE - 1)).toEqual([])
    expect((await w.go(1)).map((r) => [seqs(r), r.counts, r.changes])).toEqual([[[], counted(3, 4), null]])
    // That nothing is left is told too.
    w.kept.counts = { at: 4, rows: [] }
    expect((await w.go(MINUTE)).map((r) => r.counts)).toEqual([{ at: 4, rows: [] }])
    expect(await w.go(MINUTE)).toEqual([])
    expect([w.warn.mock.calls, w.t.countsFault().isNone()]).toEqual([[], true])
  })
  it("tells the counts again when the request failed, when the hub went back, and to another hub", async () => {
    const w = await world(5)
    w.kept.counts = counted(1, 3)
    w.hub.onHistory = () => 500
    await w.go()
    w.hub.onHistory = null
    expect((await w.go(MINUTE)).map((r) => r.counts)).toEqual([counted(1, 3), null])
    w.all.samples.push(sample(6))
    w.hub.keptUpTo.set(EPOCH, 2)
    w.hub.onHistory = () => ({ historyVersion: 1, epoch: EPOCH, upTo: 2 })
    expect((await w.go(MINUTE)).map((r) => r.counts)).toEqual([null])
    w.hub.onHistory = null
    expect((await w.go(MINUTE)).map((r) => r.counts)).toEqual([counted(1, 3)])
    const other = { ...w.config, credential: "d5".repeat(32) }
    expect((await w.go(1, other)).map((r) => r.counts)).toEqual([counted(1, 3)])
  })
  it("tells a hub that keeps the changes and not the counts all the rest, and the counts again in an hour", async () => {
    const w = await world(0, { tellMs: 0 })
    const HOUR = 60 * MINUTE
    w.kept.changes = [change(1)]
    w.kept.counts = counted(1, 3)
    w.hub.takesCounts = false
    const told = async (laterMs: number) => (await w.go(laterMs)).map((r) => [r.changes, r.counts])
    expect(await told(0)).toEqual([[[change(1)], counted(1, 3)]])
    expect([w.t.changesFault().isNone(), w.t.countsFault().orNull()]).toEqual([true, "the hub doesn't take the counts"])
    w.kept.changes = [change(1), change(2)]
    w.kept.counts = counted(2, 4)
    expect(await told(HOUR - 1)).toEqual([[[change(1), change(2)], null]])
    expect(await told(1)).toEqual([[null, counted(2, 4)]])
    w.hub.takesCounts = true
    expect(await told(HOUR - 1)).toEqual([])
    expect(await told(1)).toEqual([[null, counted(2, 4)]])
    // The changes are not told again for being old.
    expect(await told(2 * HOUR)).toEqual([[null, counted(2, 4)]])
    expect(w.t.countsFault().isNone()).toBe(true)
    expect(w.warn.mock.calls).toEqual([
      ["the counts of what this machine has were not told: the hub doesn't take the counts"],
    ])
    // And the other way round.
    w.hub.takesChanges = false
    w.kept.changes = [change(3)]
    w.kept.counts = counted(3, 5)
    expect(await told(1)).toEqual([[[change(3)], counted(3, 5)]])
    expect([w.t.changesFault().isSome(), w.t.countsFault().isNone()]).toEqual([true, true])
    w.kept.counts = counted(4, 6)
    expect(await told(1)).toEqual([[null, counted(4, 6)]])
  })
  it("tells counts that are the same again once the hub has had them for an hour, made anew, and nothing else", async () => {
    const w = await world(0)
    w.t.has(TOOLS)
    w.t.heals([])
    w.kept.changes = [change(1)]
    // As `inventory.db` is counted: the time is another each time. The first go has two requests.
    const at = { now: 0 }
    vi.spyOn(w.kept, "counts", "get").mockImplementation(() => counted((at.now += 1), 3))
    expect((await w.go()).map((r) => r.counts)).toEqual([counted(1, 3)])
    for (let i = 1; i < 60; i++) expect([i, await w.go(MINUTE)]).toEqual([i, []])
    const again = await w.go(MINUTE)
    expect(again).toEqual([
      {
        ...{ historyVersion: 1, epoch: EPOCH, samples: [], inventory: null, heal: null, changes: null },
        counts: counted(62, 3),
      },
    ])
    // The next hour begins with what was kept last.
    expect(await w.go(59 * MINUTE)).toEqual([])
    expect((await w.go(MINUTE)).map((r) => r.counts)).toEqual([counted(64, 3)])
  })
  it("counts the hour anew from counts that differ, and not from a request that had none or failed", async () => {
    const w = await world(1)
    w.kept.counts = counted(1, 3)
    await w.go()
    w.kept.counts = counted(2, 4)
    expect((await w.go(30 * MINUTE)).map((r) => r.counts)).toEqual([counted(2, 4)])
    w.kept.counts = counted(3, 4)
    w.all.samples.push(sample(2))
    expect((await w.go(59 * MINUTE)).map((r) => [seqs(r), r.counts])).toEqual([[[2], null]])
    w.hub.onHistory = () => 500
    expect((await w.go(MINUTE)).map((r) => r.counts)).toEqual([counted(3, 4)])
    w.hub.onHistory = null
    w.kept.counts = counted(4, 4)
    expect((await w.go(MINUTE)).map((r) => r.counts)).toEqual([counted(4, 4)])
    expect(await w.go(59 * MINUTE)).toEqual([])
  })
  it("tells no old counts once they are off, and asks a hub that stopped keeping them once an hour", async () => {
    const w = await world(0)
    w.kept.counts = counted(1, 3)
    await w.go()
    w.kept.counts = null
    expect(await w.go(60 * MINUTE)).toEqual([])
    expect(await w.go(60 * MINUTE)).toEqual([])
    w.kept.counts = counted(2, 3)
    w.hub.takesCounts = false
    expect((await w.go(MINUTE)).map((r) => r.counts)).toEqual([counted(2, 3)])
    expect(w.t.countsFault().orNull()).toBe("the hub doesn't take the counts")
    for (let i = 1; i < 60; i++) expect([i, await w.go(MINUTE)]).toEqual([i, []])
    expect((await w.go(MINUTE)).map((r) => r.counts)).toEqual([counted(2, 3)])
  })
  it("tells the counts at once to another hub than the one that didn't take them", async () => {
    const w = await world(0)
    w.kept.counts = counted(1, 3)
    w.hub.takesCounts = false
    await w.go()
    w.hub.onHistory = () => 500
    const other = { ...w.config, credential: "d5".repeat(32) }
    expect((await w.go(1, other)).map((r) => r.counts)).toEqual([counted(1, 3)])
    expect(w.t.countsFault().isNone()).toBe(true)
  })
  it("starts again with another hub or another credential", async () => {
    const w = await world(3)
    await w.go()
    const said = await w.go(1, { ...w.config, credential: "d5".repeat(32) })
    expect(said.map(seqs)).toEqual([[]])
  })
  it("has one request at a time, and a stop ends it without a word", async () => {
    const w = await world(3)
    w.hub.onHistory = () => null
    w.t.go(w.config, w.history, NOTHING)
    await vi.waitFor(() => expect(w.hub.histories).toHaveLength(1), PATIENT)
    vi.mocked(performance.now).mockReturnValue(1e12)
    w.t.go(w.config, w.history, NOTHING)
    await w.t.close()
    w.t.go(w.config, w.history, NOTHING)
    await w.t.settled()
    expect(w.hub.histories).toHaveLength(1)
    expect([w.warn.mock.calls.length, w.t.fault().isNone()]).toEqual([0, true])
  })
})
