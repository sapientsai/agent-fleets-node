/** `history.db`, with the real SQLite in a folder of its own. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { describe, expect, it, vi } from "vitest"

import type { Places } from "../src/files"
import { type Measured, MOST_KEPT, openStore, storePath } from "../src/store"
import { places, put } from "./fixture"

const sample = (at: number): Measured => ({ at, cpu: 1.5, ram: null, disk: 3, gpu: null, vram: null })
const open = (p: Places) => {
  const say = vi.fn<(text: string) => void>()
  return { say, made: openStore(p, say) }
}
const store = (p: Places) => open(p).made.orThrow()
const whyNot = (p: Places): string =>
  open(p).made.fold(
    (e) => e.message,
    () => "it opened",
  )
const rows = (p: Places) => {
  const db = new DatabaseSync(storePath(p), { readOnly: true })
  try {
    return db.prepare("SELECT seq, sample FROM sample ORDER BY seq").all()
  } finally {
    db.close()
  }
}
/** A database of our own, with something done to it by another program. */
const changed = (sql: string) => {
  const p = places()
  const first = store(p)
  first.add([sample(1)]).orThrow()
  first.close()
  const db = new DatabaseSync(storePath(p))
  db.exec(sql)
  db.close()
  return { p, epoch: first.epoch }
}

describe("the store", () => {
  it("is made for this user alone, and keeps its epoch and its samples", () => {
    const p = places()
    const first = store(p)
    expect([first.newestAt.isNone(), first.kept()]).toEqual([true, 0])
    first.add([sample(1), sample(2)]).orThrow()
    for (const f of ["", "-wal", "-shm"]) expect(statSync(`${storePath(p)}${f}`).mode & 0o777).toBe(0o600)
    expect(statSync(p.data).mode & 0o777).toBe(0o700)
    first.close()
    const { say, made } = open(p)
    const again = made.orThrow()
    expect([again.epoch, again.newestAt.orNull(), again.kept()]).toEqual([first.epoch, 2, 2])
    expect(say).not.toHaveBeenCalled()
    again.close()
    expect(rows(p)).toEqual([1, 2].map((n) => ({ seq: n, sample: JSON.stringify(sample(n)) })))
  })
  it("gives the oldest after a number, and no more than asked for", () => {
    const p = places()
    const s = store(p)
    s.add([1, 2, 3, 4, 5].map(sample)).orThrow()
    expect(s.after(1, 3).orThrow()).toEqual([2, 3, 4].map((n) => ({ seq: n, ...sample(n) })))
    expect([s.after(4, 500).orThrow().length, s.after(5, 500).orThrow()]).toEqual([1, []])
    s.close()
    expect(s.after(0, 1).isLeft()).toBe(true)
  })
  it("gives one that is no good as an empty one from long ago, so that it holds nothing up and nothing leaves by it", () => {
    const { p } = changed(`INSERT INTO sample (sample) VALUES ('{"at":2,"cpu":"secret"}'), ('{'), ('null')`)
    const none = { at: 0, cpu: null, ram: null, disk: null, gpu: null, vram: null }
    expect(store(p).after(0, 9).orThrow()).toEqual([
      { seq: 1, ...sample(1) },
      ...[2, 3, 4].map((seq) => ({ seq, ...none })),
    ])
  })
  it("gives each database an epoch of its own", () => {
    expect(store(places()).epoch).not.toBe(store(places()).epoch)
  })
  it("keeps the newest 14 days, and never gives a number twice", () => {
    const p = places()
    const s = store(p)
    s.add(Array.from({ length: MOST_KEPT }, (_, i) => sample(i + 1))).orThrow()
    expect(s.kept()).toBe(20_160)
    s.add([sample(MOST_KEPT + 1), sample(MOST_KEPT + 2)]).orThrow()
    expect(s.kept()).toBe(20_160)
    s.close()
    expect([rows(p).at(0)?.seq, rows(p).at(-1)?.seq]).toEqual([3, MOST_KEPT + 2])
  })
  it("writes to a log beside it, so that a write is one append", () => {
    const { p } = changed("SELECT 1")
    store(p)
    const db = new DatabaseSync(storePath(p), { readOnly: true })
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" })
    db.close()
  })

  it.each([
    ["is no database", (path: string) => writeFileSync(path, "some text ".repeat(500)), "SQLite error 26"],
    ["was cut short", (path: string) => truncateSync(path, 5000), "SQLite error 11"],
    ["is over 64 MB", (path: string) => truncateSync(path, 65 * 1024 * 1024), "it is over 64 MB"],
  ])("is thrown away and made again when it %s", (_, harm, why) => {
    const { p, epoch } = changed("SELECT 1")
    harm(storePath(p))
    const { say, made } = open(p)
    const again = made.orThrow()
    expect(say.mock.calls).toEqual([[`history.db is thrown away and made again: ${why}`]])
    expect([again.epoch === epoch, again.kept()]).toEqual([false, 0])
    again.add([sample(3)]).orThrow()
    expect(statSync(storePath(p)).size).toBeLessThan(1024 * 1024)
  })
  it.each([
    ["has no samples table", "DROP TABLE sample", "SQLite error 1"],
    ["has no epoch", "DELETE FROM about", "it is broken"],
    ["has an epoch that is no id", "UPDATE about SET epoch = 'x'", "it is broken"],
  ])("is thrown away and made again when it %s", (_, sql, why) => {
    const { say, made } = open(changed(sql).p)
    expect(made.orThrow().kept()).toBe(0)
    expect(say.mock.calls).toEqual([[`history.db is thrown away and made again: ${why}`]])
  })
  it("is thrown away when only an old part of it is broken, which no write would show", () => {
    const p = places()
    const first = store(p)
    first.add(Array.from({ length: 2000 }, (_, i) => sample(i + 1))).orThrow()
    first.close()
    const bytes = readFileSync(storePath(p))
    // One whole page in the middle.
    writeFileSync(storePath(p), bytes.fill(0xff, 10 * 4096, 11 * 4096))
    const { say, made } = open(p)
    expect(made.orThrow().kept()).toBe(0)
    expect(say).toHaveBeenCalledTimes(1)
  })
  it("is left as it is, to the byte, when a newer version wrote it", () => {
    const { p } = changed("DROP TABLE sample; PRAGMA journal_mode = DELETE; PRAGMA user_version = 2")
    const before = readFileSync(storePath(p))
    expect(whyNot(p)).toBe("history.db can't be used: a newer version wrote it")
    expect(readFileSync(storePath(p)).equals(before)).toBe(true)
  })
  it("is left as it is while another program holds it", () => {
    const { p } = changed("SELECT 1")
    const other = new DatabaseSync(storePath(p))
    other.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE")
    expect(whyNot(p)).toBe("history.db can't be used: SQLite error 5")
    other.exec("COMMIT")
    other.close()
    expect(rows(p)).toHaveLength(1)
  })
  it("is not used, nor thrown away, when others can write to it, or it is a link", () => {
    const { p } = changed("SELECT 1")
    chmodSync(storePath(p), 0o666)
    expect(whyNot(p)).toBe("history.db can't be used: others can write to it")
    expect(rows(p)).toHaveLength(1)
    const q = places()
    mkdirSync(q.data, { recursive: true, mode: 0o700 })
    symlinkSync(storePath(p), storePath(q))
    expect(whyNot(q)).toBe("history.db can't be used: it is not a file")
  })
  it("is not made in a folder that others can write to, or where a file is", () => {
    const p = places()
    mkdirSync(p.data, { recursive: true })
    chmodSync(p.data, 0o777)
    expect(whyNot(p)).toContain("can't be trusted: others can write to it")
    expect(existsSync(storePath(p))).toBe(false)
    const q = places()
    mkdirSync(dirname(q.data), { recursive: true })
    put(q.data, "")
    expect(whyNot(q)).not.toBe("it opened")
  })
  it("adds all or nothing, and says why without the path or the sample", () => {
    const p = places()
    const s = store(p)
    s.add([sample(1)]).orThrow()
    const other = new DatabaseSync(storePath(p))
    other.exec(
      "CREATE TRIGGER no BEFORE INSERT ON sample WHEN new.sample LIKE '%:3,%' BEGIN SELECT raise(ABORT, 'secret'); END",
    )
    expect(s.add([{ ...sample(2), disk: 1 }, sample(3)]).fold(String, () => "")).toBe("Error: SQLite error 19")
    s.close()
    other.close()
    expect(rows(p)).toHaveLength(1)
  })
  it("is off, and says so, on a Node that has no SQLite", () => {
    const none = vi.spyOn(process, "getBuiltinModule").mockReturnValue(undefined)
    const p = places()
    expect(whyNot(p)).toBe("history.db can't be used: this Node has no SQLite")
    none.mockRestore()
    expect(existsSync(storePath(p))).toBe(false)
  })
})
