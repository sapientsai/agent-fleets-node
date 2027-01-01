/**
 * Makes a large set of made-up sessions and says how long the first fill of the index takes. It is no test, and CI doesn't run it:
 *
 *   node --import tsx test/measure-sessions.ts [files] [megabytes]
 *
 * Of 7 files, 6 are those of helpers. And each tenth session went on from the one before it, so it begins with all of its lines.
 *
 * It writes in a new folder under the system's temporary one, and takes that away again.
 */
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as turn } from "node:timers/promises"

import { Option } from "functype"

import { placesIn } from "../src/files"
import { openSessions, readSessions } from "../src/session-db"
import { INDEX_LIMITS, lookIntoSessions } from "../src/session-index"

const FILES = Number(process.argv[2] ?? 5000)
const BYTES = Number(process.argv[3] ?? 2000) * 1e6
/** Each of these files has one line of 5 MB, and the first has one that is too long to be read. */
const EVERY = 50
const SESSIONS = Math.ceil(FILES / 7)
const LONG = 5e6
const DAY = 24 * 60 * 60_000
const start = Date.now() - 30 * DAY

const line = (o: object): string => `${JSON.stringify(o)}\n`
const claude = (id: string, i: number, type: string, message: object, isHelper = false): string =>
  line({
    ...{ parentUuid: null, isSidechain: isHelper, type, message, uuid: `${id}-${i}`, cwd: `/srv/shop-${i % 7}` },
    ...{ timestamp: new Date(start + i * 1000).toISOString(), version: "2.0.0", entrypoint: "cli", gitBranch: "main" },
    ...{ sessionId: id, ...(type === "user" && i % 10 === 0 ? { origin: { kind: "human" } } : {}) },
  })
const said = (from: string, i: number, text: string): object => ({
  ...{
    id: `msg_${from}_${i}`,
    model: "claude-x-1",
    content: [{ type: i % 3 === 0 ? "text" : "tool_use", text, input: { text } }],
  },
  usage: { input_tokens: 3, output_tokens: 250, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 800 },
})
const gave = (text: string): object => ({ content: [{ type: "tool_result", tool_use_id: "x", content: text }] })
let replies = 0
/** `name` is in the ids of its replies, and `bytes` is where it ends. */
const fill = (path: string, id: string, name: string, bytes: number, longs: ReadonlyArray<number>): void => {
  const isHelper = id !== name
  const fd = openSync(path, "w", 0o600)
  let written = longs.reduce((sum, long) => sum + writeSync(fd, claude(id, 1, "user", gave("x".repeat(long)))), 0)
  for (let i = 0; written < bytes; i++) {
    const text = 'some words, with "quotes" and a\nnew line. '.repeat(10 + ((i * 7) % 60))
    const message = i % 10 === 0 ? { content: text } : i % 2 === 0 ? gave(text) : said(name, i, text)
    if (i % 2 === 1) replies++
    written += writeSync(fd, claude(id, i, i % 2 === 0 ? "user" : "assistant", message, isHelper))
  }
  closeSync(fd)
}

const home = mkdtempSync(join(tmpdir(), "fleet-node-measure-"))
try {
  let copies = 0
  const paths = Array.from({ length: FILES }, (_, i) => {
    const nth = i % SESSIONS
    const project = join(home, ".claude", "projects", `-srv-shop-${nth % 100}`)
    const idOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
    const id = idOf(nth)
    const dir = i < SESSIONS ? project : join(project, id, "subagents")
    mkdirSync(dir, { recursive: true })
    const path = join(dir, i < SESSIONS ? `${id}.jsonl` : `agent-${i}.jsonl`)
    // A copy has the replies of the one that it went on from, by their ids.
    const name = i >= SESSIONS ? `helper-${i}` : id
    if (i < SESSIONS && nth % 10 === 9) {
      const before = join(home, ".claude", "projects", `-srv-shop-${(nth - 1) % 100}`, `${idOf(nth - 1)}.jsonl`)
      writeFileSync(
        path,
        readFileSync(before, "utf8").replaceAll(`"sessionId":"${idOf(nth - 1)}"`, `"sessionId":"${id}"`),
      )
      copies++
      return path
    }
    fill(path, id, name, BYTES / FILES, i === 0 ? [INDEX_LIMITS.line + 1] : i % EVERY === 0 ? [LONG] : [])
    return path
  })
  const bytes = paths.reduce((sum, path) => sum + statSync(path).size, 0)
  const places = placesIn(home)
  const store = openSessions(places, console.error).orThrow()
  const before = process.memoryUsage.rss()
  let most = before
  let longestWait = 0
  let last = performance.now()
  let asked = 0
  let isOver = false
  // How long anything else in this program would have to wait.
  const watching = (async () => {
    while (!isOver) {
      await turn()
      const now = performance.now()
      longestWait = Math.max(longestWait, now - last)
      last = now
      // To ask costs time too, so not at every turn.
      if (now - asked < 50) continue
      asked = now
      most = Math.max(most, process.memoryUsage.rss())
    }
  })()
  const look = async () =>
    (
      await lookIntoSessions({
        ...{ at: Date.now(), home, store, clones: Option(["/srv/shop-1"]), mayGoOn: () => true },
        stop: new AbortController().signal,
      }).look
    ).orThrow()
  const began = performance.now()
  const cpu = process.cpuUsage()
  let looks = 1
  let state = await look()
  while (state.isMore) {
    state = await look()
    looks++
  }
  const seconds = (performance.now() - began) / 1000
  const used = process.cpuUsage(cpu)
  const again = performance.now()
  await look()
  const idle = performance.now() - again
  isOver = true
  await watching
  const told = readSessions(places, FILES)
    .orThrow()
    .sessions.flatMap((s) => s.tokens.map((t) => t.output))
    .reduce((a, b) => a + b, 0)
  const mb = (n: number): string => (n / 1e6).toFixed(0)
  const db = ["", "-wal"].reduce((sum, end) => sum + statSync(join(places.data, `sessions.db${end}`)).size, 0)
  console.log(
    [
      `files ${state.files}, read to their end ${state.indexed}, ${mb(bytes)} MB, lines too long ${state.tooLong}, no good ${state.broken}`,
      `helpers ${state.helpers}, copies ${copies}, different replies ${replies}, tokens out ${told}, and that should be ${replies * 250}`,
      `first fill ${seconds.toFixed(1)} s in ${looks} looks, ${(bytes / 1e6 / seconds).toFixed(0)} MB a second`,
      `processor ${((used.user + used.system) / 1e6).toFixed(1)} s`,
      `most memory ${mb(most)} MB, and ${mb(before)} MB before it began`,
      `longest wait for anything else ${longestWait.toFixed(0)} ms`,
      `a look with nothing new ${idle.toFixed(0)} ms`,
      `sessions.db ${mb(db)} MB, why ${state.why.getOrElse(() => "none")}`,
    ].join("\n"),
  )
  store.close()
} finally {
  rmSync(home, { recursive: true, force: true })
}
