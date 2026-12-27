/** Files that may not be there, files that are made only once, and a job that ends while it is looked at. */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { None, Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { append, claim } from "../src/audit"
import { createOnce, loadOwn, readOwn, readOwnIfThere } from "../src/files"
import { type NodeStatus, openNode, statusPath } from "../src/node"
import { firstPolicy } from "../src/policy"
import { noteUpdate, updateNoted, updatePath } from "../src/updating"
import { events, fakeHub, jobOrder, joined, places, put, reading, refresh, tempHome, writePolicy } from "./fixture"

const ID = "5d1f0a52-6c1e-4d3a-9f27-000000000002"

describe("a file that may not be there", () => {
  it("is None when it is not, and what it says when it is", () => {
    const path = join(tempHome(), "a.json")
    expect(readOwnIfThere(path, false).orThrow().isNone()).toBe(true)
    expect(
      readOwnIfThere(join(path, "..", "no-folder", "a.json"), false)
        .orThrow()
        .isNone(),
    ).toBe(true)
    expect(readOwn(path, false).swap().orThrow().message).toBe("it is not there")
    put(path, "made up")
    expect(readOwnIfThere(path, false).orThrow().orNull()).toBe("made up")
    // An empty one is there.
    put(path, "")
    expect(readOwnIfThere(path, false).orThrow().orNull()).toBe("")
  })
  it("is an error, and not None, when it is there and can't be used", () => {
    const path = join(tempHome(), "a.json")
    put(path, "made up")
    chmodSync(path, 0o622)
    expect(readOwnIfThere(path, false).swap().orThrow().message).toBe("others can write to it")
    const under = readOwnIfThere(join(path, "a.json"), false)
    expect(under.swap().orThrow().message).toBe("ENOTDIR")
  })
  it("is named, and its path is not, when it can't be used", () => {
    const path = join(tempHome(), "a.json")
    const why = (): string =>
      loadOwn(path, false, () => {
        throw new Error("never asked")
      })
        .swap()
        .orThrow().message
    expect(why()).toBe("a.json can't be used: it is not there")
    put(path, "{")
    expect(why()).toBe("a.json can't be used: it is not JSON")
  })
})

describe("the note of a system update", () => {
  it("is None only when it is not there, because in any other case an update may run", () => {
    const p = places()
    const told = () =>
      updateNoted(p)
        .map(({ id, pid }) => [id.orNull(), pid.orNull()])
        .orNull()
    expect(told()).toBeNull()
    noteUpdate(p, ID, Option(7)).orThrow()
    expect(told()).toEqual([ID, 7])
    noteUpdate(p, ID, None()).orThrow()
    expect(told()).toEqual([ID, null])
    for (const text of ["", "{", "null", "[]", '"it is not there"']) {
      put(updatePath(p), text)
      expect([text, told()]).toEqual([text, [null, null]])
    }
    noteUpdate(p, ID, Option(7)).orThrow()
    chmodSync(updatePath(p), 0o622)
    expect(told()).toEqual([null, null])
  })
})

describe("a file that is made only once", () => {
  it("is made with its folder, for this user alone, and never written over", () => {
    const path = join(tempHome(), "in", "a")
    expect(createOnce(path, "first", true).orThrow()).toBe(true)
    expect(createOnce(path, "second", false).orThrow()).toBe(false)
    expect(readFileSync(path, "utf8")).toBe("first")
    expect([statSync(path).mode & 0o777, statSync(join(path, "..")).mode & 0o777]).toEqual([0o600, 0o700])
  })
  it("is not said to be there when a file has the name of its folder", () => {
    const dir = join(tempHome(), "in")
    writeFileSync(dir, "")
    expect(createOnce(join(dir, "a"), "text", true).swap().orThrow().message).toBe("EEXIST")
    const p = places()
    mkdirSync(join(p.config, ".."), { recursive: true })
    writeFileSync(p.config, "")
    expect(firstPolicy(p).swap().orThrow().message).toBe("EEXIST")
    expect(existsSync(join(p.config, "policy.json"))).toBe(false)
  })
})

describe("an order that can't be claimed", () => {
  it("is not done, and nor is any after it", async () => {
    const hub = await fakeHub()
    const p = joined(places(), hub.url)
    writePolicy(p)
    const read = vi.fn((host: string) => Promise.resolve(reading(host)))
    const node = openNode({ places: p, read })
    writeFileSync(join(p.state, "claims"), "")
    hub.orders.push(refresh(), refresh())
    await node.sync()
    await node.sync()
    expect([events(p), hub.results, read.mock.calls.length]).toEqual([["started"], [], 2])
    const { ordersOff } = JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
    expect(ordersOff).toBe("an order can't be claimed: EEXIST")
    hub.close()
  })
})

describe("a job of another node", () => {
  afterEach(() => vi.restoreAllMocks())
  it("is looked at once, so one that ends at that moment is not also told of as left behind", async () => {
    const hub = await fakeHub()
    const p = joined(places(), hub.url)
    writePolicy(p)
    const { id } = jobOrder("tests")
    claim(p, id).orThrow()
    append(p, { event: "taken", id, action: "run-job", job: "tests", at: Date.now() }).orThrow()
    writeFileSync(join(p.state, "claims", id), String(process.ppid))
    const gone = (): never => {
      throw Object.assign(new Error("made up"), { code: "ESRCH" })
    }
    const kill = vi.spyOn(process, "kill").mockImplementationOnce(() => true)
    kill.mockImplementation(gone)
    const node = openNode({ places: p, read: (host) => Promise.resolve(reading(host)) })
    expect([kill.mock.calls, events(p)]).toEqual([[[process.ppid, 0]], ["taken", "started"]])
    // At the next look it is gone for good, and then it is told.
    await node.sync()
    await node.sync()
    expect(hub.results).toMatchObject([{ id, state: "failed" }])
    hub.close()
  })
})
