/** What agent programs are set up with, in the inventory. Each home is a made-up one in a folder of its own. */
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as wait } from "node:timers/promises"

import { None, Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { PROGRAM_VERSION } from "../src/about"
import type { Change, HistoryRequest } from "../src/contract"
import { dbPath } from "../src/database"
import { MOST_FACTS, openFacts, readFacts, readItems, SETUP } from "../src/facts"
import type { Places } from "../src/files"
import { keeperIn } from "../src/inventory"
import { localIn, localPath } from "../src/local"
import { type Limits, type NodeStatus, openNode, statusPath } from "../src/node"
import { pointerPath } from "../src/pointer"
import { lookAtSetup, SETUP_LIMITS, type SetupLook } from "../src/setup"
import { serversIn } from "../src/toml"
import {
  besidesCounts,
  call,
  fakeHub,
  jobOrder,
  joined,
  places,
  put,
  reading,
  script,
  tempHome,
  writePolicy,
} from "./fixture"
import { type Files, homeWith, node, someSyncs, until, write } from "./home"

/** Which folders are looked in, so that a test can say that none was. */
const seen = vi.hoisted(() => ({ paths: [] as Array<string>, hold: null as Promise<void> | null }))
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>()
  const noted =
    <A extends ReadonlyArray<never>, R>(f: (...args: A) => R) =>
    (...args: A): R => {
      seen.paths.push(String(args[0]))
      // Held up, so that a test can put something in between.
      if (seen.hold !== null && String(args[0]).endsWith("/.claude")) return seen.hold.then(() => f(...args)) as R
      return f(...args)
    }
  return {
    ...real,
    lstat: noted(real.lstat as never),
    stat: noted(real.stat as never),
    opendir: noted(real.opendir as never),
  }
})
afterEach(() => void vi.unstubAllEnvs())

const ME = process.getuid!()
const never = new AbortController().signal
const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16)
const json = (v: unknown): string => JSON.stringify(v)
type More = Parameters<typeof lookAtSetup>[4]
const lookIn = async (home: string, more: More = {}) =>
  (await lookAtSetup(1, home, () => true, never, { limits: { ...SETUP_LIMITS, ms: 30_000 }, ...more }).look).orThrow()
const rowsOf = ({ found }: SetupLook) => found.map((t) => [t.kind, t.name, t.value.orNull(), t.detail])
const rowsIn = async (files: Files) => rowsOf(await lookIn(homeWith(files)))
const namesIn = async (home: string, more: More = {}) => (await lookIn(home, more)).found.map((t) => t.name)
/** As `stat`, but this path is another user's. */
const theirs =
  (...paths: ReadonlyArray<string>) =>
  async (path: string) => {
    const s = await stat(path)
    if (paths.includes(path)) s.uid = ME + 1
    return s
  }
const PARTS = [
  ...["agent-rule", "agent-skill", "agent-command", "agent-subagent", "agent-plugin", "agent-server"].map((kind) => ({
    ...{ agent: "claude", kind },
  })),
  ...["agent-rule", "agent-skill", "agent-command", "agent-server"].map((kind) => ({ agent: "codex", kind })),
]
const SECRET = "hush-hush"
const FULL: Files = {
  ".claude/CLAUDE.md": `rule one ${SECRET}`,
  ".claude/rules/style.md": "rule two",
  ".claude/rules/CLAUDE.md": "rule three",
  ".claude/rules/notes.txt": "no rule",
  ".claude/rules/deep/more.md": "rule four",
  ".claude/skills/draw/SKILL.md": "skill",
  ".claude/skills/draw/other.md": "part of it",
  ".claude/skills/empty/readme.md": "no skill",
  ".claude/skills/file.md": "no skill",
  ".claude/commands/ship.md": "command",
  ".claude/agents/reader.md": "",
  ".claude/plugins/installed_plugins.json": json({
    version: 2,
    plugins: {
      "on@shop": [{ version: "1.2.0", scope: "user", installPath: `/x/${SECRET}` }, { version: "9.9.9" }],
      "off@shop": [{ version: "abc" }],
      "said@shop": [{ version: "3" }],
      "bare@shop": [],
    },
  }),
  ".claude/settings.json": json({
    enabledPlugins: { "on@shop": true, "off@shop": false, "said@shop": SECRET, "gone@shop": true },
    env: { KEY: SECRET },
    mcpServers: { more: { url: `https://${SECRET}@a.example`, headers: { Auth: SECRET } }, local: { url: "x" } },
  }),
  ".claude.json": json({
    projects: { "/srv/a": { mcpServers: { "of-a-project": { command: "x" } } } },
    mcpServers: {
      local: { type: "stdio", command: SECRET, args: [SECRET], env: { [SECRET]: SECRET } },
      far: { type: "http", url: `https://a.example/?key=${SECRET}`, headers: { A: SECRET } },
      odd: SECRET,
    },
  }),
  ".codex/AGENTS.md": "codex rule",
  ".codex/skills/plan/SKILL.md": "codex skill",
  ".codex/skills/.system/inner/SKILL.md": "no walk",
  ".codex/prompts/draft.md": "prompt",
  ".codex/config.toml": `model = "x"
[mcp_servers.docs]
command = "${SECRET}"
args = ["${SECRET}"]
[mcp_servers.docs.env]
KEY = "${SECRET}"
[mcp_servers.web]
url = "https://a.example/${SECRET}"
http_headers = { "A" = "${SECRET}" }
`,
}
const ROWS = [
  ["agent-rule", "claude/CLAUDE.md", hashOf(`rule one ${SECRET}`), {}],
  ["agent-rule", "claude/rules/CLAUDE.md", hashOf("rule three"), {}],
  ["agent-rule", "claude/rules/style.md", hashOf("rule two"), {}],
  ["agent-rule", "claude/rules/deep/more.md", hashOf("rule four"), {}],
  ["agent-skill", "claude/draw", hashOf("skill"), {}],
  ["agent-command", "claude/ship", hashOf("command"), {}],
  ["agent-subagent", "claude/reader", hashOf(""), {}],
  ["agent-plugin", "claude/on@shop", "1.2.0", { enabled: true }],
  ["agent-plugin", "claude/off@shop", "abc", { enabled: false }],
  ["agent-plugin", "claude/said@shop", "3", {}],
  ["agent-plugin", "claude/bare@shop", null, {}],
  ["agent-server", "claude/local", null, { type: "program" }],
  ["agent-server", "claude/far", null, { type: "address" }],
  ["agent-server", "claude/odd", null, {}],
  ["agent-server", "claude/more", null, { type: "address" }],
  ["agent-rule", "codex/AGENTS.md", hashOf("codex rule"), {}],
  ["agent-skill", "codex/plan", hashOf("codex skill"), {}],
  ["agent-command", "codex/draft", hashOf("prompt"), {}],
  ["agent-server", "codex/docs", null, { type: "program" }],
  ["agent-server", "codex/web", null, { type: "address" }],
]

describe("a look at what the agent programs have", () => {
  it("finds each kind for each of them, with names and hashes only", async () => {
    const look = await lookIn(homeWith(FULL))
    expect(rowsOf(look)).toEqual(ROWS)
    expect(hashOf("abc")).toBe("ba7816bf8f01cfea")
    expect([look.why.isNone(), look.whole]).toEqual([true, PARTS])
    expect(json(look)).not.toContain(SECRET)
  })
  it("finds nothing in a home with none of it, and knows that well", async () => {
    const look = await lookIn(tempHome())
    expect([look.found, look.why.isNone(), look.whole]).toEqual([[], true, PARTS])
    // The tool servers of the one are in a file beside its folder.
    expect(await rowsIn({ ".claude.json": json({ mcpServers: { a: { command: "x" } } }) })).toEqual([
      ["agent-server", "claude/a", null, { type: "program" }],
    ])
  })
  it("looks in no other folder, also when a variable names one", async () => {
    const other = homeWith(FULL)
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(other, ".claude"))
    vi.stubEnv("CODEX_HOME", join(other, ".codex"))
    expect(await namesIn(tempHome())).toEqual([])
  })
  it("gives a file over 1 MB with no hash, and one of just that with one", async () => {
    const home = homeWith({ ".claude/CLAUDE.md": "", ".claude/rules/a.md": "" })
    truncateSync(join(home, ".claude/CLAUDE.md"), 1024 * 1024 + 1)
    truncateSync(join(home, ".claude/rules/a.md"), 1024 * 1024)
    const look = await lookIn(home)
    expect(look.found.map((t) => t.value.map((v) => v.length).orNull())).toEqual([null, 16])
    expect(look.why.isNone()).toBe(true)
  })
  it("follows a link to what is this user's, and passes over another's", async () => {
    const away = homeWith({
      "rule.md": "r",
      "skill/SKILL.md": "s",
      "their.md": "t",
      "theirs/SKILL.md": "t",
      "all/a.md": "a",
    })
    const home = homeWith({ ".claude/rules/plain.md": "p", ".claude/skills/own/SKILL.md": "o" })
    symlinkSync(join(away, "all"), join(home, ".claude/rules/linked"))
    symlinkSync(join(away, "rule.md"), join(home, ".claude/CLAUDE.md"))
    symlinkSync(join(away, "their.md"), join(home, ".claude/rules/their.md"))
    symlinkSync(join(away, "nowhere.md"), join(home, ".claude/rules/nowhere.md"))
    symlinkSync(join(away, "skill"), join(home, ".claude/skills/linked"))
    symlinkSync(join(away, "theirs"), join(home, ".claude/skills/theirs"))
    symlinkSync(join(away, "all"), join(home, ".claude/commands"))
    const lookAt = theirs(join(home, ".claude/rules/their.md"), join(home, ".claude/skills/theirs"))
    const look = await lookIn(home, { lookAt })
    expect(look.found.map((t) => t.name)).toEqual(
      ["CLAUDE.md", "rules/plain.md", "rules/linked/a.md", "linked", "own", "a"].map((n) => `claude/${n}`),
    )
    expect(look.why.isNone()).toBe(true)
    // And so is a plain file of another user.
    expect(await namesIn(home, { lookAt: theirs(join(home, ".claude/rules/plain.md")) })).not.toContain(
      "claude/rules/plain.md",
    )
  })
  it("says nothing of an agent whose folder is a link, a file or another user's", async () => {
    const home = homeWith({ ".codex": "", "real/CLAUDE.md": "r" })
    symlinkSync(join(home, "real"), join(home, ".claude"))
    const look = await lookIn(home)
    expect([look.found, look.why.orNull(), look.whole]).toEqual([[], ".claude: it is a link", []])
    const own = homeWith(FULL)
    const { found, why, whole } = await lookIn(own, { lookAt: theirs(join(own, ".codex")) })
    expect([found.length, why.orNull(), whole]).toEqual([15, ".codex: another user owns it", PARTS.slice(0, 6)])
    const file = await lookIn(homeWith({ ".codex": "" }))
    expect(file.why.orNull()).toBe(".codex: it is not a folder")
  })
  it.runIf(ME !== 0)("knows which part it could not read, and goes on with the rest", async () => {
    const home = homeWith(FULL)
    chmodSync(join(home, ".claude/skills"), 0)
    chmodSync(join(home, ".claude/commands/ship.md"), 0)
    const look = await lookIn(home, { lookAt: theirs(join(home, ".codex/prompts")) })
    chmodSync(join(home, ".claude/skills"), 0o700)
    expect(look.why.orNull()).toBe(".claude/skills: EACCES")
    const bad = ["claude agent-skill", "claude agent-command", "codex agent-command"]
    expect(look.whole).toEqual(PARTS.filter((p) => !bad.includes(`${p.agent} ${p.kind}`)))
    expect(look.found).toHaveLength(ROWS.length - 3)
  })
  it("takes the rules and subagents of `claude` in folders up to 4 down, each by its path", async () => {
    const home = homeWith({
      ...{
        ".claude/rules/web/style.md": "a",
        ".claude/rules/1/2/3/4/in.md": "b",
        ".claude/rules/1/2/3/4/5/out.md": "c",
      },
      ...{ ".claude/rules/top.md": "t", ".claude/agents/web/reader.md": "d", ".claude/rules/web/notes.txt": "" },
      ...{ ".claude/commands/deep/a.md": "", ".codex/prompts/deep/a.md": "" },
    })
    expect(await namesIn(home)).toEqual([
      ...["claude/rules/top.md", "claude/rules/1/2/3/4/in.md", "claude/rules/web/style.md", "claude/web/reader"],
    ])
    // A link that leads back up is gone through once, and what is another user's not at all.
    symlinkSync(join(home, ".claude/rules"), join(home, ".claude/rules/web/round"))
    const lookAt = theirs(join(home, ".claude/rules/1"))
    const look = await lookIn(home, { lookAt })
    expect(look.found.map((t) => t.name)).toEqual([
      ...["claude/rules/top.md", "claude/rules/web/style.md", "claude/web/reader"],
    ])
    expect(look.whole).toHaveLength(PARTS.length)
    const many = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`.claude/rules/${i % 2}/${i}.md`, ""]))
    const full = await lookIn(homeWith(many))
    expect([full.found.length, full.why.orNull()]).toEqual([
      500,
      "there are over 500 of the kind agent-rule for claude",
    ])
  })
  it.runIf(ME !== 0)("counts no rule as gone when a folder below could not be read", async () => {
    const home = homeWith({ ".claude/rules/a.md": "", ".claude/rules/shut/b.md": "" })
    chmodSync(join(home, ".claude/rules/shut"), 0)
    const look = await lookIn(home)
    chmodSync(join(home, ".claude/rules/shut"), 0o700)
    expect([look.found.map((t) => t.name), look.why.orNull()]).toEqual([
      ["claude/rules/a.md"],
      ".claude/rules/shut: EACCES",
    ])
    expect(look.whole).not.toContainEqual(PARTS[0])
  })
  it("keeps both rule files of `codex`, and says which one the other puts out", async () => {
    const own = ["agent-rule", "codex/AGENTS.md", hashOf("a")]
    expect(await rowsIn({ ".codex/AGENTS.md": "a" })).toEqual([[...own, {}]])
    expect(await rowsIn({ ".codex/AGENTS.md": "a", ".codex/AGENTS.override.md": "b" })).toEqual([
      ["agent-rule", "codex/AGENTS.override.md", hashOf("b"), {}],
      [...own, { overridden: true }],
    ])
  })
  it("takes the skills of `codex` in `.agents/skills` first, and then those in its own folder", async () => {
    const home = homeWith({
      ...{ ".agents/skills/both/SKILL.md": "first", ".agents/skills/new/SKILL.md": "n" },
      ...{ ".codex/skills/both/SKILL.md": "second", ".codex/skills/old/SKILL.md": "o" },
      ...{ ".agents/rules/a.md": "", ".agents/AGENTS.md": "" },
    })
    const skills = [
      ["both", "first"],
      ["new", "n"],
      ["old", "o"],
    ] as const
    expect(rowsOf(await lookIn(home))).toEqual(
      skills.map(([name, text]) => ["agent-skill", `codex/${name}`, hashOf(text), {}]),
    )
    const theirsNow = await lookIn(home, { lookAt: theirs(join(home, ".agents")) })
    expect(theirsNow.why.orNull()).toBe(".agents: another user owns it")
    expect(theirsNow.found.map((t) => t.name)).toEqual(["codex/both", "codex/old"])
    expect(theirsNow.whole).not.toContainEqual(PARTS[7])
    // It is there for `codex` only, and so is looked at when `.codex` is not there.
    expect(await namesIn(homeWith({ ".agents/skills/a/SKILL.md": "" }))).toEqual(["codex/a"])
  })
  it("takes 500 of a kind for each agent, and not one more", async () => {
    const files = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`.claude/commands/c${i}.md`, ""]))
    const home = homeWith({ ...files(500), ".codex/prompts/a.md": "" })
    expect((await lookIn(home)).why.isNone()).toBe(true)
    write(home, { ".claude/commands/z.md": "", ".claude/skills/a/SKILL.md": "" })
    const look = await lookIn(home)
    expect(look.found).toHaveLength(502)
    expect(look.why.orNull()).toBe("there are over 500 of the kind agent-command for claude")
    expect(look.whole).toHaveLength(9)
    expect(SETUP_LIMITS).toEqual({ entries: 500, hashBytes: 2 ** 20, jsonBytes: 2 ** 23, tomlBytes: 2 ** 20, ms: 5000 })
    const servers = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`s${i}`, {}]))
    const many = await lookIn(homeWith({ ".claude.json": json({ mcpServers: servers }) }))
    expect([many.found.length, many.why.orNull()]).toEqual([
      500,
      "there are over 500 of the kind agent-server for claude",
    ])
  })
  it("tells of a file that is no JSON with nothing of what is in it, and takes the rest", async () => {
    const look = await lookIn(homeWith({ ...FULL, ".claude/settings.json": `{"mcpServers": {"a": ${SECRET}` }))
    expect(look.why.orNull()).toBe(".claude/settings.json: it is not JSON")
    expect(look.whole).toEqual(PARTS.filter((p) => p !== PARTS[5]))
    // Whether a plugin is on isn't known then.
    expect(rowsOf(look)).toContainEqual(["agent-plugin", "claude/on@shop", "1.2.0", {}])
    expect(rowsOf(look)).toContainEqual(["agent-server", "claude/far", null, { type: "address" }])
    const odd = [json([]), "null", "3", json({ mcpServers: ["a"], enabledPlugins: 3 })]
    for (const text of odd) expect(await rowsIn({ ".claude/settings.json": text, ".claude.json": text })).toEqual([])
  })
  it("reads no JSON over 8 MB, and no TOML over 1 MB", async () => {
    const home = homeWith({
      ".claude.json": "{}",
      ".codex/config.toml": "",
      ".claude/plugins/installed_plugins.json": "{}",
    })
    const why = async () => (await lookIn(home)).why.orNull()
    writeFileSync(join(home, ".claude.json"), "{}".padEnd(8 * 1024 * 1024))
    expect(await why()).toBeNull()
    writeFileSync(join(home, ".claude.json"), "{}".padEnd(8 * 1024 * 1024 + 1))
    expect(await why()).toBe(".claude.json: it is over 8 MB")
    writeFileSync(join(home, ".claude.json"), "{}")
    truncateSync(join(home, ".codex/config.toml"), 1024 * 1024 + 1)
    expect(await why()).toBe(".codex/config.toml: it is over 1 MB")
  })
  it("passes over a name that is too long, and keeps no long version", async () => {
    const plugins = { [`${"a".repeat(257)}`]: [{ version: "1" }], ok: [{ version: "v".repeat(129) }], "": [] }
    expect(await rowsIn({ ".claude/plugins/installed_plugins.json": json({ plugins }) })).toEqual([
      ["agent-plugin", "claude/ok", null, {}],
    ])
  })
  it("ends in time also when the disk never answers, and gives what it found until then", async () => {
    const home = homeWith(FULL)
    const lookAt = (path: string) => (path.endsWith("commands") ? new Promise<never>(() => undefined) : stat(path))
    const { look, over } = lookAtSetup(1, home, () => true, never, { lookAt, limits: { ...SETUP_LIMITS, ms: 3000 } })
    const { found, why, whole } = (await look).orThrow()
    expect([found.length, why.orNull(), whole]).toEqual([5, "it took over 3 seconds", PARTS.slice(0, 2)])
    expect(await Promise.race([over.then(() => true), wait(50, false)])).toBe(false)
  })
  it("gives nothing when something else begins, or the node stops", async () => {
    const home = homeWith(FULL)
    let asked = 0
    const begun = lookAtSetup(1, home, () => (asked += 1) < 5, never)
    expect((await begun.look).isNone()).toBe(true)
    await begun.over
    const stop = new AbortController()
    // Or its own time would end it, and not the stop.
    const limits = { ...SETUP_LIMITS, ms: 180_000 }
    const stopped = lookAtSetup(1, home, () => true, stop.signal, {
      limits,
      lookAt: () => new Promise<never>(() => undefined),
    })
    await wait(20)
    stop.abort()
    expect((await stopped.look).isNone()).toBe(true)
  })
})

describe("the tool servers of a config.toml", () => {
  const shortOf = (text: string) =>
    serversIn(text).map((s) => `${s.name}${s.hasCommand ? " command" : ""}${s.hasAddress ? " url" : ""}`)
  it("are its sections of that name, however it is written", () => {
    const text = `
# [mcp_servers.no]
[mcp_servers.plain] # with a word
command = "a"
[ mcp_servers . "with space" ]
"url" = "b"
  [mcp_servers.'li.te#ral']
[mcp_servers."q\\"uo\\u0041"]
'command' = 'x'
["mcp_servers".both]\r
command = "a"\r
url = "b"\r
[mcp_servers.none]
#command = "a"
note = "command = 1"
commands = 1
`
    expect(shortOf(text)).toEqual([
      "plain command",
      "with space url",
      "li.te#ral",
      `q"uoA command`,
      "both command url",
      "none",
    ])
  })
  it("go on after a list that has lists in it, however these are written", () => {
    const text = `[mcp_servers.a]
args = [
  ["a", "b"],
  ["[mcp_servers.no]", "]"], # ]]]
  [ [1], [2,
  3] ],
  ["c"]
]
command = "x"
[mcp_servers.b]
args = ["[", '[']
url = "y"
[[other]]
x = 1
[mcp_servers.c]
command = "z"`
    expect(serversIn(text).map((s) => [s.name, s.hasCommand, s.hasAddress])).toEqual([
      ...[
        ["a", true, false],
        ["b", false, true],
        ["c", true, false],
      ],
    ])
  })
  it("are found at once also in a file that is made to be slow", () => {
    const slow = [
      ...[
        ['"', '\\"'],
        ["", '"\\'],
        ["'", '"'],
        ["", '"""\\'],
        ["", "'''a"],
        ["", "["],
        ["[", '"\\"'],
        ["", ' "a"'],
      ],
    ] as const
    for (const [start, piece] of slow) {
      const text = `[mcp_servers.a]\n${start}${piece.repeat(Math.floor((1024 * 1024 - 20) / piece.length))}`
      const beganAt = performance.now()
      expect(serversIn(text).map((s) => s.name)).toContain("a")
      expect(performance.now() - beganAt).toBeLessThan(10_000)
    }
  })
  it("are no other section, and nothing in a text", () => {
    const text = `
[mcp_servers]
command = "a"
[mcp_servers.a.env]
command = "a"
[mcp_servers.a.tools.b]
[[mcp_servers.list]]
[plugins."x".mcp_servers.y]
[mcp_servers_more.z]
[other]
long = """
[mcp_servers.in-a-text]
\\"""
command = "x"
"""
raw = '''
[mcp_servers.in-a-raw-text]
'''
[mcp_servers."bad \\e name"]
[mcp_servers.last]
args = ["#", "[mcp_servers.x]"]
note = """
url = 1
"""
command = "a"
[mcp_servers.after]
text = """
[mcp_servers.never-ends]
`
    expect(shortOf(text)).toEqual(["last command", "after"])
  })
})

const world = () => {
  const p = places()
  const warn = vi.fn<(text: string) => void>()
  const store = openFacts(p, warn).orThrow()
  return { p, warn, store, keeper: keeperIn(store, warn) }
}
const facts = (p: Places) =>
  readFacts(p)
    .orThrow()
    .toReversed()
    .map((f) => [f.at, f.kind, f.name, f.value, f.there])
const items = (p: Places) =>
  readItems(p)
    .orThrow()
    .map((i) => [i.kind, i.name, i.value, i.since, i.seenAt])
const rule = (name: string, value: string | null = "1", kind = "agent-rule") => ({
  ...{ kind, name, value: Option(value), detail: {} },
})
const saw = (at: number, found: SetupLook["found"], more: Partial<SetupLook> = {}): SetupLook => ({
  ...{ at, found, why: None(), whole: PARTS, ...more },
})

describe("what the agent programs have, as it is kept", () => {
  it("has a fact when it comes, when its value changes and when it goes, at once", () => {
    const { p, keeper, store } = world()
    keeper.sawSetup(saw(1, [rule("claude/a"), rule("codex/a"), rule("claude/s", null, "agent-server")]))
    keeper.sawSetup(saw(2, [rule("claude/a"), rule("codex/a", "2"), rule("claude/s", null, "agent-server")]))
    expect(items(p)).toEqual([
      ["agent-rule", "claude/a", "1", 1, 2],
      ["agent-rule", "codex/a", "2", 2, 2],
      ["agent-server", "claude/s", null, 1, 2],
    ])
    expect(keeper.state()).toMatchObject({ here: 3, setup: 3, clones: 0 })
    keeper.sawSetup(saw(3, [rule("codex/a", null)]))
    expect(facts(p)).toEqual([
      [1, "agent-rule", "claude/a", "1", true],
      [1, "agent-rule", "codex/a", "1", true],
      [1, "agent-server", "claude/s", null, true],
      [2, "agent-rule", "codex/a", "2", true],
      [3, "agent-rule", "codex/a", null, true],
      [3, "agent-rule", "claude/a", null, false],
      [3, "agent-server", "claude/s", null, false],
    ])
    // It went away once, and not again with each look.
    keeper.sawSetup(saw(4, [rule("codex/a", null)]))
    expect(facts(p)).toHaveLength(7)
    store.close()
  })
  it("isn't gone when its part could not be read, and leaves all else alone", () => {
    const { p, keeper, store } = world()
    keeper.runs("1.0.0", 1)
    keeper.sawSetup(saw(1, [rule("claude/a"), rule("codex/a"), rule("claude/k", "1", "agent-skill")]))
    keeper.sawSetup(saw(2, [], { why: Option("no"), whole: [{ agent: "codex", kind: "agent-rule" }] }))
    expect(items(p).map(([, name]) => name)).toEqual(["claude/a", "claude/k", "fleet-node"])
    expect(keeper.state().setupFault.orNull()).toBe("no")
    keeper.sawSetup(saw(3, [], { whole: [{ agent: "claude", kind: "agent-rule" }] }))
    expect(items(p).map(([, name]) => name)).toEqual(["claude/k", "fleet-node"])
    keeper.sawSetup(saw(4, []))
    expect(items(p).map(([, name]) => name)).toEqual(["fleet-node"])
    expect(keeper.state().setupFault.isNone()).toBe(true)
    store.close()
  })
  it("is taken out with its facts kept when nobody looks any more, and comes back as it was", () => {
    const { p, keeper, store } = world()
    keeper.runs("1.0.0", 1)
    keeper.sawSetup(
      saw(
        1,
        SETUP.map((kind) => rule("claude/a", "1", kind)),
      ),
    )
    const before = facts(p)
    keeper.forgetSetup()
    expect(items(p).map(([, name]) => name)).toEqual(["fleet-node"])
    expect(keeper.state()).toMatchObject({ setup: 0, here: 1, kept: 7 })
    expect(facts(p)).toEqual(before)
    keeper.sawSetup(saw(9, [rule("claude/a")]))
    expect(items(p)[0]).toEqual(["agent-rule", "claude/a", "1", 1, 9])
    // What went away meanwhile is only known now.
    expect(facts(p).slice(7)).toHaveLength(5)
    store.close()
  })
  it("is dropped with the oldest once it went away", () => {
    const { p, keeper, store } = world()
    keeper.runs("1.0.0", 1)
    const row = (at: number, i: number, there: boolean) => ({
      ...{ at, kind: SETUP[i % 6]!, name: `claude/${i}`, value: null, there },
    })
    const many = Array.from({ length: MOST_FACTS }, (_, i) => i)
    store.add(many.map((i) => row(2, i, false))).orThrow()
    store.add(many.map((i) => row(3, i + MOST_FACTS, false))).orThrow()
    const kept = facts(p)
    expect([kept.length, kept[0]?.[2], kept[1]?.[0]]).toEqual([MOST_FACTS, "fleet-node", 3])
    store.close()
  })
  it.each(SETUP)("is never among what the hub is told: %s", (kind) => {
    const { keeper, store } = world()
    keeper.runs("1.0.0", 1)
    // Names that the contract would take, too.
    keeper.sawSetup(
      saw(2, [rule("claude/a", "1", kind), ...Array.from({ length: 150 }, (_, i) => rule(`plain-${i}`, "1", kind))]),
    )
    for (const hasTools of [true, false])
      expect(
        keeper
          .toTell(hasTools)
          .orThrow()
          .map((c) => c.name),
      ).toEqual(["fleet-node"])
    store.close()
  })
})

const bytesOf = (p: Places): string =>
  ["inventory.db", "inventory.db-wal"]
    .map((f) => join(p.data, f))
    .filter((f) => existsSync(f))
    .map((f) => readFileSync(f, "latin1"))
    .join("")
const statusIn = (p: Places) => JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
const setupOf = (p: Places): ReadonlyArray<string> =>
  readItems(p)
    .map((all) => all.filter((i) => SETUP.includes(i.kind)).map((i) => `${i.kind} ${i.name}`))
    .getOrElse(() => [])
const RULE = { ".claude/CLAUDE.md": "a" }

describe("a node that looks at what the agent programs have", () => {
  it("does so with no word in local.json, keeps no secret, and tells the hub no more of it than how many", async () => {
    const w = await node(FULL)
    const n = w.open()
    await until(n, () => expect(setupOf(w.p)).toHaveLength(ROWS.length))
    await n.close()
    const before = w.hub.histories.length
    const again = w.open()
    await until(again, () => expect(w.hub.histories.slice(before).some((r) => r.changes !== null)).toBe(true))
    await again.close()
    const told = w.hub.histories.flatMap((r: HistoryRequest) => (r.changes ?? []) as ReadonlyArray<Change>)
    expect(new Set(told.map((c) => c.kind))).toEqual(new Set(["os", "program"]))
    const said = json([w.hub.histories, w.hub.seen])
    for (const no of ["claude/", "codex/", "@shop", hashOf("skill"), SECRET]) expect(said).not.toContain(no)
    for (const no of [...SETUP, "claude", "codex"]) expect(besidesCounts(w.hub)).not.toContain(no)
    expect(bytesOf(w.p)).toContain("claude/on@shop")
    for (const no of [SECRET, "a.example", "rule two", "of-a-project"]) expect(bytesOf(w.p)).not.toContain(no)
    for (const f of [statusPath(w.p), join(w.p.state, "audit.jsonl")])
      expect(readFileSync(f, "utf8")).not.toContain(SECRET)
    expect((await call(w.p, "status")).out).toMatch(
      /^agents {4}rule files, skills and the like of agent programs here now: 20$/m,
    )
  })
  it("is turned off by its switch, which takes them out and keeps their facts, and on again", async () => {
    const w = await node(RULE)
    const first = w.open()
    await until(first, () => expect(setupOf(w.p)).toEqual(["agent-rule claude/CLAUDE.md"]))
    await first.close()
    const before = facts(w.p)
    w.settings({ agentSetup: false })
    seen.paths.splice(0)
    const off = w.open()
    await someSyncs(off)
    await off.close()
    expect(setupOf(w.p)).toEqual([])
    expect(facts(w.p).filter(([, kind]) => kind === "agent-rule")).toEqual(before.filter(([, k]) => k === "agent-rule"))
    // The other switch is still on, and its look is for one folder of each.
    expect(
      seen.paths.filter((path) => path.startsWith(w.home) && !/\/\.(claude|codex)(\/projects|\/sessions)?$/.test(path)),
    ).toEqual([])
    expect((await call(w.p, "status")).out).not.toMatch(/^agents/m)
    w.settings({ agentSetup: true })
    const on = w.open()
    await until(on, () => expect(setupOf(w.p)).toHaveLength(1))
    await on.close()
  })
  it("walks no folder with the inventory turned off, for this or for git clones", async () => {
    const w = await node({ ...RULE, "work/a/.git/HEAD": "" }, { inventory: false })
    w.settings({ inventory: false, repoDirs: [join(w.home, "work")] })
    seen.paths.splice(0)
    const n = w.open()
    await someSyncs(n)
    await n.close()
    expect(seen.paths.filter((path) => path.startsWith(w.home))).toEqual([])
    expect(existsSync(dbPath(w.p, "inventory.db"))).toBe(false)
    expect((await call(w.p, "status")).out).not.toMatch(/agent programs|git clones/)
    // With it on, the same paths are seen.
    w.settings({ repoDirs: [join(w.home, "work")] })
    const on = w.open()
    await until(on, () => expect(setupOf(w.p)).toHaveLength(1))
    await on.close()
    expect(seen.paths).toContain(join(w.home, "work/a/.git"))
    expect(seen.paths).toContain(join(w.home, ".claude"))
  })
  it("doesn't look while its version is on trial, or while a job runs", async () => {
    const w = await node(RULE, {}, Option(1))
    mkdirSync(w.p.state, { recursive: true, mode: 0o700 })
    const trial = { version: PROGRAM_VERSION, id: "0b8f5a52-6c1e-4d3a-9f27-000000000001", startedAt: 1, crashes: 0 }
    const plain = { updateVersion: 1, current: PROGRAM_VERSION, previous: null, pending: null, last: null }
    put(pointerPath(w.p), json({ ...plain, trial }))
    seen.paths.splice(0)
    const n = w.open()
    await someSyncs(n)
    await n.close()
    expect(seen.paths.filter((path) => path.startsWith(w.home))).toEqual([])
    expect(existsSync(w.p.data)).toBe(false)
    const busy = await node(RULE)
    busy.hub.orders.push(jobOrder("long"))
    const m = busy.open()
    await someSyncs(m)
    expect(setupOf(busy.p)).toEqual([])
    await m.close()
  })
  it("needs no hub, waits a minute after its start, and then an hour", async () => {
    const w = await node(RULE)
    w.hub.close()
    const early = w.open({ firstLookMs: 60_000 })
    await someSyncs(early)
    await early.close()
    expect(setupOf(w.p)).toEqual([])
    const n = w.open({ clonesMs: 60 * 60_000 })
    await until(n, () => expect(setupOf(w.p)).toHaveLength(1))
    write(w.home, { ".codex/AGENTS.md": "b" })
    await someSyncs(n)
    await n.close()
    expect(setupOf(w.p)).toHaveLength(1)
  })
  it("is put off by a job that comes between, and then only this is done again", async () => {
    const w = await node({ ...RULE, "work/a/.git/HEAD": "" })
    w.settings({ repoDirs: [join(w.home, "work")] })
    writePolicy(w.p, { short: script("setTimeout(() => {}, 200)") })
    const times = (name: string) => seen.paths.filter((path) => path === join(w.home, name)).length
    seen.paths.splice(0)
    const held = Promise.withResolvers<void>()
    seen.hold = held.promise
    const n = w.open({ clonesMs: 60 * 60_000 })
    await until(n, () => expect(times(".claude")).toBeGreaterThan(0))
    w.hub.orders.push(jobOrder("short"))
    await n.sync()
    seen.hold = null
    held.resolve()
    await wait(20)
    expect(setupOf(w.p)).toEqual([])
    const [clones, setup] = [times("work"), times(".claude")]
    await until(n, () => expect(setupOf(w.p)).toHaveLength(1))
    await n.close()
    expect(times("work")).toBe(clones)
    expect(times(".claude")).toBeGreaterThan(setup)
  })
  it("says in `status` why the last look could not finish", async () => {
    const w = await node({ ...RULE, ".claude.json": `{${SECRET}` })
    const n = w.open()
    await until(n, () =>
      expect(statusIn(w.p).inventory?.agentSetup).toEqual({ here: 1, why: ".claude.json: it is not JSON" }),
    )
    await n.close()
    expect((await call(w.p, "status")).out).toContain(
      "here now: 1. The last look could not finish: .claude.json: it is not JSON",
    )
  })
  it("syncs, looks at the clones and tells the rest when this can't be written", async () => {
    const w = await node({ ...RULE, "work/a/.git/HEAD": "" })
    w.settings({ repoDirs: [join(w.home, "work")] })
    openFacts(w.p, () => undefined)
      .orThrow()
      .close()
    const db = new DatabaseSync(dbPath(w.p, "inventory.db"))
    db.exec("CREATE TRIGGER no BEFORE INSERT ON item WHEN new.kind = 'agent-rule' BEGIN SELECT raise(ABORT, 'x'); END")
    db.close()
    const n = w.open()
    await until(n, () => expect(facts(w.p).map(([, kind]) => kind)).toContain("repo"))
    await until(n, () => expect(w.hub.histories.length).toBeGreaterThan(0))
    await someSyncs(n)
    await n.close()
    expect(statusIn(w.p)).toMatchObject({ why: null, history: { off: null } })
    expect(setupOf(w.p)).toEqual([])
    rmSync(w.home, { recursive: true })
  })
})

describe("`agentSetup` in local.json", () => {
  it("is on when left out, and must be true or false", () => {
    expect(localIn({ localVersion: 1 }).orThrow().agentSetup).toBe(true)
    expect(localIn({ localVersion: 1, agentSetup: false }).orThrow()).toMatchObject({ agentSetup: false, unknown: [] })
    expect(
      localIn({ localVersion: 1, agentSetup: 0 }).fold(
        (e) => e.message,
        () => "",
      ),
    ).toBe("agentSetup must be true or false")
  })
})

describe("fleet-node inventory with what the agent programs have", () => {
  const now = Date.UTC(2026, 0, 2)
  const filled = () => {
    const w = world()
    w.keeper.runs("1.0.0", now)
    const plugin = (name: string, value: string | null, enabled: boolean) => ({
      ...rule(name, value, "agent-plugin"),
      detail: { enabled },
    })
    w.keeper.sawSetup(
      saw(now, [
        ...[rule("claude/bad\u001b[2J\u202e.md", "0123456789abcdef"), rule("claude/big.md", null)],
        ...[plugin("claude/a@b", "1.0", true), plugin("claude/c@d", null, false)],
        { ...rule("codex/s", null, "agent-server"), detail: { type: "address" } },
        rule("codex/t", null, "agent-server"),
        { ...rule("codex/AGENTS.md", "f"), detail: { overridden: true } },
      ]),
    )
    w.store.close()
    return w.p
  }
  const T = "2026-01-02T00:00:00Z"
  const row = (kind: string, name: string, value: string, more = "") =>
    `${kind.padEnd(12)}  ${name.padEnd(19)}  ${value.padEnd(16)}  since ${T}  seen ${T}${more}`
  const RULES = [
    row("agent-rule", "claude/bad?[2J?.md", "0123456789abcdef"),
    row("agent-rule", "claude/big.md", "over 1 MB"),
    row("agent-rule", "codex/AGENTS.md", "f", "  overridden"),
  ]
  const squeezed = (text: string): ReadonlyArray<string> => text.split("\n").map((l) => l.replace(/ {2,}/g, "  "))
  it("shows each with its kind, name, value and times, in a table of their own", async () => {
    const p = filled()
    expect(squeezed((await call(p, "inventory")).out)).toEqual(
      [
        ...[row("agent-plugin", "claude/a@b", "1.0"), row("agent-plugin", "claude/c@d", "no version", "  turned off")],
        ...RULES,
        ...[row("agent-server", "codex/s", "address"), row("agent-server", "codex/t", "of no known type")],
      ]
        .toSpliced(0, 0, `program  fleet-node  1.0.0  since ${T}  seen ${T}`)
        .map((l) => l.replace(/ {2,}/g, "  ")),
    )
    expect(squeezed((await call(p, "inventory", "--kind", "agent-rule")).out)).toEqual(
      RULES.map((l) => l.replace(/ {2,}/g, "  ")),
    )
  })
  it.each(SETUP)("takes --kind %s", async (kind) => {
    const { p, keeper, store } = world()
    keeper.sawSetup(
      saw(
        now,
        SETUP.map((k) => rule("claude/a", "1", k)),
      ),
    )
    store.close()
    const { here } = JSON.parse((await call(p, "inventory", "--kind", kind, "--json")).out) as { here: Array<object> }
    expect(here).toEqual([{ kind, name: "claude/a", value: "1", detail: {}, since: now, seenAt: now }])
  })
  it("says what became of each in the changes", async () => {
    const { out } = await call(filled(), "inventory", "--changes", "--kind", "agent-server")
    expect(squeezed(out)).toEqual([`${T}  agent-server  codex/t  came`, `${T}  agent-server  codex/s  came`])
  })
})
