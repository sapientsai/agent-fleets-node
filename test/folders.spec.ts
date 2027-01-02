/** The node works only in folders that nobody else can change. */
import * as fs from "node:fs"
import { join } from "node:path"

import { hostReadingIn } from "fleet-collector"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { claim } from "../src/audit"
import { placesIn, replaceOwn } from "../src/files"
import type { Places } from "../src/files"
import { folderFault } from "../src/folders"
import { call, fakeHub, joined, PATIENT, places, refresh, tempHome, TOKEN, writePolicy } from "./fixture"

/** Folders that another user owns, as far as the node can see. Only root could make a real one. */
const anothers = vi.hoisted(() => new Set<string>())
const done = vi.hoisted((): Array<string> => [])
vi.mock("node:fs", async (load) => {
  const real = await load<typeof fs>()
  const asAnothers = <T extends fs.Stats>(path: unknown, s: T): T => {
    if (anothers.has(String(path))) s.uid += 1
    return s
  }
  return {
    ...real,
    lstatSync: (path: string) => asAnothers(path, real.lstatSync(path)),
    writeFileSync: (path: string, text: string, o?: { flush?: boolean }) => {
      real.writeFileSync(path, text, o)
      done.push(o?.flush === true ? "write and sync" : "write")
    },
    renameSync: (from: string, to: string) => {
      real.renameSync(from, to)
      done.push("rename")
    },
    fsyncSync: (fd: number) => {
      real.fsyncSync(fd)
      done.push(real.fstatSync(fd).isDirectory() ? "sync the folder" : "sync a file")
    },
  }
})
beforeEach(() => {
  anothers.clear()
  done.length = 0
})

const DIRS = {
  config: (p: Places) => p.config,
  state: (p: Places) => p.state,
  claims: (p: Places) => join(p.state, "claims"),
  code: (p: Places) => p.code,
  versions: (p: Places) => join(p.code, "versions"),
}
const FAULTS = {
  "a link": (dir: string) => {
    fs.renameSync(dir, `${dir}-real`)
    fs.symlinkSync(`${dir}-real`, dir)
    return "it is a link. Put a real folder there"
  },
  "another user's": (dir: string) => {
    anothers.add(dir)
    return `user ${process.getuid!() + 1} owns it, and not you. Take it back, or move it away`
  },
  "open to the group": (dir: string) => {
    fs.chmodSync(dir, 0o720)
    return `others can write to it. Run: chmod go-w ${dir}`
  },
  "open to all": (dir: string) => {
    fs.chmodSync(dir, 0o702)
    return `others can write to it. Run: chmod go-w ${dir}`
  },
}
/** Joined, allowed everything, and with all five folders. */
const ready = async () => {
  const hub = await fakeHub()
  const p = joined(places(), hub.url)
  writePolicy(p)
  for (const dir of [DIRS.claims(p), DIRS.versions(p)]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return { hub, p }
}
const all = (p: Places): ReadonlyArray<string> =>
  [p.config, p.state, p.code].flatMap((dir) =>
    fs.readdirSync(dir, { recursive: true }).map((f) => {
      const path = join(dir, String(f))
      return fs.statSync(path).isFile() ? `${path}: ${fs.readFileSync(path, "utf8")}` : path
    }),
  )

const CASES = Object.keys(DIRS).flatMap((d) =>
  Object.keys(FAULTS).map((f) => [d, f] as readonly [keyof typeof DIRS, keyof typeof FAULTS]),
)
describe.each(CASES)("with a %s folder that is %s", (which, how) => {
  const broken = async () => {
    const { hub, p } = await ready()
    hub.orders.push(refresh())
    const dir = DIRS[which](p)
    const why = `${dir} can't be trusted: ${FAULTS[how](dir)}`
    return { hub, p, why, was: all(p) }
  }
  it.each([
    ["run", ["run"]],
    ["join", ["join", "HUB", TOKEN, "--host", "box-b"]],
    ["install", ["install"]],
  ])("%s asks nobody, writes nothing, and says why in one line", async (_, argv) => {
    const { hub, p, why, was } = await broken()
    const { code, out, err } = await call(p, ...argv.map((a) => (a === "HUB" ? hub.url : a)))
    expect([code, out]).toEqual([1, ""])
    expect(err.trim().split("\n")).toEqual([expect.stringContaining(why)])
    expect(hub.seen).toEqual([])
    expect(all(p)).toEqual(was)
  })
  it("status tells it, and nothing else", async () => {
    const { p, why } = await broken()
    expect(await call(p, "status")).toEqual({ code: 1, out: `folders   ${why}`, err: "" })
  })
})

describe("the folders", () => {
  it("are no fault when they are not there yet, and join makes both", async () => {
    const [hub, p] = [await fakeHub(), places()]
    expect(folderFault(p).isNone()).toBe(true)
    expect((await call(p, "join", hub.url, TOKEN, "--host", "box-a")).code).toBe(0)
    // launchd opens its log in the second before the node ever runs.
    for (const dir of [p.config, p.state]) expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(folderFault(p).isNone()).toBe(true)
  })
  it("may be read by others, and may lie behind a link", () => {
    const home = tempHome()
    fs.mkdirSync(join(home, "real"))
    fs.symlinkSync(join(home, "real"), join(home, "link"))
    const p = placesIn(join(home, "link"))
    claim(p, "0b8f5a52-6c1e-4d3a-9f27-000000000001").orThrow()
    fs.mkdirSync(p.config, { recursive: true })
    for (const dir of [p.config, p.state, DIRS.claims(p)]) fs.chmodSync(dir, 0o755)
    expect(folderFault(p).orNull()).toBeNull()
  })
  it("are a fault when a file is in their place", () => {
    const p = places()
    fs.mkdirSync(join(p.state, ".."), { recursive: true })
    fs.writeFileSync(p.state, "", {})
    expect(folderFault(p).orNull()).toBe(`${p.state} can't be trusted: it is not a folder. Move it away`)
  })
  it("are not held to an owner where the system has none", () => {
    const p = places()
    fs.mkdirSync(p.state, { recursive: true, mode: 0o700 })
    anothers.add(p.state)
    expect(folderFault(p).isSome()).toBe(true)
    const { getuid } = process
    process.getuid = undefined
    try {
      expect(folderFault(p).isNone()).toBe(true)
    } finally {
      process.getuid = getuid
    }
  })
})

describe("a file that is swapped in", () => {
  it("is on the disk before the swap, and the swap is on the disk after it", () => {
    const p = places()
    const path = join(p.state, "a.json")
    replaceOwn(path, { a: 1 }).orThrow()
    expect(done).toEqual(["write and sync", "rename", "sync the folder"])
    replaceOwn(path, { a: 2 }).orThrow()
    expect(JSON.parse(fs.readFileSync(path, "utf8"))).toEqual({ a: 2 })
    expect(fs.readdirSync(p.state)).toEqual(["a.json"])
  })
})

describe("a reading of this very machine", () => {
  it("is one that the hub can take", async () => {
    const { hub, p } = await ready()
    hub.orders.push(refresh())
    const over = call(p, "run")
    try {
      await vi.waitFor(() => expect(hub.results).toHaveLength(1), PATIENT)
    } finally {
      process.emit("SIGTERM")
    }
    expect((await over).code).toBe(0)
    expect(hub.results).toMatchObject([{ state: "done" }])
    const sent = hub.seen.at(-1)!.body.reading
    expect(hostReadingIn(sent, "box-a", Date.now()).orThrow()).toMatchObject({ host: "box-a" })
  })
})
