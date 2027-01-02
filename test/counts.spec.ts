/** What the hub is told of how many things there are, and that nothing else of them leaves the machine. */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { None, Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { type Counts, countsIn, type HistoryRequest, MOST_COUNT, MOST_COUNTS } from "../src/contract"
import { dbPath } from "../src/database"
import { openFacts, readItems, REPO, RUNNING, SESSIONS, SETUP } from "../src/facts"
import type { Places } from "../src/files"
import { keeperIn } from "../src/inventory"
import { type Local, localIn } from "../src/local"
import { AGENTS } from "../src/tools"
import { call, places, tempHome } from "./fixture"
import { type Files, node, someSyncs, until, write } from "./home"

afterEach(() => void vi.unstubAllEnvs())

const localWith = (more: object = {}): Local => localIn({ localVersion: 1, repoDirs: ["/srv"], ...more }).orThrow()
const world = () => {
  const p = places()
  const warn = vi.fn<(text: string) => void>()
  const store = openFacts(p, warn).orThrow()
  const keeper = keeperIn(store, warn)
  /** Puts it there as a look would. */
  const has = (kind: string, name: string, value: string | null = null) =>
    store.add([], [{ at: 1, kind, name, value, there: true, now: Option(value), detail: { secret: "MARK" } }]).orThrow()
  const rows = (more: object = {}) =>
    keeper
      .toCount(localWith(more), 7)
      .orThrow()
      .rows.map((r) => [r.kind, r.agent, r.items, r.total])
  return { p, warn, store, keeper, has, rows }
}

describe("how many things a machine has", () => {
  it("is counted by kind and agent, with a sum only where a value is a number", () => {
    const w = world()
    w.has("tool", "git", "2.1")
    w.has("os", "release", "6.1")
    w.has(REPO, "/srv/a")
    w.has(REPO, "/srv/b", "main")
    // A version of digits only is not a number of anything, and too long to be added up.
    for (const name of ["claude/a@x", "claude/b@x"]) w.has("agent-plugin", name, "9".repeat(19))
    w.has("agent-rule", "claude/rules/deep/a.md", "12")
    w.has("agent-rule", "codex/AGENTS.md", "34")
    w.has(SESSIONS, "claude/-srv-a", "2")
    w.has(SESSIONS, "claude/-srv-b", "40")
    w.has(RUNNING, "aider", "3")
    expect(w.rows()).toEqual([
      ["agent-plugin", "claude", 2, null],
      ["agent-rule", "claude", 1, null],
      ["agent-rule", "codex", 1, null],
      [RUNNING, "aider", 1, 3],
      [SESSIONS, "claude", 2, 42],
      [REPO, null, 2, null],
    ])
    expect(w.keeper.toCount(localWith(), 7).orThrow().at).toBe(7)
    w.store.close()
  })
  it("has no rows when nothing is here, which is told as well", () => {
    const w = world()
    expect(w.keeper.toCount(localWith(), 7).orThrow()).toEqual({ at: 7, rows: [] })
    w.store.close()
  })
  it("leaves out what is of no agent that the node knows, and a kind that it doesn't", () => {
    const w = world()
    w.has("agent-rule", "MARK/a")
    w.has("agent-rule", "MARK")
    w.has(RUNNING, "MARK", "2")
    w.has(SESSIONS, "", "2")
    w.has("agent-later", "claude/a")
    w.has("later", "claude")
    expect(w.rows()).toEqual([])
    w.store.close()
  })
  it("leaves out what nobody looks at, also when it is still in the file", () => {
    const w = world()
    w.has(REPO, "/srv/a")
    SETUP.forEach((kind) => w.has(kind, "claude/a"))
    w.has(SESSIONS, "claude/a", "1")
    w.has(RUNNING, "claude", "1")
    const kinds = (more: object = {}) => w.rows(more).map(([kind]) => kind)
    const all = [...SETUP, RUNNING, SESSIONS, REPO].toSorted()
    const but = (...no: ReadonlyArray<string>) => all.filter((k) => !no.includes(k))
    expect(kinds()).toEqual(all)
    expect(kinds({ repoDirs: [] })).toEqual(but(REPO))
    expect(kinds({ agentSetup: false })).toEqual(but(...SETUP))
    expect(kinds({ agentSessions: false })).toEqual(but(SESSIONS))
    expect(kinds({ agentRunning: false })).toEqual(but(RUNNING))
    w.store.close()
  })
  it("always is what the contract takes: with every kind of every agent, and with numbers that are too large", () => {
    const w = world()
    for (const agent of AGENTS) for (const kind of [...SETUP, SESSIONS]) w.has(kind, `${agent}/a`, "2000000")
    for (const agent of AGENTS) w.has(RUNNING, agent, "-5")
    w.has(REPO, "/srv/a")
    const counts = countsIn(w.keeper.toCount(localWith(), 7).orThrow()).orThrow()
    expect(counts.rows).toHaveLength(8 * AGENTS.length + 1)
    expect(counts.rows.length).toBeLessThanOrEqual(MOST_COUNTS)
    expect(new Set(counts.rows.map((r) => r.total))).toEqual(new Set([null, 0, MOST_COUNT]))
    w.store.close()
  })
  it("is not told when it can't be read, and why is said once", () => {
    const w = world()
    const run = (sql: string) => {
      const db = new DatabaseSync(dbPath(w.p, "inventory.db"))
      db.exec(sql)
      db.close()
    }
    run("ALTER TABLE item RENAME TO other")
    const none = () => w.keeper.toCount(localWith(), 7).isNone()
    expect([none(), none()]).toEqual([true, true])
    expect(w.keeper.state().countsNotTold.orNull()).toMatch(/^inventory\.db: /)
    expect(w.warn.mock.calls.filter(([t]) => t.startsWith("the hub is not told how many"))).toHaveLength(1)
    run("ALTER TABLE other RENAME TO item")
    expect([none(), w.keeper.state().countsNotTold.isNone()]).toEqual([false, true])
    // After the stop there is nothing to read, and that is nobody's fault.
    w.keeper.close()
    expect([none(), w.keeper.state().countsNotTold.isNone()]).toEqual([true, true])
  })
})

const MARK = "hush-hush"
const HOME: Files = {
  ".claude/CLAUDE.md": MARK,
  [`.claude/rules/${MARK}.md`]: MARK,
  [`.claude/skills/${MARK}/SKILL.md`]: MARK,
  [`.claude/commands/${MARK}.md`]: MARK,
  [`.claude/agents/${MARK}.md`]: MARK,
  ".claude/plugins/installed_plugins.json": JSON.stringify({
    ...{ version: 2, plugins: { [`${MARK}@${MARK}`]: [{ version: `1-${MARK}` }] } },
  }),
  ".claude.json": JSON.stringify({ mcpServers: { [MARK]: { type: "stdio", command: MARK } } }),
  [`.claude/projects/-srv-${MARK}/one.jsonl`]: MARK,
  [`.claude/projects/-srv-${MARK}/two.jsonl`]: MARK,
  [`.claude/projects/-srv-${MARK}-b/three.jsonl`]: MARK,
  ".codex/AGENTS.md": MARK,
  ".codex/sessions/rollout-a.jsonl": MARK,
}
const clonesIn = (dir: string): string => {
  for (const name of [`${MARK}-a`, `${MARK}-b`])
    write(join(dir, name), {
      ".git/HEAD": `ref: refs/heads/${MARK}\n`,
      ".git/config": `[remote "origin"]\n\turl = https://git.example/${MARK}.git\n`,
      [`.git/refs/heads/${MARK}`]: `${"a1".repeat(20)}\n`,
    })
  return dir
}
const processes = (): string => {
  const proc = tempHome()
  writeFileSync(join(proc, "stat"), "btime 1700000000\n")
  for (const pid of ["10", "11"]) {
    mkdirSync(join(proc, pid))
    writeFileSync(join(proc, pid, "stat"), `${pid} (claude) S 1 ${"0 ".repeat(17)}100 0 0\n`)
    writeFileSync(join(proc, pid, "cmdline"), `claude\0--key\0${MARK}\0`)
    symlinkSync(`/srv/${MARK}`, join(proc, pid, "cwd"))
  }
  return proc
}
const full = (more: object = {}, launcher = None<number>()) =>
  node(HOME, { repoDirs: [clonesIn(tempHome())], ...more }, launcher, { platform: "linux", proc: processes() })
const toldIn = (histories: ReadonlyArray<HistoryRequest>): ReadonlyArray<Counts> =>
  histories.flatMap(({ counts }) => ((counts ?? null) === null ? [] : [counts as Counts]))
const lastOf = (histories: ReadonlyArray<HistoryRequest>) =>
  toldIn(histories)
    .at(-1)
    ?.rows.map((r) => [r.kind, r.agent, r.items, r.total])
const ROWS = [
  ["agent-command", "claude", 1, null],
  ["agent-plugin", "claude", 1, null],
  ["agent-rule", "claude", 2, null],
  ["agent-rule", "codex", 1, null],
  [RUNNING, "claude", 1, 2],
  ["agent-server", "claude", 1, null],
  [SESSIONS, "claude", 2, 3],
  [SESSIONS, "codex", 1, 1],
  ["agent-skill", "claude", 1, null],
  ["agent-subagent", "claude", 1, null],
  [REPO, null, 2, null],
]
const kindsIn = (p: Places) =>
  new Set(
    readItems(p)
      .orThrow()
      .map((i) => i.kind),
  )

describe("a node that tells how many there are", () => {
  it("tells the hub that with no word in local.json, and no name, path, hash or other word of any of them", async () => {
    const w = await full()
    const n = w.open()
    await until(n, () => expect(lastOf(w.hub.histories)).toEqual(ROWS))
    await n.close()
    // All of it is on this machine, so the marks were there to be told.
    expect(kindsIn(w.p)).toEqual(new Set([...SETUP, SESSIONS, RUNNING, REPO, "os", "program"]))
    expect((await call(w.p, "inventory", "--json")).out.split(MARK).length).toBeGreaterThan(10)
    const before = w.hub.histories.length
    const again = w.open()
    await until(again, () => expect(toldIn(w.hub.histories.slice(before)).length).toBeGreaterThan(0))
    await again.close()
    // The name of a history is a random one in hex digits, so it can have a part of the hash in it by chance.
    const said = JSON.stringify([w.hub.histories.map((h) => ({ ...h, epoch: "" })), w.hub.seen])
    for (const no of [MARK, "/srv", "-srv-", "git.example", "CLAUDE.md", "AGENTS.md", "rollout", "a1a1", w.home])
      expect(said).not.toContain(no)
    for (const counts of toldIn(w.hub.histories)) {
      expect(Object.keys(counts)).toEqual(["at", "rows"])
      for (const row of counts.rows) expect(Object.keys(row)).toEqual(["kind", "agent", "items", "total"])
      expect(countsIn(counts).isRight()).toBe(true)
    }
    expect((await call(w.p, "status")).out).not.toMatch(/^counts/m)
  })
  it("tells them once after a start, and again only when a number is another", async () => {
    const w = await full()
    const first = w.open()
    await until(first, () => expect(lastOf(w.hub.histories)).toEqual(ROWS))
    await first.close()
    w.hub.histories.length = 0
    const n = w.open()
    await until(n, () => expect(toldIn(w.hub.histories).length).toBeGreaterThan(0))
    await someSyncs(n)
    expect(toldIn(w.hub.histories)).toHaveLength(1)
    write(w.home, { [`.claude/commands/${MARK}-2.md`]: "" })
    await until(n, () => expect(lastOf(w.hub.histories)?.[0]).toEqual(["agent-command", "claude", 2, null]))
    expect(toldIn(w.hub.histories)).toHaveLength(2)
    await n.close()
  })
  it("tells none with `counts` off, and says so in `status`, while the rest goes on", async () => {
    const w = await full({ counts: false })
    const n = w.open()
    await until(n, () => expect(kindsIn(w.p).size).toBe(SETUP.length + 5))
    await until(n, () => expect(w.hub.histories.some((r) => r.changes !== null)).toBe(true))
    await someSyncs(n)
    await n.close()
    expect(toldIn(w.hub.histories)).toEqual([])
    expect((await call(w.p, "status")).out).toMatch(
      /^counts {4}how many there are of each is not told to the hub: local\.json turns it off$/m,
    )
  })
  it("tells no row of a look that was turned off since, and none at all with the inventory off", async () => {
    const w = await full()
    const first = w.open()
    await until(first, () => expect(lastOf(w.hub.histories)).toEqual(ROWS))
    await first.close()
    w.hub.histories.length = 0
    w.settings({ repoDirs: [], agentSetup: false, agentRunning: false })
    // Before the first look, so the clones are still in the file.
    const second = w.open({ firstLookMs: 60_000 })
    await until(second, () => expect(toldIn(w.hub.histories).length).toBeGreaterThan(0))
    await someSyncs(second)
    await second.close()
    expect(toldIn(w.hub.histories).map((c) => c.rows.map((r) => r.kind))).toEqual([[SESSIONS, SESSIONS]])
    w.hub.histories.length = 0
    w.settings({ inventory: false })
    const third = w.open()
    await until(third, () => expect(w.hub.histories.length).toBeGreaterThan(0))
    await someSyncs(third)
    await third.close()
    expect(toldIn(w.hub.histories)).toEqual([])
  })
  it("says in `status` that they can't be read, and tells the hub the samples and the changes all the same", async () => {
    const w = await full()
    // Before the first request is over, and so before anything was told.
    w.hub.answer = (_, res) => {
      const db = new DatabaseSync(dbPath(w.p, "inventory.db"))
      db.exec("ALTER TABLE item RENAME TO other")
      db.close()
      w.hub.answer = null
      res.end(JSON.stringify({ reading: "kept", orders: [] }))
    }
    const n = w.open({ firstLookMs: 60_000 })
    const why = /^counts {4}how many .* is not told to the hub: inventory\.db: /m
    await until(n, async () => expect((await call(w.p, "status")).out).toMatch(why))
    await until(n, () => expect(w.hub.histories.some((r) => r.changes !== null)).toBe(true))
    expect(toldIn(w.hub.histories)).toEqual([])
    await n.close()
  })
  it("says in `status` that the hub doesn't take them, and tells it the changes all the same", async () => {
    const w = await full()
    w.hub.takesCounts = false
    const n = w.open()
    const why = /^counts {4}how many there are of each is not told to the hub: the hub doesn't take the counts$/m
    await until(n, async () => expect((await call(w.p, "status")).out).toMatch(why))
    await someSyncs(n)
    await n.close()
    expect(toldIn(w.hub.histories)).toHaveLength(1)
    const { out } = await call(w.p, "status")
    expect(out).toMatch(why)
    expect(out).not.toMatch(/^inventory .*Not told/m)
  })
})

describe("`counts` in local.json", () => {
  it("is on when it is left out, and can only be true or false", () => {
    expect(localIn({ localVersion: 1 }).orThrow().counts).toBe(true)
    expect(localIn({ localVersion: 1, counts: false }).orThrow()).toMatchObject({ counts: false, unknown: [] })
    expect(localIn({ localVersion: 1, counts: "no" }).isLeft()).toBe(true)
  })
})
