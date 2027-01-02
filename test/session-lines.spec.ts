/** What is taken from a line of a session, and what never is. All of these lines are made up. */
import { describe, expect, it } from "vitest"

import { afterLine, MOST_MODELS, NO_READING, type Reading } from "../src/session-lines"

const LATEST = Date.parse("2026-02-01T00:00:00Z")
const MARK = "hush-hush"
const at = (s: number) => new Date(Date.parse("2026-01-02T03:04:00Z") + s * 1000).toISOString()
const LIMITS = { models: MOST_MODELS, latest: LATEST, counts: () => true }
const read = (agent: string, lines: ReadonlyArray<object | string>, limits = LIMITS): Reading =>
  lines.reduce<Reading>(
    (r, l) => afterLine(agent, r, typeof l === "string" ? l : JSON.stringify(l), limits),
    NO_READING,
  )
const claude = (...lines: ReadonlyArray<object | string>) => read("claude", lines).facts
const codex = (...lines: ReadonlyArray<object | string>) => read("codex", lines).facts

const LINE = {
  ...{ version: "2.0.0", entrypoint: "cli", sessionId: "s-1", cwd: "/srv/shop", gitBranch: "main" },
  ...{ isSidechain: false, timestamp: at(0) },
}
const user = (content: unknown, more: object = {}) => ({ ...LINE, type: "user", message: { content }, ...more })
const HUMAN = { origin: { kind: "human" } }
const typed = (more: object = {}) => user(`${MARK} please`, { ...HUMAN, ...more })
const result = (more: object = {}) => user([{ type: "tool_result", content: MARK }], more)
const usage = (input: number, output: number, more: object = {}) => ({
  ...{ input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  ...more,
})
const agent = (id: string, types: ReadonlyArray<string>, more: object = {}, message: object = {}) => ({
  ...{ ...LINE, type: "assistant" },
  message: {
    id,
    model: "model-a",
    content: types.map((type) => ({ type, text: MARK })),
    usage: usage(1, 10),
    ...message,
  },
  ...more,
})
const NONE = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0 }

describe("a line of claude", () => {
  it("gives the id, the folder, the branch, the times, and who did what", () => {
    const facts = claude(
      { type: "mode", mode: MARK },
      typed(),
      agent("m-1", ["thinking"], { timestamp: at(5) }),
      agent("m-1", ["tool_use"], { timestamp: at(6) }),
      result({ timestamp: at(7), cwd: "/srv/shop/web", gitBranch: "feature" }),
      agent("m-2", ["text"], { timestamp: at(9) }),
    )
    expect(facts).toEqual({
      ...{ id: "s-1", folder: "/srv/shop", branch: "main", startedAt: Date.parse(at(0)), lastAt: Date.parse(at(9)) },
      ...{ asked: 1, last: "said", startedBy: "person", replies: 2, tooLong: 0, broken: 0 },
      // One reply on two lines has its tokens once.
      tokens: [{ model: "model-a", ...NONE, input: 2, output: 20 }],
    })
  })
  it.each([
    ["typed", typed(), "person", 1],
    ["a suggestion that was taken", typed({ promptSource: "suggestion_accepted" }), "person", 1],
    ["typed, in a version that doesn't name who", user("fix it"), "person", 1],
    ["typed, and only the source says so", user("fix it", { promptSource: "typed" }), "person", 1],
    ["pasted", user("<pasted>", HUMAN), "person", 1],
    ["a picture alone", user([{ type: "image" }], HUMAN), "person", 1],
    ["sent by another agent", typed({ origin: { kind: "peer" }, isMeta: true }), "program", 0],
    ["a notice that sets it to work", typed({ origin: { kind: "task-notification" } }), "program", 0],
    ["sent by a program", user("fix it", { promptSource: "sdk", entrypoint: "sdk-cli" }), "program", 0],
    ["sent by a program, in words alone", user("fix it", { entrypoint: "sdk-ts" }), "program", 0],
    ["cut off", user([{ type: "text", text: "[Request interrupted by user]" }]), "stopped", 0],
    ["what a tool gave", result(), "result", 0],
    ["a command of the program", user("<command-name>/clear</command-name>"), "said", 0],
    ["what was said before", user("This session is being continued from", { isCompactSummary: true }), "said", 0],
    ["a note of the program", user("fix it", { isMeta: true }), "said", 0],
    ["nothing but spaces", user(" \n "), "said", 0],
    ["a helper of the agent", typed({ isSidechain: true }), "said", 0],
  ])("knows who did the last thing: %s", (_, line, last, asked) => {
    expect(claude(agent("m-1", ["text"]), line)).toMatchObject({ last, asked })
  })
  it("says whether a person started it, by the first line that tells", () => {
    expect(claude(typed({ entrypoint: undefined }), typed({ entrypoint: "sdk-py" }), typed()).startedBy).toBe("program")
    expect(claude(typed(), typed({ entrypoint: "sdk-py" })).startedBy).toBe("person")
    expect(claude(typed({ entrypoint: 7 })).startedBy).toBeNull()
  })
  it("passes over what was copied from another session", () => {
    expect(claude(typed({ version: undefined }), agent("m-1", ["text"], { version: undefined }))).toEqual(
      NO_READING.facts,
    )
  })
  it("has the tokens by model, with what was written to the cache by how long it stays", () => {
    const split = { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 50 }
    const written = { cache_read_input_tokens: 7, cache_creation_input_tokens: 100, cache_creation: split }
    const facts = claude(
      agent("m-1", ["text"], {}, { usage: usage(1, 2, written) }),
      agent("m-2", ["text"], {}, { usage: usage(1, 2, { cache_creation_input_tokens: 9 }), model: "model-b" }),
      agent("m-3", ["text"], { isSidechain: true }),
      // The program's own words, under a name that is no model.
      agent("m-4", ["text"], {}, { model: "<synthetic>" }),
    )
    expect(facts.tokens).toEqual([
      { model: "model-a", input: 2, output: 12, cacheRead: 7, cacheWrite5m: 30, cacheWrite1h: 50, cacheWrite: 20 },
      { model: "model-b", ...NONE, input: 1, output: 2, cacheWrite: 9 },
    ])
  })
  it("counts a reply by its last line, also when others came between", () => {
    const facts = claude(
      agent("m-1", ["text"], {}, { usage: usage(5, 1) }),
      agent("m-2", ["text"]),
      agent("m-1", ["text"], {}, { usage: usage(5, 40) }),
    )
    expect(facts.tokens).toEqual([{ model: "model-a", ...NONE, input: 6, output: 50 }])
  })
  it("counts each call of a reply for which another model was asked", () => {
    const iterations = [
      { type: "message", ...usage(1, 2) },
      { type: "advisor_message", model: "model-b", ...usage(3, 4) },
      { type: "message", ...usage(5, 6) },
    ]
    expect(claude(agent("m-1", ["text"], {}, { usage: usage(100, 200, { iterations }) })).tokens).toEqual([
      { model: "model-a", ...NONE, input: 6, output: 8 },
      { model: "model-b", ...NONE, input: 3, output: 4 },
    ])
  })
  it("keeps so many models, and the rest under no name", () => {
    const of = (i: number, output = 10) => agent(`m-${i}`, ["text"], {}, { model: `x-${i}`, usage: usage(0, output) })
    const again = agent("m-9", ["text"], {}, { model: "x-1", usage: usage(0, 10) })
    const facts = read("claude", [of(1), of(2), of(3), of(4), of(4, 15), again], { ...LIMITS, models: 2 }).facts
    expect(facts.tokens.map((t) => [t.model, t.output])).toEqual([
      ["x-1", 20],
      ["x-2", 10],
      [null, 25],
    ])
  })
})

const meta = (more: object = {}) => ({
  ...{ type: "session_meta", timestamp: at(0) },
  payload: { id: "c-1", cwd: "/srv/shop", source: "cli", thread_source: "user", base_instructions: MARK, ...more },
})
const item = (payload: object, s = 1) => ({ type: "response_item", timestamp: at(s), payload })
const asked = (text = `${MARK} please`) =>
  item({ type: "message", role: "user", content: [{ type: "input_text", text }] })
const context = (model: string, cwd = "/srv/shop") => ({ type: "turn_context", payload: { model, cwd } })
const sums = (input: number, output: number, cached = 0, written = 0) => ({
  ...{ input_tokens: input, output_tokens: output, cached_input_tokens: cached, cache_write_input_tokens: written },
})
const count = (total: object, last: object = {}) => ({
  ...{
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last } },
  },
})

describe("a line of codex", () => {
  it("gives the same facts, and the tokens by what the sums grew by", () => {
    const facts = codex(
      meta({ git: { branch: "main" } }),
      // The first line of the session that it goes on from.
      meta({ id: "c-0", cwd: "/srv/old", source: "exec" }),
      context("model-a"),
      asked("<environment_context>"),
      asked(),
      count(sums(100, 5, 60, 10), sums(100, 5, 60, 10)),
      count(sums(100, 5, 60, 10), sums(100, 5, 60, 10)),
      context("model-b", "/srv/shop/web"),
      count(sums(150, 9, 80, 10), sums(50, 4, 20, 0)),
      item({ type: "message", role: "assistant", phase: "final_answer" }, 8),
    )
    expect(facts).toEqual({
      ...{
        id: "c-1",
        folder: "/srv/shop/web",
        branch: "main",
        startedAt: Date.parse(at(0)),
        lastAt: Date.parse(at(8)),
      },
      ...{ asked: 1, last: "said", startedBy: "person", replies: null, tooLong: 0, broken: 0 },
      tokens: [
        { model: "model-a", ...NONE, input: 30, output: 5, cacheRead: 60, cacheWrite: 10 },
        { model: "model-b", ...NONE, input: 30, output: 4, cacheRead: 20 },
      ],
    })
  })
  it("is not at its end when the agent speaks in the middle of its work", () => {
    const line = item({ type: "message", role: "assistant", phase: "commentary" }, 9)
    expect(codex(meta(), asked(), line)).toMatchObject({ last: "person", lastAt: Date.parse(at(9)) })
  })
  it("has the folder and the branch of its own first line, and not of the session that it goes on from", () => {
    expect(codex(meta(), meta({ id: "c-0", cwd: "/srv/old", git: { branch: "old" } }))).toMatchObject({
      ...{ id: "c-1", folder: "/srv/shop", branch: null },
    })
  })
  it("takes the last step when the sums began anew or are those of another session", () => {
    const facts = codex(context("m"), count(sums(900, 90), sums(10, 1)), count(sums(20, 2), sums(20, 2)))
    expect(facts.tokens).toEqual([{ model: "m", ...NONE, input: 30, output: 3 }])
  })
  it.each([
    ["asked", asked(), "person", 1],
    ["the rules of a project", asked("# AGENTS.md instructions for /srv"), "said", 0],
    ["a tool that was asked for", item({ type: "custom_tool_call" }), "call", 0],
    ["what it gave", item({ type: "function_call_output" }), "result", 0],
    ["cut off", { type: "event_msg", timestamp: at(1), payload: { type: "turn_aborted" } }, "stopped", 0],
    ["a note that it was cut off", asked("<turn_aborted>"), "said", 0],
    ["said in the middle", item({ type: "message", role: "assistant", phase: "commentary" }), "said", 0],
    ["a thought", item({ type: "reasoning" }), "said", 0],
    ["a note to the agent", item({ type: "message", role: "developer" }), "said", 0],
  ])("knows who did the last thing: %s", (_, line, last, n) => {
    expect(codex(meta(), item({ type: "message", role: "assistant" }), line)).toMatchObject({ last, asked: n })
  })
  it.each([
    ["a run with no prompt", { source: "exec" }],
    ["one that an agent started", { source: { subagent: "review" } }],
    ["a thread of an agent", { thread_source: "subagent" }],
  ])("is started by a program: %s", (_, more) => {
    expect(codex(meta(more), asked())).toMatchObject({ startedBy: "program", last: "program", asked: 0 })
  })
})

describe("a reply with an id", () => {
  const record = (id: unknown, input: number, output: number, more: object = {}) => ({
    ...{ type: "token_usage_record", timestamp: at(3) },
    payload: { response_id: id, usage: { input_tokens: input, output_tokens: output }, ...more },
  })
  it("is asked about once, and has no tokens where it doesn't count", () => {
    const asks: Array<string> = []
    const counts = (id: string) => {
      asks.push(id)
      return id !== "m-2"
    }
    const lines = [agent("m-1", ["text"]), agent("m-2", ["text"]), agent("m-2", ["tool_use"]), agent("m-1", ["text"])]
    const facts = read("claude", lines, { ...LIMITS, counts }).facts
    expect(asks).toEqual(["m-1", "m-2"])
    expect(facts).toMatchObject({ last: "said", replies: 1, tokens: [{ model: "model-a", input: 1, output: 10 }] })
  })
  it("is what counts for codex, and not the sums, which a copy begins with", () => {
    const facts = codex(
      ...[meta(), context("model-a"), record("r-1", 100, 5), count(sums(900, 90), sums(100, 5))],
      ...[record("r-2", 50, 4, { model: "model-b" }), count(sums(950, 94), sums(50, 4))],
    )
    expect(facts.tokens).toEqual([
      { model: "model-a", ...NONE, input: 100, output: 5 },
      { model: "model-b", ...NONE, input: 50, output: 4 },
    ])
    expect(facts.replies).toBe(2)
  })
  it("leaves it to the sums when its id is no good", () => {
    const facts = codex(meta(), context("m"), record(`${MARK} no id`, 100, 5), count(sums(100, 5), sums(100, 5)))
    expect(facts.tokens).toEqual([{ model: "m", ...NONE, input: 100, output: 5 }])
    expect(facts.replies).toBeNull()
  })
})

describe("a helper of codex", () => {
  const helperOf = (...lines: ReadonlyArray<object>) => {
    const { isHelper, helps } = read("codex", lines)
    return [isHelper, helps]
  }
  const spawned = (parent: unknown) => ({ source: { subagent: { thread_spawn: { parent_thread_id: parent } } } })
  it.each([
    ["no helper", {}, [false, null]],
    ["one that goes on from another", { forked_from_id: "c-0", session_id: "c-1" }, [false, null]],
    ["the first session of all", { ...spawned("c-8"), parent_thread_id: "c-8", session_id: "c-9" }, [true, "c-9"]],
    ["the one that started it", { ...spawned("c-8"), session_id: "c-1", parent_thread_id: "c-8" }, [true, "c-8"]],
    ["only in its source", spawned("c-8"), [true, "c-8"]],
    ["by its thread", { thread_source: "subagent", parent_thread_id: "c-8" }, [true, "c-8"]],
    ["nobody says which", { source: { subagent: "review" } }, [true, null]],
    ["no good id", { ...spawned(`${MARK} no id`), session_id: 7 }, [true, null]],
  ])("names its session: %s", (_, more, is) => {
    expect(helperOf(meta(more))).toEqual(is)
    // The first line of the session that it has a copy of comes after its own.
    expect(helperOf(meta(more), meta({ id: "c-0", ...spawned("c-7") }))).toEqual(is)
  })
})

describe("a line with anything in it", () => {
  const BAD = [
    7,
    true,
    null,
    [],
    {},
    "",
    "\u001b[2J",
    `${MARK} hi`,
    `${MARK} `.repeat(400),
    "../..",
    "x\ny",
    -1,
    1.5,
    1e300,
  ]
  it("takes no field of a wrong type or length, and breaks nothing", () => {
    for (const bad of BAD) {
      const lines = [
        { ...LINE, ...{ type: "user", sessionId: bad, cwd: bad, gitBranch: bad, timestamp: bad, message: bad } },
        agent("m-1", ["text"], {}, { model: bad, usage: usage(bad as number, bad as number, { cache_creation: bad }) }),
        agent("m-1", ["text"], {}, { id: bad, usage: bad, content: bad }),
        agent("m-2", ["text"], {}, { usage: usage(1, 1, { iterations: bad }) }),
      ]
      const facts = claude(...lines)
      expect(facts).toMatchObject({ id: "s-1", folder: "/srv/shop", branch: "main", broken: 0 })
      expect(JSON.stringify(facts)).not.toContain(MARK)
      const other = codex(
        { type: "session_meta", timestamp: bad, payload: { id: bad, cwd: bad, git: bad, source: bad } },
        { type: "turn_context", payload: { model: bad, cwd: bad } },
        count({ input_tokens: bad, output_tokens: bad }, { input_tokens: bad }),
        item({ type: bad, role: bad, content: bad }),
        { type: bad, payload: bad },
      )
      expect(other).toMatchObject({ id: null, folder: null, branch: null, broken: 0 })
      expect(JSON.stringify(other)).not.toContain(MARK)
    }
  })
  it("counts one that is no JSON, and passes over one of another kind", () => {
    const lines = ["{", "nonsense", "", "3", "null", "[]", `"${MARK}"`, `{"__proto__":{"type":"user"}}`]
    expect(claude(...lines)).toEqual({ ...NO_READING.facts, broken: 2 })
    expect(read("gemini", [typed()])).toEqual(NO_READING)
  })
  it("takes no time that is to come, or that is no time", () => {
    for (const timestamp of [
      "2026-03-01T00:00:00Z",
      "1969-01-01T00:00:00Z",
      "2026-13-41T00:00:00Z",
      "yesterday",
      "2026",
    ])
      expect(claude(typed({ timestamp }))).toMatchObject({ startedAt: null, lastAt: null, asked: 1 })
  })
  it("keeps the tokens of a model whose name is no name, and not the name", () => {
    for (const model of [`${MARK} hi`, "x".repeat(101), 7]) {
      const tokens = [{ model: null, ...NONE, input: 1, output: 10 }]
      expect(claude(agent("m-1", ["text"], {}, { model })).tokens).toEqual(tokens)
      expect(codex(context(model as string), count(sums(1, 10), sums(1, 10))).tokens).toEqual(tokens)
    }
  })
  it("has sums that stay whole numbers", () => {
    const big = usage(1e9, 1e9 + 1)
    expect(claude(agent("m-1", ["text"], {}, { usage: big })).tokens).toEqual([
      { model: "model-a", ...NONE, input: 1e9 },
    ])
    const most = codex(context("m"), count(sums(1, 1), sums(1, 1)), count(sums(1e15, 1e15 + 2)))
    expect(most.tokens.every((t) => Number.isSafeInteger(t.input) && Number.isSafeInteger(t.output))).toBe(true)
  })
})
