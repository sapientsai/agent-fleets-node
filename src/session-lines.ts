/**
 * What a session's file says in numbers, ids and times, one line after the other. It touches nothing. A line holds what people and
 * agents said, and anything else that somebody put there. So each field is taken only when it has the right type and a length that is
 * allowed, and of a text only the first words are looked at, to tell who it is from. None of it is ever kept.
 */
import { List, None, Option, Try, type Wire } from "functype"

import { isShownPath } from "./find"

/**
 * Who did the last thing. `person` and `program` asked for something, `said` is the agent that spoke, `call` is a tool that it asked
 * for and that gave nothing back yet, `result` is one that did, and `stopped` is a person who cut the agent off. For `antigravity` that
 * can have been a limit of time, and a `person` a program.
 */
export type Who = "person" | "program" | "said" | "call" | "result" | "stopped"
type Amounts = {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite5m: number
  readonly cacheWrite1h: number
  /** Written to the cache, where the program doesn't say for how long. */
  readonly cacheWrite: number
}
/** Of one model. Null is for all whose name is no good, or that came after the most that are kept. */
export type ModelTokens = Wire<{ readonly model: string | null } & Amounts>
export type SessionFacts = Wire<{
  readonly id: string | null
  /** The folder and the branch that it named last. */
  readonly folder: string | null
  readonly branch: string | null
  readonly startedAt: number | null
  readonly lastAt: number | null
  /** How many requests a person typed. */
  readonly asked: number
  readonly last: Who | null
  readonly startedBy: "person" | "program" | null
  /** How many replies have their tokens here, or null when the program told tokens with no name of the reply. */
  readonly replies: number | null
  readonly tokens: ReadonlyArray<ModelTokens>
  /** Lines that were passed over, because they were too long or no JSON. */
  readonly tooLong: number
  readonly broken: number
}>
/**
 * One reply can stand on several lines, and each has all of its tokens again. So the last few are known by their ids. One that counts
 * in another session has no tokens here.
 */
export type Reply = { readonly id: string; readonly isHere: boolean; readonly tokens: ReadonlyArray<ModelTokens> }
/** The facts so far, and what the next line needs. */
export type Reading = Wire<{
  readonly facts: SessionFacts
  readonly replies: ReadonlyArray<Reply>
  /** The model that `codex` named last, and the sums that it told last. */
  readonly model: string | null
  readonly sums: Amounts | null
  /** Whether `codex` tells the tokens of each reply by its id. Then the sums are not needed. */
  readonly isByReply: boolean
  /** Whether this is a helper that an agent started, and the id of the session that it helps, when its first line says it. */
  readonly isHelper: boolean
  readonly helps: string | null
}>
export type LineLimits = {
  readonly models: number
  /** A time after this is no good, or a made-up one would stand before all others for ever. */
  readonly latest: number
  /** Asked once for each reply: whether it counts here, and not in another session or further up. */
  readonly counts: (reply: string) => boolean
}
type Fields = Readonly<Record<string, unknown>>

export const MOST_MODELS = 8
const MOST_REPLIES = 4
/** The calls in one reply. */
const MOST_CALLS = 8
/** In one reply, and in all. Sums of these stay whole numbers. */
const MOST_TOKENS = 1e9
const MOST_SUM = 1e15
const ID = /^[\w-]{1,100}$/
const MODEL = /^[\w.:@/[\]-]{1,100}$/
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/
const MOST_BRANCH = 255
const UNSEEN = /[\p{Cc}\p{Cf}]/u
/** How much of a text is looked at. */
const START = 200
/** What a program writes in the place of a person: notices, what a command gave, and what was said before. */
const NOT_TYPED = /^(?:<|Caveat:|This session is being continued|# AGENTS\.md)/
const CUT_OFF = "[Request interrupted"

export const NO_READING: Reading = {
  facts: {
    ...{ id: null, folder: null, branch: null, startedAt: null, lastAt: null },
    ...{ asked: 0, last: null, startedBy: null, replies: 0, tokens: [], tooLong: 0, broken: 0 },
  },
  ...{ replies: [], model: null, sums: null, isByReply: false, isHelper: false, helps: null },
}

const fieldsIn = (v: unknown): Fields => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Fields) : {})
const matching = (v: unknown, most: number, pattern: RegExp): Option<string> =>
  Option(typeof v === "string" && v.length <= most && pattern.test(v) ? v : undefined)
export const idIn = (v: unknown): Option<string> => matching(v, 100, ID)
const modelIn = (v: unknown): Option<string> => matching(v, 100, MODEL)
const folderIn = (v: unknown): Option<string> => Option(isShownPath(v) ? v : undefined)
const branchIn = (v: unknown): Option<string> =>
  // With no branch checked out, `HEAD` stands there.
  Option(
    typeof v === "string" && v !== "" && v !== "HEAD" && v.length <= MOST_BRANCH && !UNSEEN.test(v) ? v : undefined,
  )
const timeIn = (v: unknown, latest: number): Option<number> =>
  matching(v, 40, TIME)
    .map((t) => Date.parse(t))
    .filter((t) => t >= 0 && t <= latest)
const tokensIn = (v: unknown): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MOST_TOKENS ? v : 0
const sumIn = (v: unknown): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MOST_SUM ? v : 0

const NOTHING: Amounts = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0 }
const within = (n: number): number => Math.min(Math.max(0, n), MOST_SUM)
const added = (a: Amounts, b: Amounts, sign: 1 | -1): Amounts => ({
  input: within(a.input + sign * b.input),
  output: within(a.output + sign * b.output),
  cacheRead: within(a.cacheRead + sign * b.cacheRead),
  cacheWrite5m: within(a.cacheWrite5m + sign * b.cacheWrite5m),
  cacheWrite1h: within(a.cacheWrite1h + sign * b.cacheWrite1h),
  cacheWrite: within(a.cacheWrite + sign * b.cacheWrite),
})
const isAnything = (a: Amounts): boolean =>
  a.input + a.output + a.cacheRead + a.cacheWrite5m + a.cacheWrite1h + a.cacheWrite > 0
/** A model that came when the list was full has its tokens under null, and finds them there again. */
const tally = (
  all: ReadonlyArray<ModelTokens>,
  one: ModelTokens,
  sign: 1 | -1,
  most: number,
): ReadonlyArray<ModelTokens> => {
  const isKnown = all.some((t) => t.model === one.model)
  const isFull = all.filter((t) => t.model !== null).length >= most
  const model = isKnown || !isFull ? one.model : null
  return all.some((t) => t.model === model)
    ? all.map((t) => (t.model === model ? { model, ...added(t, one, sign) } : t))
    : all.concat({ model, ...added(NOTHING, one, sign) })
}

/** The tokens of a session and of its helpers, by model. */
export const together = (
  all: ReadonlyArray<ReadonlyArray<ModelTokens>>,
  most = MOST_MODELS,
): ReadonlyArray<ModelTokens> =>
  all.flat().reduce<ReadonlyArray<ModelTokens>>((sum, one) => tally(sum, one, 1, most), [])

type Seen = {
  readonly id?: Option<string>
  readonly folder?: Option<string>
  readonly branch?: Option<string>
  readonly at?: Option<number>
  readonly startedBy?: SessionFacts["startedBy"]
}
/** The first id and start, the last folder and branch, and the first and the last time. */
const seenIn = (
  r: Reading,
  { id = None(), folder = None(), branch = None(), at = None(), startedBy = null }: Seen,
): Reading => ({
  ...r,
  facts: {
    ...r.facts,
    id: r.facts.id ?? id.orNull(),
    folder: folder.orNull() ?? r.facts.folder,
    branch: branch.orNull() ?? r.facts.branch,
    startedAt: at.fold(
      () => r.facts.startedAt,
      (t) => Math.min(t, r.facts.startedAt ?? t),
    ),
    lastAt: at.fold(
      () => r.facts.lastAt,
      (t) => Math.max(t, r.facts.lastAt ?? t),
    ),
    startedBy: r.facts.startedBy ?? startedBy,
  },
})
const doneBy = (r: Reading, who: Option<Who>): Reading =>
  who.fold(
    () => r,
    (last) => ({ ...r, facts: { ...r.facts, last, asked: r.facts.asked + (last === "person" ? 1 : 0) } }),
  )

const partsIn = (content: unknown): ReadonlyArray<unknown> => (Array.isArray(content) ? content : [])
const hasPart = (content: unknown, type: string): boolean => partsIn(content).some((p) => fieldsIn(p).type === type)
/** The first words, from the first part that has any. */
const startOf = (content: unknown): string => {
  const text =
    typeof content === "string"
      ? content
      : partsIn(content)
          .map((p) => fieldsIn(p).text)
          .find((t) => typeof t === "string" && /\S/.test(t))
  return typeof text === "string" ? text.trimStart().slice(0, START) : ""
}
/** For a program that doesn't say whose words these are. */
const byWords = (content: unknown, asker: "person" | "program"): Option<Who> => {
  const start = startOf(content)
  if (start.startsWith(CUT_OFF)) return Option<Who>("stopped")
  return start === "" || NOT_TYPED.test(start) ? None() : Option<Who>(asker)
}

/** Whether another program runs `claude`, and not a person. */
const isSdk = (entrypoint: unknown): boolean => typeof entrypoint === "string" && entrypoint.startsWith("sdk")
const claudeUser = (line: Fields, content: unknown): Option<Who> => {
  if (hasPart(content, "tool_result")) return Option<Who>("result")
  const { kind } = fieldsIn(line.origin)
  const asker = isSdk(line.entrypoint) ? "program" : "person"
  if (typeof kind === "string") return Option<Who>(kind === "human" ? asker : "program")
  if (line.promptSource === "sdk" || line.promptSource === "system") return Option<Who>("program")
  if (line.isMeta === true || line.isCompactSummary === true) return None()
  return typeof line.promptSource === "string" ? Option<Who>(asker) : byWords(content, asker)
}
const claudeAgent = (content: unknown): Option<Who> =>
  // What it only thought is no word to anybody.
  hasPart(content, "tool_use") ? Option<Who>("call") : hasPart(content, "text") ? Option<Who>("said") : None()
const claudeTokens = (model: unknown, usage: Fields): ModelTokens => {
  const split = fieldsIn(usage.cache_creation)
  const cacheWrite5m = tokensIn(split.ephemeral_5m_input_tokens)
  const cacheWrite1h = tokensIn(split.ephemeral_1h_input_tokens)
  return {
    model: modelIn(model).orNull(),
    ...{ input: tokensIn(usage.input_tokens), output: tokensIn(usage.output_tokens) },
    ...{ cacheRead: tokensIn(usage.cache_read_input_tokens), cacheWrite5m, cacheWrite1h },
    cacheWrite: Math.max(0, tokensIn(usage.cache_creation_input_tokens) - cacheWrite5m - cacheWrite1h),
  }
}
/**
 * A reply for which another model was asked as well lists each call. Its sums leave that model out, and count the same words again for
 * each of the other calls. So then the calls count, and not the sums.
 */
const callsIn = (message: Fields): ReadonlyArray<ModelTokens> => {
  const usage = fieldsIn(message.usage)
  const calls = partsIn(usage.iterations)
  return calls.length < 2 || calls.length > MOST_CALLS
    ? [claudeTokens(message.model, usage)]
    : calls.map(fieldsIn).map((c) => claudeTokens(c.model ?? message.model, c))
}
/** The last line of a reply is the one that counts. */
const withReply = (
  r: Reading,
  id: string,
  told: ReadonlyArray<ModelTokens>,
  { models, counts }: LineLimits,
): Reading => {
  const known = Option(r.replies.find((reply) => reply.id === id))
  const isHere = known.fold(
    () => counts(id),
    (reply) => reply.isHere,
  )
  const calls = isHere ? told.filter(isAnything) : []
  const before = known.fold<ReadonlyArray<ModelTokens>>(
    () => [],
    ({ tokens }) => tokens,
  )
  const without = before.reduce((all, one) => tally(all, one, -1, models), r.facts.tokens)
  const tokens = calls.reduce((all, one) => tally(all, one, 1, models), without)
  const replies = r.replies
    .filter((reply) => reply.id !== id)
    .concat({ id, isHere, tokens: calls })
    .slice(-MOST_REPLIES)
  const isNew = isHere && known.isNone()
  const counted = r.facts.replies === null ? null : r.facts.replies + (isNew ? 1 : 0)
  return { ...r, replies, facts: { ...r.facts, replies: counted, tokens } }
}
const spentIn = (r: Reading, message: Fields, limits: LineLimits): Reading => {
  // The program writes a reply of its own, such as that the network is down, under a name that is no model.
  if (typeof message.usage !== "object" || message.usage === null || message.model === "<synthetic>") return r
  return idIn(message.id).fold(
    () => r,
    (id) => withReply(r, id, callsIn(message), limits),
  )
}
const claudeLine = (r: Reading, line: Fields, limits: LineLimits): Reading => {
  const { type, entrypoint } = line
  // One with no version was written anew, with the time of that. It has no tokens, and what was spent before it may be in no file.
  if ((type !== "user" && type !== "assistant") || typeof line.version !== "string") return r
  const message = fieldsIn(line.message)
  const seen = seenIn(r, {
    ...{ id: idIn(line.sessionId), folder: folderIn(line.cwd), branch: branchIn(line.gitBranch) },
    at: timeIn(line.timestamp, limits.latest),
    startedBy: typeof entrypoint === "string" ? (isSdk(entrypoint) ? "program" : "person") : null,
  })
  const spent = type === "assistant" ? spentIn(seen, message, limits) : seen
  // A helper of the agent speaks with the agent only.
  if (line.isSidechain === true) return spent
  return doneBy(spent, type === "assistant" ? claudeAgent(message.content) : claudeUser(line, message.content))
}

const codexSums = (v: unknown): Option<Amounts> => {
  const sums = fieldsIn(v)
  if (typeof sums.input_tokens !== "number") return None()
  // Here the input has in it what was read from the cache and written to it.
  const cacheRead = sumIn(sums.cached_input_tokens)
  const cacheWrite = sumIn(sums.cache_write_input_tokens)
  return Option({
    ...{ ...NOTHING, cacheRead, cacheWrite, output: sumIn(sums.output_tokens) },
    input: Math.max(0, sumIn(sums.input_tokens) - cacheRead - cacheWrite),
  })
}
const isLess = (a: Amounts, b: Amounts): boolean =>
  a.input < b.input || a.output < b.output || a.cacheRead < b.cacheRead || a.cacheWrite < b.cacheWrite
/** One line for each reply, with its id. Versions from before have only the sums. */
const codexReply = (r: Reading, payload: Fields, limits: LineLimits): Reading =>
  idIn(payload.response_id)
    .flatMap((id) => codexSums(payload.usage).map((spent) => ({ id, spent })))
    .fold(
      () => r,
      ({ id, spent }) => {
        const model = modelIn(payload.model).orNull() ?? r.model
        return { ...withReply(r, id, [{ model, ...spent }], limits), isByReply: true }
      },
    )
/** It tells the sums of the session and the last step, and sometimes the same again. So what the sums grew by is what counts. */
const codexSpent = (r: Reading, info: Fields, { models }: LineLimits): Reading =>
  codexSums(info.total_token_usage).fold(
    () => r,
    (sums) => {
      const step = Option(r.sums)
        .filter((before) => !isLess(sums, before))
        .fold(
          () => codexSums(info.last_token_usage).getOrElse(() => NOTHING),
          (before) => added(sums, before, -1),
        )
      if (!isAnything(step)) return { ...r, sums }
      const tokens = tally(r.facts.tokens, { model: r.model, ...step }, 1, models)
      return { ...r, sums, facts: { ...r.facts, replies: null, tokens } }
    },
  )
/** A run with no prompt, or one that another agent started, has no person at it. */
const codexStart = ({ source, thread_source: thread }: Fields): "person" | "program" =>
  (source === undefined || (typeof source === "string" && source !== "exec")) &&
  (thread === undefined || thread === "user")
    ? "person"
    : "program"
/** Whether another agent started it to help, and which session it then helps. Helpers of helpers name the first of all. */
const codexHelper = ({
  id,
  source,
  session_id: first,
  parent_thread_id: parent,
  thread_source: thread,
}: Fields): Pick<Reading, "isHelper" | "helps"> => {
  const { subagent } = fieldsIn(source)
  if (subagent === undefined && thread !== "subagent") return { isHelper: false, helps: null }
  const named = List.of<unknown>(first, parent, fieldsIn(fieldsIn(subagent).thread_spawn).parent_thread_id)
  const helps = named.find((v) => v !== id && idIn(v).isSome()).flatMap(idIn)
  return { isHelper: true, helps: helps.orNull() }
}
const codexItem = (r: Reading, { type, role, phase, content }: Fields): Option<Who> => {
  if (type === "message" && role === "user") return byWords(content, r.facts.startedBy ?? "person")
  // What it says in the middle of its work ends nothing.
  if (type === "message") return role === "assistant" && phase !== "commentary" ? Option<Who>("said") : None()
  if (typeof type !== "string") return None()
  return type.endsWith("_call_output") ? Option<Who>("result") : type.endsWith("_call") ? Option<Who>("call") : None()
}
const codexLine = (r: Reading, line: Fields, limits: LineLimits): Reading => {
  const payload = fieldsIn(line.payload)
  const at = timeIn(line.timestamp, limits.latest)
  if (line.type === "session_meta") {
    // One that goes on from another session has the first line of that one too, and only the first is its own.
    if (r.facts.startedBy !== null || r.isHelper) return r
    const branch = branchIn(fieldsIn(payload.git).branch)
    return {
      ...seenIn(r, {
        ...{ id: idIn(payload.id), folder: folderIn(payload.cwd), branch, at, startedBy: codexStart(payload) },
      }),
      ...codexHelper(payload),
    }
  }
  if (line.type === "turn_context")
    return { ...seenIn(r, { folder: folderIn(payload.cwd) }), model: modelIn(payload.model).orNull() }
  if (line.type === "token_usage_record") return codexReply(r, payload, limits)
  if (line.type === "event_msg") {
    if (payload.type === "token_count") return r.isByReply ? r : codexSpent(r, fieldsIn(payload.info), limits)
    return payload.type === "turn_aborted" ? doneBy(seenIn(r, { at }), Option<Who>("stopped")) : r
  }
  if (line.type !== "response_item") return r
  return doneBy(seenIn(r, { at }), codexItem(r, payload))
}

/**
 * A tool that was cancelled gave back that it was, and the agent can go on after it. Only a reply that was is the end of the work. It
 * can have been a person or a limit of time: the file doesn't say.
 */
const antigravityWho = ({ type, status, tool_calls: calls }: Fields): Option<Who> => {
  if (type === "USER_INPUT") return Option<Who>("person")
  if (type === "GENERIC") return Option<Who>("result")
  if (type !== "PLANNER_RESPONSE") return None()
  return Option<Who>(status === "CANCELED" ? "stopped" : partsIn(calls).length > 0 ? "call" : "said")
}
/** Its lines don't say which session this is. So the id is there before the first one, and is in the name of each reply. */
const antigravityLine = (r: Reading, line: Fields, limits: LineLimits): Reading => {
  const { type, step_index: step } = line
  const seen = doneBy(seenIn(r, { at: timeIn(line.created_at, limits.latest) }), antigravityWho(line))
  if (type !== "PLANNER_RESPONSE" || typeof step !== "number" || !Number.isSafeInteger(step) || step < 0) return seen
  const spent: ModelTokens = {
    ...{ model: modelIn(line.model).orNull(), ...NOTHING },
    // Here the input has nothing in it of what was read from the cache.
    ...{ input: tokensIn(line.input_tokens), output: tokensIn(line.output_tokens) },
    cacheRead: tokensIn(line.cache_read_tokens),
  }
  return withReply(seen, `${r.facts.id ?? ""}/${step}`, [spent], limits)
}

const READERS = List.of(
  { agent: "claude", read: claudeLine },
  { agent: "codex", read: codexLine },
  { agent: "antigravity", read: antigravityLine },
)
/** What is known after one more line. One that is no JSON is counted, and an empty one is nothing. */
export const afterLine = (agent: string, r: Reading, text: string, limits: LineLimits): Reading => {
  if (text === "") return r
  return Try(() => fieldsIn(JSON.parse(text))).fold(
    () => ({ ...r, facts: { ...r.facts, broken: r.facts.broken + 1 } }),
    (fields) =>
      READERS.find((reader) => reader.agent === agent).fold(
        () => r,
        ({ read }) => read(r, fields, limits),
      ),
  )
}
export const afterTooLong = (r: Reading): Reading => ({
  ...r,
  facts: { ...r.facts, tooLong: r.facts.tooLong + 1 },
})
