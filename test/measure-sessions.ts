/**
 * Makes a large set of made-up sessions and says how long the first fill of the index takes. It is no test, and CI doesn't run it:
 *
 *   node --import tsx test/measure-sessions.ts [files] [megabytes]
 *
 * It writes in a new folder under the system's temporary one, and takes that away again.
 */
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as turn } from "node:timers/promises"

import { Option } from "functype"

import { placesIn } from "../src/files"
import { openSessions } from "../src/session-db"
import { INDEX_LIMITS, lookIntoSessions } from "../src/session-index"

const FILES = Number(process.argv[2] ?? 5000)
const BYTES = Number(process.argv[3] ?? 2000) * 1e6
/** Each of these files has one line of 5 MB, and the first has one that is too long to be read. */
const EVERY = 50
const LONG = 5e6
const DAY = 24 * 60 * 60_000
const start = Date.now() - 30 * DAY

const line = (o: object): string => `${JSON.stringify(o)}\n`
const claude = (id: string, i: number, type: string, message: object): string =>
  line({
    ...{ parentUuid: null, isSidechain: false, type, message, uuid: `${id}-${i}`, cwd: `/srv/shop-${i % 7}` },
    ...{ timestamp: new Date(start + i * 1000).toISOString(), version: "2.0.0", entrypoint: "cli", gitBranch: "main" },
    ...{ sessionId: id, ...(type === "user" && i % 10 === 0 ? { origin: { kind: "human" } } : {}) },
  })
const said = (i: number, text: string): object => ({
  ...{
    id: `msg_${i}`,
    model: "claude-x-1",
    content: [{ type: i % 3 === 0 ? "text" : "tool_use", text, input: { text } }],
  },
  usage: { input_tokens: 3, output_tokens: 250, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 800 },
})
const gave = (text: string): object => ({ content: [{ type: "tool_result", tool_use_id: "x", content: text }] })
const fill = (path: string, id: string, bytes: number, longs: ReadonlyArray<number>): void => {
  const fd = openSync(path, "w", 0o600)
  let written = longs.reduce((sum, long) => sum + writeSync(fd, claude(id, 1, "user", gave("x".repeat(long)))), 0)
  for (let i = 0; written < bytes; i++) {
    const text = 'some words, with "quotes" and a\nnew line. '.repeat(10 + ((i * 7) % 60))
    const message = i % 10 === 0 ? { content: text } : i % 2 === 0 ? gave(text) : said(i, text)
    written += writeSync(fd, claude(id, i, i % 2 === 0 ? "user" : "assistant", message))
  }
  closeSync(fd)
}

const home = mkdtempSync(join(tmpdir(), "fleet-node-measure-"))
try {
  const paths = Array.from({ length: FILES }, (_, i) => {
    const dir = join(home, ".claude", "projects", `-srv-shop-${i % 100}`)
    mkdirSync(dir, { recursive: true })
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`
    const path = join(dir, `${id}.jsonl`)
    fill(path, id, BYTES / FILES, i === 0 ? [INDEX_LIMITS.line + 1] : i % EVERY === 0 ? [LONG] : [])
    return path
  })
  const bytes = paths.reduce((sum, path) => sum + statSync(path).size, 0)
  const places = placesIn(home)
  const store = openSessions(places, console.error).orThrow()
  const before = process.memoryUsage.rss()
  let most = before
  let longestWait = 0
  let last = performance.now()
  let isOver = false
  // How long anything else in this program would have to wait.
  const watching = (async () => {
    while (!isOver) {
      await turn()
      const now = performance.now()
      longestWait = Math.max(longestWait, now - last)
      last = now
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
  const mb = (n: number): string => (n / 1e6).toFixed(0)
  const db = ["", "-wal"].reduce((sum, end) => sum + statSync(join(places.data, `sessions.db${end}`)).size, 0)
  console.log(
    [
      `files ${state.files}, read to their end ${state.indexed}, ${mb(bytes)} MB, lines too long ${state.tooLong}, no good ${state.broken}`,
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
