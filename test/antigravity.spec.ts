/** The sessions of Antigravity's command line: which files the index reads, what it takes, and that the count is told none. All made up. */
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { constants, DatabaseSync } from "node:sqlite"

import { Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { MOST_LIST_BYTES } from "../src/antigravity"
import { openSessions, readSessions } from "../src/session-db"
import { INDEX_LIMITS, type IndexLimits, type IndexOptions, lookIntoSessions } from "../src/session-index"
import { lookAtSessions, SESSION_LIMITS, type SessionFile } from "../src/sessions"
import { places } from "./fixture"
import { type Files, homeWith, write } from "./home"

afterEach(() => void vi.restoreAllMocks())

const SECRET = "hush-hush"
const NOW = Date.parse("2026-01-02T12:00:00Z")
const TOP = ".gemini/antigravity-cli"
const LIST = `${TOP}/conversation_summaries.db`
const at = (s: number) => new Date(NOW - 3_600_000 + s * 1000).toISOString().replace(".000Z", "Z")
const fileOf = (id: string, name = "transcript.jsonl") => `${TOP}/brain/${id}/.system_generated/logs/${name}`
const json = (o: object): string => `${JSON.stringify(o)}\n`
const step = (n: number, type: string, more: object = {}): string =>
  json({ step_index: n, type, source: "MODEL", status: "DONE", created_at: at(n), content: SECRET, ...more })
const typed = (n: number) => step(n, "USER_INPUT", { source: "USER_EXPLICIT", content: `<USER_REQUEST>${SECRET}` })
const spent = (input: number, output: number, cache: number, model = "model-g") => ({
  ...{ model, input_tokens: input, output_tokens: output, cache_read_tokens: cache },
})
const reply = (n: number, more: object = {}) => step(n, "PLANNER_RESPONSE", { ...spent(1, 10, 100), ...more })
const CALLS = { tool_calls: [{ name: "run", args: { text: SECRET } }] }
const ONE = typed(0) + reply(1, CALLS) + step(2, "GENERIC") + reply(3)
const NONE = { cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0 }

type Listed = readonly [id: string, addresses: unknown, parent?: string]
const list = (home: string, rows: ReadonlyArray<Listed>, mode = "DELETE") => {
  const path = join(home, LIST)
  mkdirSync(dirname(path), { recursive: true })
  rmSync(path, { force: true })
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA journal_mode = ${mode}; CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, parent_conversation_id TEXT)`)
  const put = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)")
  for (const [id, addresses, parent = ""] of rows)
    put.run(id, SECRET, SECRET, typeof addresses === "string" ? addresses : JSON.stringify(addresses), parent)
  db.close()
}
const world = (files: Files) => {
  const home = homeWith(files)
  const p = places()
  const store = openSessions(p, () => undefined).orThrow()
  const look = async (limits: Partial<IndexLimits> = {}, more: Partial<IndexOptions> = {}) => {
    const seen = await lookIntoSessions({
      ...{ at: NOW, home, store, clones: Option([]), mayGoOn: () => true, stop: new AbortController().signal },
      ...{ limits: { ...INDEX_LIMITS, ...limits }, ...more },
    }).look
    const { why, ...state } = seen.orThrow()
    return { ...state, why: why.orNull() }
  }
  const rows = () => readSessions(p, 1000).orThrow().sessions
  const row = (id: string) => rows().find((r) => r.id === id)
  return { home, p, store, look, rows, row }
}
const filesIn = async (home: string, more: object = {}) => {
  const files: Array<SessionFile> = []
  const sawOther = (file: SessionFile) => void files.push(file)
  const stop = new AbortController().signal
  const look = (await lookAtSessions(1, home, () => true, stop, { sawOther, ...more }).look).orThrow()
  return { look, files, ids: files.map((f) => f.id).toSorted() }
}

describe("a session of antigravity", () => {
  it("has the id of its folder, and the times, requests and tokens of its lines", async () => {
    const w = world({ [fileOf("one")]: ONE + reply(4, spent(5, 6, 7, "model-h")) })
    list(w.home, [["one", ["file:///srv/shop"]]])
    expect(await w.look({}, { clones: Option(["/srv/shop"]) })).toMatchObject({ files: 1, indexed: 1, why: null })
    expect(w.rows()).toEqual([
      {
        ...{ agent: "antigravity", id: "one", folder: "/srv/shop", branch: null, clone: "/srv/shop", helpers: 0 },
        ...{
          startedAt: Date.parse(at(0)),
          lastAt: Date.parse(at(4)),
          asked: 1,
          last: "said",
          startedBy: null,
          replies: 3,
        },
        tokens: [
          { model: "model-g", input: 2, output: 20, cacheRead: 200, ...NONE },
          { model: "model-h", input: 5, output: 6, cacheRead: 7, ...NONE },
        ],
        ...{ tooLong: 0, broken: 0 },
      },
    ])
    w.store.close()
  })
  it.each([
    ["a request", typed(9), "person"],
    ["a reply that asks for a tool", reply(9, CALLS), "call"],
    ["a reply with no tool", reply(9, { tool_calls: [] }), "said"],
    ["a reply that was cut off", reply(9, { status: "CANCELED" }), "stopped"],
    ["one that was cut off and asked for a tool", reply(9, { status: "CANCELED", ...CALLS }), "stopped"],
    ["a tool", step(9, "GENERIC"), "result"],
    ["a tool that failed", step(9, "GENERIC", { status: "ERROR" }), "result"],
    ["a tool that was cancelled", step(9, "GENERIC", { status: "CANCELED" }), "result"],
    ["a note of the program", step(9, "SYSTEM_MESSAGE", { source: "SYSTEM" }), "call"],
    ["one of a kind that nobody knows", step(9, "OTHER"), "call"],
  ])("knows who did the last thing: %s", async (_, line, last) => {
    const w = world({ [fileOf("one")]: typed(0) + reply(1, CALLS) + line })
    await w.look()
    expect(w.row("one")).toMatchObject({ last, lastAt: Date.parse(at(9)), asked: last === "person" ? 2 : 1 })
    w.store.close()
  })
  it("counts each step once in its session, and the same step of another session too", async () => {
    const w = world({ [fileOf("one")]: ONE, [fileOf("two")]: ONE })
    await w.look()
    // The same step again, further on.
    appendFileSync(join(w.home, fileOf("one")), reply(3) + [4, 5, 6, 7, 8, 9].map((n) => reply(n)).join("") + reply(1))
    await w.look()
    expect(w.row("one")?.tokens).toMatchObject([{ input: 8, output: 80, cacheRead: 800 }])
    expect(w.row("two")?.tokens).toMatchObject([{ input: 2, output: 20, cacheRead: 200 }])
    w.store.close()
  })
  it("takes no field of a wrong type", async () => {
    const odd = [
      ...["1", -1, 1.5, null].map((step_index) => reply(1, { step_index })),
      reply(2, { input_tokens: "7", output_tokens: -7, cache_read_tokens: 1.5 }),
      reply(3, { model: `${SECRET} !`, tool_calls: "x" }),
      reply(4, { created_at: "2027-01-02T12:00:00Z" }),
    ]
    const w = world({ [fileOf("one")]: odd.join("") })
    await w.look()
    expect(w.row("one")).toMatchObject({
      ...{ startedAt: Date.parse(at(1)), lastAt: Date.parse(at(3)), last: "said", broken: 0 },
      tokens: [
        { model: null, input: 1, output: 10, cacheRead: 100 },
        { model: "model-g", input: 1, output: 10, cacheRead: 100 },
      ],
    })
    w.store.close()
  })
})

describe("the files of antigravity", () => {
  it("are the one of each session, in its own place, and with a good id", async () => {
    const home = homeWith({
      ...{ [fileOf("one")]: ONE, [fileOf("one", "transcript_full.jsonl")]: ONE, [fileOf("two words")]: ONE },
      ...{ [`${TOP}/brain/three/transcript.jsonl`]: ONE, [`${TOP}/brain/four/.system_generated/logs/x`]: "" },
      ...{ [`${TOP}/brain/one/subagents/transcript.jsonl`]: ONE, [`${TOP}/brain/loose`]: "" },
      ...{ ".gemini/antigravity/brain/five/.system_generated/logs/transcript.jsonl": ONE },
    })
    const { files, look } = await filesIn(home)
    expect(files).toMatchObject([{ agent: "antigravity", id: "one", path: join(home, fileOf("one")) }])
    expect(look.why.isNone()).toBe(true)
  })
  it.each([
    ["the program's folder", ".gemini"],
    ["the folder of the command line", TOP],
    ["the folder of all sessions", `${TOP}/brain`],
    ["the folder of a session", `${TOP}/brain/one`],
    ["a folder in it", `${TOP}/brain/one/.system_generated`],
    ["the last folder", `${TOP}/brain/one/.system_generated/logs`],
    ["the file", fileOf("one")],
  ])("are not found through a link, or when they are another user's: %s", async (_, name) => {
    const home = homeWith({ [fileOf("one")]: ONE })
    expect((await filesIn(home)).ids).toEqual(["one"])
    const real = await import("node:fs/promises")
    const theirs = async (path: string) => {
      const s = await real.lstat(path)
      if (path === join(home, name)) s.uid += 1
      return s
    }
    expect((await filesIn(home, { lookAt: theirs, follow: theirs })).ids).toEqual([])
    renameSync(join(home, name), join(home, "away"))
    symlinkSync(join(home, "away"), join(home, name))
    expect((await filesIn(home)).ids).toEqual([])
  })
  it("are held to the limit on files, and count for it", async () => {
    const home = homeWith({ [fileOf("one")]: ONE, [fileOf("two")]: ONE, [fileOf("three")]: ONE })
    const { ids, look } = await filesIn(home, { limits: { ...SESSION_LIMITS, files: 2 } })
    expect(ids).toHaveLength(2)
    expect([look.why.orNull(), look.whole]).toEqual(["there are over 2 session files", ["claude", "codex"]])
  })
  it("change nothing of the count, whether they are looked for or not", async () => {
    const others = { ".claude/projects/-srv-a/a.jsonl": "x", ".codex/sessions/rollout-a.jsonl": "x" }
    const before = (await filesIn(homeWith(others), { sawOther: undefined })).look
    const home = homeWith({ ...others, [fileOf("one")]: ONE })
    const plain = (await filesIn(home, { sawOther: undefined })).look
    const withThem = (await filesIn(home)).look
    const shape = ({ found, whole }: typeof before) => [found.map(({ name, count }) => [name, count]), whole]
    expect(shape(before)).toEqual([
      [
        ["claude/-srv-a", 1],
        ["codex/sessions", 1],
      ],
      ["claude", "codex"],
    ])
    expect(shape(plain)).toEqual(shape(before))
    expect(withThem.found).toEqual(plain.found)
  })
  it("leave the index with their folder, and not when that can't be looked through", async () => {
    const w = world({ [fileOf("one")]: ONE, [fileOf("two")]: ONE })
    await w.look()
    rmSync(join(w.home, `${TOP}/brain/one`), { recursive: true })
    await w.look({ files: { ...SESSION_LIMITS, files: 0 } })
    expect(w.rows()).toHaveLength(2)
    await w.look()
    expect(w.rows().map((r) => r.id)).toEqual(["two"])
    w.store.close()
  })
})

describe("the folder of a session of antigravity", () => {
  const NO_FOLDER = { files: 1, indexed: 1 }

  it("comes at the next look when the list had no row before, and changes with it", async () => {
    const w = world({ [fileOf("one")]: ONE })
    const opened: Array<number> = []
    const openFile = (async (...args: Parameters<typeof import("node:fs/promises").open>) => {
      opened.push(1)
      return (await import("node:fs/promises")).open(...args)
    }) as IndexOptions["openFile"] & {}
    const folder = async () => {
      expect(await w.look({}, { openFile })).toMatchObject({ ...NO_FOLDER, why: null })
      return w.row("one")?.folder
    }
    expect(await folder()).toBeNull()
    const before = w.row("one")
    list(w.home, [["two", ["file:///srv/two"]]])
    expect(await folder()).toBeNull()
    list(w.home, [["one", ["file:///srv/shop"]]])
    expect(await folder()).toBe("/srv/shop")
    expect(w.row("one")).toEqual({ ...before, folder: "/srv/shop" })
    opened.splice(0)
    // Nothing is opened when it says the same, nor when the list went away. Then it stays.
    expect(await folder()).toBe("/srv/shop")
    rmSync(join(w.home, LIST))
    expect(await folder()).toBe("/srv/shop")
    expect(opened).toEqual([])
    list(w.home, [["one", ["file:///srv/other"]]])
    expect(await folder()).toBe("/srv/other")
    // It stays too when the list names none any more, also once there is more in the file.
    list(w.home, [["one", []]])
    appendFileSync(join(w.home, fileOf("one")), typed(4))
    expect(await folder()).toBe("/srv/other")
    expect(w.row("one")?.asked).toBe(2)
    w.store.close()
  })
  it.each([
    ["with a slash at its end", ["file:///srv/shop/"], "/srv/shop"],
    ["with a space in it", ["file:///srv/my%20shop"], "/srv/my shop"],
    ["the first that is one", ["https://host/srv", 7, "file:///srv/a", "file:///srv/b"], "/srv/a"],
    ["of another scheme", ["vscode-remote://host/srv/shop"], null],
    ["with no scheme", ["/srv/shop"], null],
    ["on another machine", ["file://host/srv/shop"], null],
    ["with a sign that a terminal acts on", ["file:///srv/%1b%5b2J"], null],
    ["with a zero in it", ["file:///srv/%00"], null],
    ["that is too long", [`file:///${"x".repeat(1100)}`], null],
    ["not in a list", '"file:///srv/shop"', null],
    ["in no JSON", "file:///srv/shop", null],
  ])("is taken only from a good address: %s", async (_, addresses, folder) => {
    const w = world({ [fileOf("one")]: ONE })
    list(w.home, [["one", addresses]])
    expect(await w.look()).toMatchObject({ ...NO_FOLDER, why: null })
    expect(w.row("one")?.folder).toBe(folder)
    w.store.close()
  })
  it("is read with no word of a title or of what was said, and leaves nothing beside the list", async () => {
    const w = world({ [fileOf("one")]: ONE })
    list(w.home, [["one", ["file:///srv/shop"], "zero"]], "WAL")
    const there = () => readdirSync(join(w.home, TOP)).toSorted()
    const [names, bytes] = [there(), readFileSync(join(w.home, LIST))]
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare")
    await w.look()
    const asked = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes("conversation_summaries"))
    prepare.mockRestore()
    expect(there()).toEqual(names)
    expect(readFileSync(join(w.home, LIST)).equals(bytes)).toBe(true)
    // Whether it is a plain table, and then the rows.
    expect(asked).toHaveLength(2)
    const db = new DatabaseSync(join(w.home, LIST), { readOnly: true })
    const read = new Set<string>()
    db.setAuthorizer((action, table, column) => {
      if (action === constants.SQLITE_READ && table === "conversation_summaries") read.add(String(column))
      return constants.SQLITE_OK
    })
    for (const sql of asked) db.prepare(sql)
    db.close()
    expect([...read].toSorted()).toEqual(["conversation_id", "parent_conversation_id", "workspace_uris"])
    w.store.close()
    for (const f of readdirSync(w.p.data)) expect(readFileSync(join(w.p.data, f)).includes(SECRET)).toBe(false)
  })
  it.each([
    ["it is a link", "it is not a file", (path: string) => symlinkSync(`${path}.away`, path)],
    ["it is a folder", "it is not a file", (path: string) => mkdirSync(path)],
    [
      "it is too large",
      "it is too large",
      (path: string) => {
        renameSync(`${path}.away`, path)
        truncateSync(path, MOST_LIST_BYTES + 1)
      },
    ],
    ["it is no database", "SQLite error 26", (path: string) => writeFileSync(path, SECRET.repeat(999))],
    ["it has no such table", "it has no plain table of sessions", (path: string) => writeFileSync(path, "")],
  ])("is missing when the list can't be used, and comes once it can: %s", async (_, why, spoil) => {
    const w = world({ [fileOf("one")]: ONE })
    const path = join(w.home, LIST)
    list(w.home, [["one", ["file:///srv/shop"]]])
    renameSync(path, `${path}.away`)
    spoil(path)
    expect(await w.look()).toEqual({
      ...{ ...NO_FOLDER, helpers: 0, alone: 0, letGo: 0, tooLong: 0, broken: 0, isMore: false },
      why: `${LIST}: ${why}`,
    })
    expect(w.row("one")).toMatchObject({ folder: null, asked: 1 })
    rmSync(path, { recursive: true })
    list(w.home, [["one", ["file:///srv/shop"]]])
    expect(await w.look()).toMatchObject({ why: null })
    expect(w.row("one")?.folder).toBe("/srv/shop")
    w.store.close()
  })
  it.each([
    ["a view", "CREATE VIEW conversation_summaries AS SELECT * FROM away"],
    [
      "made by a module",
      "CREATE VIRTUAL TABLE conversation_summaries USING fts5(conversation_id, workspace_uris, parent_conversation_id)",
    ],
  ])("is not read when the list is no plain table: %s", async (_, sql) => {
    const w = world({ [fileOf("one")]: ONE })
    list(w.home, [["one", ["file:///srv/shop"]]])
    const db = new DatabaseSync(join(w.home, LIST))
    db.exec(`ALTER TABLE conversation_summaries RENAME TO away; ${sql}`)
    if (sql.includes("VIRTUAL"))
      db.exec(
        "INSERT INTO conversation_summaries SELECT conversation_id, workspace_uris, parent_conversation_id FROM away",
      )
    // It would give the folder.
    expect(db.prepare("SELECT workspace_uris AS u FROM conversation_summaries").get()?.u).toContain("/srv/shop")
    db.close()
    expect(await w.look()).toMatchObject({ indexed: 1, why: `${LIST}: it has no plain table of sessions` })
    expect(w.row("one")?.folder).toBeNull()
    w.store.close()
  })
  it("is not read from another user's list", async () => {
    const { originsOf } = await import("../src/antigravity")
    const home = homeWith({})
    list(home, [["one", ["file:///srv/shop"]]])
    expect((await originsOf(home, ["one"], process.getuid!())).orThrow().size).toBe(1)
    const theirs = await originsOf(home, ["one"], process.getuid!() + 1)
    expect(theirs.fold((e) => e.message, String)).toBe(`${LIST}: another user owns it`)
  })
})

describe("a helper of antigravity", () => {
  const TWO = { [fileOf("one")]: ONE, [fileOf("two")]: typed(0) + reply(50, spent(1000, 2000, 3000, "model-h")) }
  const SHOP = ["file:///srv/shop"]

  it("adds its tokens to its session, and has no row of its own", async () => {
    const w = world(TWO)
    list(w.home, [
      ["one", SHOP],
      ["two", ["file:///srv/two"], "one"],
    ])
    expect(await w.look()).toMatchObject({ files: 2, indexed: 2, helpers: 1, alone: 0, why: null })
    expect(w.rows()).toMatchObject([
      {
        ...{ id: "one", folder: "/srv/shop", helpers: 1, asked: 1, last: "said", lastAt: Date.parse(at(3)) },
        tokens: [
          { model: "model-g", output: 20 },
          { model: "model-h", input: 1000, output: 2000, cacheRead: 3000 },
        ],
      },
    ])
    w.store.close()
  })
  it.each([
    ["is gone", (home: string) => rmSync(join(home, LIST))],
    ["names nobody any more", (home: string) => list(home, [["two", SHOP]])],
  ])("is one also when the list says it later, and stays one when that %s", async (_, change) => {
    const w = world(TWO)
    await w.look()
    expect(w.rows()).toHaveLength(2)
    list(w.home, [["two", SHOP, "one"]])
    expect(await w.look()).toMatchObject({ helpers: 1, alone: 0 })
    expect(w.rows().map((r) => [r.id, r.helpers])).toEqual([["one", 1]])
    change(w.home)
    write(w.home, { [fileOf("two")]: TWO[fileOf("two")]! + reply(51) })
    await w.look()
    expect(w.rows().map((r) => [r.id, r.helpers])).toEqual([["one", 1]])
    expect(w.row("one")?.tokens).toMatchObject([{ output: 30 }, { output: 2000 }])
    w.store.close()
  })
  it("can help another helper, and helps nobody when the list names itself or no good id", async () => {
    const w = world({ ...TWO, [fileOf("three")]: reply(0), [fileOf("four")]: reply(0), [fileOf("five")]: reply(0) })
    list(w.home, [
      ["two", SHOP, "one"],
      ["three", SHOP, "two"],
      ["four", SHOP, "four"],
      ["five", SHOP, `no id ${SECRET}`],
    ])
    expect(await w.look()).toMatchObject({ helpers: 2, alone: 0 })
    expect(w.rows().map((r) => [r.id, r.helpers])).toEqual(
      expect.arrayContaining([
        ["one", 2],
        ["four", 0],
        ["five", 0],
      ]),
    )
    expect(w.rows()).toHaveLength(3)
    w.store.close()
  })
})
