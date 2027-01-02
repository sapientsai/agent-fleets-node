/** Git clones in the inventory. They are made as plain files here, and no `git` runs. */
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
import { lstat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as wait } from "node:timers/promises"

import { None, Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { PROGRAM_VERSION } from "../src/about"
import { type Clone, plainAddress, settingsIn } from "../src/clone"
import { CLONE_LIMITS, type CloneLook, isIn, lookForClones, repoDirFault } from "../src/clones"
import type { Change, HistoryRequest } from "../src/contract"
import { dbPath } from "../src/database"
import { MOST_FACTS, openFacts, readFacts, readItems } from "../src/facts"
import type { Places } from "../src/files"
import { keeperIn } from "../src/inventory"
import { localIn, localPath } from "../src/local"
import { type Limits, type NodeStatus, openNode, statusPath } from "../src/node"
import { pointerPath } from "../src/pointer"
import {
  besidesCounts,
  call,
  fakeHub,
  HOLDS,
  jobOrder,
  joined,
  noProcesses,
  PATIENT,
  places,
  put,
  reading,
  tempHome,
  writePolicy,
} from "./fixture"

afterEach(() => void vi.unstubAllEnvs())
const A = "a1".repeat(20)
const B = "b2".repeat(20)
const ME = process.getuid!()
const never = new AbortController().signal
const write = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
/** The files of a clone: by their name in `.git`. */
const FOLLOWS = `[core]
	bare = false
[remote "origin"]
	url = https://git.example/team/app.git
	fetch = +refs/heads/*:refs/remotes/origin/*
[branch "main"]
	remote = origin
	merge = refs/heads/main
`
const PLAIN = {
  HEAD: "ref: refs/heads/main\n",
  config: FOLLOWS,
  "refs/heads/main": `${A}\n`,
  "refs/remotes/origin/main": `${A}\n`,
  "logs/HEAD": `${B} ${A} A Name <a@name.example> 1767323045 +0100\tcommit: some words\n`,
}
const make = (path: string, files: Readonly<Record<string, string>> = PLAIN, git = join(path, ".git")): string => {
  mkdirSync(git, { recursive: true })
  mkdirSync(path, { recursive: true })
  for (const [name, text] of Object.entries(files)) write(join(git, name), text)
  return path
}
const without = (...names: ReadonlyArray<keyof typeof PLAIN>) =>
  Object.fromEntries(Object.entries(PLAIN).filter(([k]) => !names.includes(k as keyof typeof PLAIN)))
type More = Parameters<typeof lookForClones>[4]
const lookIn = async (dirs: ReadonlyArray<string>, more: More = {}) =>
  (await lookForClones(1, dirs, () => true, never, more).look).orThrow()
const pathsIn = async (dirs: ReadonlyArray<string>, more: More = {}) =>
  (await lookIn(dirs, more)).found.map((c) => c.path).toSorted()
const one = async (files: Readonly<Record<string, string>>): Promise<Clone> => {
  const dir = make(join(tempHome(), "app"), files)
  return (await lookIn([dir])).found[0]!
}

describe("what a clone says of itself", () => {
  it("is its branch, its remote, its commit and when that changed", async () => {
    const dir = make(join(tempHome(), "app"))
    expect(await lookIn([dir])).toEqual({
      ...{ at: 1, why: None(), unread: [] },
      found: [
        {
          ...{ path: dir, branch: "main", remote: "https://git.example/team/app.git", head: A, upstream: "same" },
          ...{ movedAt: 1_767_323_045_000, stash: false, worktree: false },
        },
      ],
    })
  })
  it("has no branch when a commit is checked out", async () => {
    expect(await one({ ...PLAIN, HEAD: `${B}\n` })).toMatchObject({ branch: null, head: B, upstream: "none" })
    const remote = { ...PLAIN, HEAD: "ref: refs/remotes/origin/main\n" }
    expect(await one(remote)).toMatchObject({ branch: null, head: A, upstream: "none" })
  })
  it("has no commit when it is new", async () => {
    const fresh = await one(without("refs/heads/main", "refs/remotes/origin/main", "logs/HEAD"))
    expect(fresh).toMatchObject({ branch: "main", head: null, upstream: "none", movedAt: null, stash: false })
  })
  it("has its refs in files of their own or packed, and one of its own counts first", async () => {
    const packed = `# pack-refs with: peeled fully-peeled sorted \n${B} refs/heads/main2\n${A} refs/heads/main\n${B} refs/remotes/origin/main\n^${A}\n${B} refs/stash\n`
    const files = { ...without("refs/heads/main", "refs/remotes/origin/main"), "packed-refs": packed }
    expect(await one(files)).toMatchObject({ head: A, upstream: "differs", stash: true })
    expect(await one({ ...files, "refs/heads/main": `${B}\n` })).toMatchObject({ head: B, upstream: "same" })
    // Git leaves an empty folder where refs were.
    const dir = make(join(tempHome(), "app"), files)
    mkdirSync(join(dir, ".git/refs/heads/main"), { recursive: true })
    expect((await lookIn([dir])).found[0]).toMatchObject({ head: A })
  })
  it("stands to its remote as the last fetch left that", async () => {
    const at = async (files: object) => (await one({ ...PLAIN, ...files })).upstream
    expect(await at({ "refs/remotes/origin/main": `${B}\n` })).toBe("differs")
    expect(await at({ config: "[core]\n" })).toBe("none")
    expect(await at({ config: FOLLOWS.replace("remote = origin", "remote = .") })).toBe("none")
    expect((await one(without("refs/remotes/origin/main"))).upstream).toBe("none")
    expect((await one(without("config"))).upstream).toBe("none")
    // Another place for what is fetched, and only one branch of it.
    const other = FOLLOWS.replace("+refs/heads/*:refs/remotes/origin/*", "+refs/heads/main:refs/other/x")
    expect(await at({ config: other, "refs/other/x": `${A}\n` })).toBe("same")
    expect(await at({ config: other.replace("heads/main:", "heads/next:"), "refs/other/x": `${A}\n` })).toBe("none")
  })
  it("knows a branch with slashes, capitals and odd signs", async () => {
    const name = `Fix/a"b$&`
    const config = FOLLOWS.replace(`"main"`, () => `"Fix/a\\"b$&"`).replace("heads/main", () => `heads/Fix/a\\"b$&`)
    const files = { config, HEAD: `ref: refs/heads/${name}\n`, [`refs/heads/${name}`]: A }
    expect(await one({ ...files, [`refs/remotes/origin/${name}`]: A })).toMatchObject({
      branch: name,
      upstream: "same",
    })
    expect((await one({ ...files, config: config.replace("Fix/a", "fix/a") })).upstream).toBe("none")
  })
  it("has a stash when there is a ref for it", async () => {
    expect((await one({ ...PLAIN, "refs/stash": `${B}\n` })).stash).toBe(true)
  })
  it("takes the first remote when there is no origin, and none when there is none", async () => {
    const two = `[remote "up"]\n\turl = https://git.example/up.git\n[remote "me"]\n\turl = https://git.example/me.git\n`
    expect((await one({ ...PLAIN, config: two })).remote).toBe("https://git.example/up.git")
    expect((await one({ ...PLAIN, config: `${two}[remote "origin"]\n\turl = /srv/o.git\n` })).remote).toBe("/srv/o.git")
    expect((await one({ ...PLAIN, config: "[core]\n" })).remote).toBeNull()
  })
  it("reads only the end of the log, by its last line", async () => {
    const line = (s: number, words = "commit: x") => `${A} ${B} A Name <a@name.example> ${s} -0500\t${words}\n`
    expect((await one({ ...PLAIN, "logs/HEAD": `${line(5).repeat(20_000)}${line(9, "a> 7 +0000")}` })).movedAt).toBe(
      9000,
    )
    expect((await one({ ...PLAIN, "logs/HEAD": line(9, "x".repeat(20_000)) })).movedAt).toBeNull()
    expect((await one({ ...PLAIN, "logs/HEAD": "no log\n" })).movedAt).toBeNull()
  })
  it("is null for what can't be read, and the rest is still told", async () => {
    const all = { branch: "main", remote: "https://git.example/team/app.git", head: A, upstream: "same", stash: false }
    const over = async (name: string) => {
      const dir = make(join(tempHome(), "app"))
      write(join(dir, ".git", name), "")
      truncateSync(join(dir, ".git", name), 1024 * 1024 + 1)
      return (await lookIn([dir])).found[0]
    }
    expect(await over("config")).toMatchObject({ ...all, remote: null, upstream: null })
    expect(await over("packed-refs")).toMatchObject({ ...all, stash: null })
    expect(await over("HEAD")).toMatchObject({ ...all, branch: null, head: null, upstream: null, stash: null })
    expect(await over("refs/heads/main")).toMatchObject({ ...all, head: null, upstream: null })
    expect(await over("refs/remotes/origin/main")).toMatchObject({ ...all, upstream: null })
    // One of exactly 1 MB is read.
    const dir = make(join(tempHome(), "app"), { ...PLAIN, config: FOLLOWS.padEnd(1024 * 1024, "\n") })
    expect((await lookIn([dir])).found[0]).toMatchObject(all)
  })
  it("never follows a name or a link out of the clone", async () => {
    const at = tempHome()
    write(join(at, "secret"), A)
    const dir = make(join(at, "app"), { ...PLAIN, HEAD: "ref: refs/../../../secret\n" })
    expect((await lookIn([dir])).found[0]).toMatchObject({ branch: null, head: null, upstream: null })
    write(join(dir, ".git/HEAD"), PLAIN.HEAD)
    rmSync(join(dir, ".git/refs/heads/main"))
    symlinkSync(join(at, "secret"), join(dir, ".git/refs/heads/main"))
    expect((await lookIn([dir])).found[0]).toMatchObject({ branch: "main", head: null, upstream: null })
  })
  it("is all null when its `.git` has nothing in it, or is a link", async () => {
    const nothing = { branch: null, remote: null, head: null, upstream: null, movedAt: null }
    expect(await one({})).toMatchObject({ ...nothing, stash: null, worktree: false })
    // So is one that keeps its refs in another form, with these files for a git of before.
    const other = { HEAD: "ref: refs/heads/.invalid\n", "refs/heads": "this repository uses the reftable format\n" }
    expect(await one(other)).toMatchObject({ ...nothing, stash: null })
    const at = tempHome()
    make(join(at, "real"))
    mkdirSync(join(at, "linked"))
    symlinkSync(join(at, "real/.git"), join(at, "linked/.git"))
    const linked = (await lookIn([at])).found.find((c) => c.path === join(at, "linked"))
    expect(linked).toMatchObject({ ...nothing, stash: null, worktree: false })
  })
  it("reads what belongs to a worktree there, and the rest from its clone", async () => {
    const at = tempHome()
    const main = make(join(at, "app"), { ...PLAIN, "refs/heads/side": B, "refs/stash": B })
    const own = join(main, ".git/worktrees/side")
    write(join(own, "HEAD"), "ref: refs/heads/side\n")
    write(join(own, "logs/HEAD"), `${A} ${B} N <n@e.example> 12 +0000\n`)
    for (const [name, link] of [
      ["side", own],
      ["near", "../app/.git/worktrees/side"],
    ])
      write(join(at, name!, ".git"), `gitdir: ${link}\n`)
    const seen = (await lookIn([at])).found
    for (const name of ["side", "near"])
      expect(seen.find((c) => c.path === join(at, name))).toEqual({
        ...{ path: join(at, name), branch: "side", remote: "https://git.example/team/app.git", head: B },
        ...{ upstream: "none", movedAt: 12_000, stash: true, worktree: true },
      })
    rmSync(join(main, ".git/refs/heads/side"))
    write(join(main, ".git/packed-refs"), `${A} refs/heads/side\n`)
    expect((await lookIn([join(at, "side")])).found[0]).toMatchObject({ branch: "side", head: A })
    write(join(at, "lost/.git"), "gitdir: /made-up/none\n")
    const lost = (await lookIn([join(at, "lost")])).found[0]
    expect(lost).toMatchObject({ branch: null, remote: null, stash: null, worktree: true })
  })
  it("reads a config as git does", () => {
    const text = `; a word
[Remote "Ori\\"gin"] URL = "https://x.example/a;b" ; not this
	fetch = a\\
b # nor this
[branch.OLD]
  merge = one
  flag
[core]
	x = "a # b" c\\tq
`
    expect(settingsIn(text)).toEqual([
      { section: `remote.Ori"gin`, key: "url", value: "https://x.example/a;b" },
      { section: `remote.Ori"gin`, key: "fetch", value: "ab" },
      { section: "branch.old", key: "merge", value: "one" },
      { section: "core", key: "x", value: "a # b c\tq" },
    ])
  })
})

describe("the address of a remote", () => {
  it.each([
    ["https://git.example/a/b.git", "https://git.example/a/b.git"],
    ["https://me:hush@git.example/a/b.git", "https://git.example/a/b.git"],
    ["https://hush@git.example:8443/a", "https://git.example:8443/a"],
    ["https://me:hu@sh@git.example/a", "https://git.example/a"],
    ["https://me:hu%2Fsh@git.example/a", "https://git.example/a"],
    ["https://git.example/a?token=hush", "https://git.example/a"],
    ["https://git.example/a#hush", "https://git.example/a"],
    ["https://me:hu?sh@git.example/a", null],
    ["https://me:hu#sh@git.example/a", null],
    ["ssh://git@git.example:22/a", "ssh://git.example:22/a"],
    ["git@git.example:a/b.git", "git.example:a/b.git"],
    ["me:hush@git.example:a/b.git", "git.example:a/b.git"],
    ["/srv/git/a@b.git", "/srv/git/a@b.git"],
    ["../b.git", "../b.git"],
    ["file:///srv/b.git", "file:///srv/b.git"],
    // It can't be told what of it is a password.
    ["https://me:hu/sh@git.example/a", null],
    ["https://hu/sh@git.example/a", null],
    ["helper::https://me:hush@git.example/a", null],
    ["helper::hush/x", null],
    ["", null],
    [`https://git.example/${"a".repeat(2048)}`, null],
  ])("%s", (given, plain) => {
    expect(plainAddress(given).orNull()).toBe(plain)
  })
})

describe("the look for clones", () => {
  const tree = (...clones: ReadonlyArray<string>) => {
    const at = tempHome()
    for (const c of clones) make(join(at, c))
    return at
  }
  it("goes 4 folders down and no further", async () => {
    const at = tree("a", "b/c/d/e", "f/g/h/i/j")
    expect(await pathsIn([at])).toEqual([join(at, "a"), join(at, "b/c/d/e")])
    expect(await pathsIn([join(at, "f")])).toEqual([join(at, "f/g/h/i/j")])
  })
  it("doesn't look below a clone, also when it is the named folder", async () => {
    const at = tree("a", "a/in/b")
    expect(await pathsIn([at])).toEqual([join(at, "a")])
    expect(await pathsIn([join(at, "a")])).toEqual([join(at, "a")])
  })
  it("passes over links, dot folders, node_modules and a name that a terminal can't show", async () => {
    const at = tree("ok", ".dot/a", "x/node_modules/b", "bad\u001b[2J/c", "bad\u202e")
    const away = tree("d")
    symlinkSync(away, join(at, "link"))
    expect(await pathsIn([at])).toEqual([join(at, "ok")])
    // One that is named itself is looked in.
    expect(await pathsIn([join(at, ".dot")])).toEqual([join(at, ".dot/a")])
  })
  it("counts a clone in two named folders once", async () => {
    const at = tree("a/b")
    expect(await pathsIn([at, join(at, "a"), at])).toEqual([join(at, "a/b")])
  })
  it("passes over a clone of another user, and what is below it", async () => {
    const at = tree("theirs", "theirs/in", "half", "mine")
    const lookAt = async (path: string) => {
      const s = await lstat(path)
      // The folder of one, and only the `.git` of the other.
      if ([join(at, "theirs"), join(at, "half/.git")].includes(path)) s.uid = ME + 1
      return s
    }
    expect(await pathsIn([at], { lookAt })).toEqual([join(at, "mine")])
  })
  it("says nothing of a worktree whose folder another user owns", async () => {
    const at = tree("app")
    write(join(at, "app/.git/worktrees/w/HEAD"), PLAIN.HEAD)
    write(join(at, "w/.git"), `gitdir: ${at}/app/.git/worktrees/w\n`)
    for (const theirs of ["app/.git", "app/.git/worktrees/w"]) {
      const lookAt = async (path: string) =>
        Object.assign(await lstat(path), path === join(at, theirs) ? { uid: ME + 1 } : {})
      const w = (await lookIn([at], { lookAt })).found.find((c) => c.path === join(at, "w"))
      expect(w).toMatchObject({ branch: null, head: null, remote: null, worktree: true })
    }
  })
  it("can't finish when a named folder can't be read, and still looks in the others", async () => {
    const at = tree("a")
    write(join(at, "file"), "")
    symlinkSync(join(at, "a"), join(at, "link"))
    for (const [bad, why] of [
      ["gone", "it is not there"],
      ["file", "it is not a folder"],
      ["link", "it is a link, so name the real folder"],
    ]) {
      const { found, why: said } = await lookIn([join(at, bad!), at])
      expect([found.map((c) => c.path), said.orNull()]).toEqual([[join(at, "a")], `${join(at, bad!)}: ${why}`])
      expect(repoDirFault(join(at, bad!)).orNull()).toBe(why)
    }
    expect(repoDirFault(at).isNone()).toBe(true)
    const lookAt = async (path: string) => Object.assign(await lstat(path), path === at ? { uid: ME + 1 } : {})
    expect((await lookIn([at], { lookAt })).why.orNull()).toBe(`${at}: another user owns it`)
  })
  it.runIf(ME !== 0)("tells which folder further down it could not read", async () => {
    const at = tree("a", "shut/b")
    chmodSync(join(at, "shut"), 0)
    const { found, why, unread } = await lookIn([at])
    const shut = await lookIn([join(at, "shut")])
    chmodSync(join(at, "shut"), 0o700)
    expect([found.length, why.isNone(), unread]).toEqual([1, true, [join(at, "shut")]])
    expect(shut.why.orNull()).toBe(`${join(at, "shut")}: EACCES`)
  })
  it("stops at its number of folders and of clones, and not before", async () => {
    // Five folders with the named one.
    const at = tree("a", "b", "c/d")
    const said = async (limits: Partial<typeof CLONE_LIMITS>) => {
      const { found, why } = await lookIn([at], { limits: { ...CLONE_LIMITS, ...limits } })
      return [found.length, why.orNull()]
    }
    expect(await said({ folders: 5, clones: 3 })).toEqual([3, null])
    expect((await said({ folders: 4 }))[1]).toBe("there are over 4 folders")
    expect(await said({ clones: 2 })).toEqual([2, "there are over 2 clones"])
    expect(CLONE_LIMITS).toEqual({ folders: 20_000, clones: 1000, ms: 20_000 })
  })
  it("ends in time also when the disk never answers, and gives what it found until then", async () => {
    const at = tree("a")
    const lookAt = (path: string) => (path === "/slow" ? new Promise<never>(() => undefined) : lstat(path))
    const { look, over } = lookForClones(1, [at, "/slow"], () => true, never, {
      ...{ lookAt, limits: { ...CLONE_LIMITS, ms: 3000 } },
    })
    const { found, why } = (await look).orThrow()
    expect([found.length, why.orNull()]).toEqual([1, "it took over 3 seconds"])
    const isOver = await Promise.race([over.then(() => true), new Promise((r) => setTimeout(() => r(false), 50))])
    expect(isOver).toBe(false)
  })
  it("gives nothing when something else begins, or the node stops", async () => {
    const at = tree("a", "b")
    let asked = 0
    const begun = lookForClones(1, [at], () => (asked += 1) < 3, never)
    expect((await begun.look).isNone()).toBe(true)
    await begun.over
    const stop = new AbortController()
    const slow = () => new Promise<never>(() => undefined)
    // Or its own time would end it, and not the stop.
    const limits = { ...CLONE_LIMITS, ms: 180_000 }
    const stopped = lookForClones(1, [at], () => true, stop.signal, { lookAt: slow, limits })
    // It waits for the disk by then.
    await wait(20)
    stop.abort()
    expect((await stopped.look).isNone()).toBe(true)
  })
  it("tells what is in a folder by its path", () => {
    expect([isIn("/a", "/a"), isIn("/a", "/a/b"), isIn("/", "/a"), isIn("/a", "/ab")]).toEqual([
      true,
      true,
      true,
      false,
    ])
  })
})

const HUSH = "hush-hush"
const clone = (path: string, more: Partial<Clone> = {}): Clone => ({
  ...{ path, branch: "main", remote: "https://git.example/a.git", head: A, upstream: "same" },
  ...{ movedAt: 5, stash: false, worktree: false, ...more },
})
const seen = (at: number, paths: ReadonlyArray<string | Clone>, more: Partial<CloneLook> = {}): CloneLook => ({
  ...{ at, why: None(), unread: [] },
  found: paths.map((p) => (typeof p === "string" ? clone(p) : p)),
  ...more,
})
const world = () => {
  const p = places()
  const warn = vi.fn<(text: string) => void>()
  const open = () => openFacts(p, warn).orThrow()
  const store = open()
  return { p, warn, open, store, keeper: keeperIn(store, warn) }
}
const facts = (p: Places) =>
  readFacts(p)
    .orThrow()
    .toReversed()
    .map((f) => [f.at, f.kind, f.name, f.value, f.there])
const items = (p: Places) =>
  readItems(p)
    .orThrow()
    .map((i) => [i.name, i.value, i.since, i.seenAt])

describe("the clones that are kept", () => {
  it("have an item with all that is known, and one fact with no value when they come", () => {
    const { p, keeper, store } = world()
    keeper.sawClones(seen(1, ["/r/a"]), ["/r"], true)
    keeper.sawClones(seen(2, [clone("/r/a", { branch: "side", head: B, upstream: "differs" })]), ["/r"], true)
    keeper.sawClones(seen(3, [clone("/r/a", { branch: null })]), ["/r"], true)
    expect(facts(p)).toEqual([[1, "repo", "/r/a", null, true]])
    expect(items(p)).toEqual([["/r/a", null, 1, 3]])
    const { path: _, branch: __, ...detail } = clone("/r/a")
    expect(readItems(p).orThrow()[0]?.detail).toEqual(detail)
    expect(keeper.state()).toMatchObject({ kept: 1, here: 1, clones: 1 })
    store.close()
  })
  it("are gone after two looks in a row without them, and come again", () => {
    const { p, keeper, store } = world()
    keeper.sawClones(seen(1, ["/r/a", "/r/b"]), ["/r"], true)
    for (const [at, paths] of [
      [2, ["/r/b"]],
      [3, ["/r/a", "/r/b"]],
      [4, ["/r/b"]],
    ] as const)
      keeper.sawClones(seen(at, paths), ["/r"], true)
    expect(items(p).map(([name]) => name)).toEqual(["/r/a", "/r/b"])
    keeper.sawClones(seen(5, ["/r/b"]), ["/r"], true)
    expect(items(p).map(([name]) => name)).toEqual(["/r/b"])
    keeper.sawClones(seen(6, ["/r/a", "/r/b"]), ["/r"], true)
    expect(facts(p).slice(2)).toEqual([
      [5, "repo", "/r/a", null, false],
      [6, "repo", "/r/a", null, true],
    ])
    store.close()
  })
  it("are not missed in a look that could not finish, or in a folder that could not be read", () => {
    const { p, keeper, store } = world()
    keeper.sawClones(seen(1, ["/r/a", "/r/s/b"]), ["/r"], true)
    for (const at of [2, 3, 4]) keeper.sawClones(seen(at, [], { why: Option("/r: it is not there") }), ["/r"], true)
    expect(items(p)).toHaveLength(2)
    expect(keeper.state().clonesFault.orNull()).toBe("/r: it is not there")
    for (const at of [5, 6]) keeper.sawClones(seen(at, [], { unread: ["/r/s"] }), ["/r"], true)
    expect(items(p).map(([name]) => name)).toEqual(["/r/s/b"])
    expect(keeper.state().clonesFault.isNone()).toBe(true)
    store.close()
  })
  it("go at once, with a fact, when their folder is named no more, but not while an entry is bad", () => {
    const { p, keeper, store } = world()
    keeper.sawClones(seen(1, ["/r/a", "/s/b"]), ["/r", "/s"], true)
    keeper.sawClones(seen(2, ["/r/a"]), ["/r"], false)
    keeper.sawClones(seen(3, ["/r/a"]), ["/r"], false)
    expect(items(p)).toHaveLength(2)
    keeper.sawClones(seen(4, ["/r/a"], { why: Option("no") }), ["/r"], true)
    expect(items(p).map(([name]) => name)).toEqual(["/r/a"])
    keeper.sawClones(seen(5, []), [], true)
    expect(items(p)).toEqual([])
    expect(facts(p).slice(2)).toEqual([
      [4, "repo", "/s/b", null, false],
      [5, "repo", "/r/a", null, false],
    ])
    store.close()
  })
  it("stay over a start, and leave the tools alone", () => {
    const { p, keeper, store, open, warn } = world()
    keeper.runs("1.0.0", 1)
    keeper.sawClones(seen(2, [clone("/r/a", { branch: "side" })]), ["/r"], true)
    const before = JSON.stringify(readItems(p).orThrow())
    store.close()
    const again = open()
    expect(JSON.stringify(readItems(p).orThrow())).toBe(before)
    keeperIn(again, warn).sawClones(seen(3, []), [], true)
    expect(items(p)).toEqual([["fleet-node", "1.0.0", 1, 1]])
    again.close()
  })
  it("that went away are dropped with the oldest, so that ever new names don't fill the file", () => {
    const { p, keeper, store } = world()
    keeper.runs("1.0.0", 1)
    const names = Array.from({ length: MOST_FACTS / 2 + 50 }, (_, i) => `/r/${i}`)
    store.add(names.map((name) => ({ at: 2, kind: "repo", name, value: null, there: true }))).orThrow()
    store.add(names.map((name) => ({ at: 3, kind: "repo", name, value: null, there: false }))).orThrow()
    store.add(names.map((name) => ({ at: 4, kind: "repo", name: `${name}x`, value: null, there: false }))).orThrow()
    expect(keeper.state().kept).toBe(1)
    const kept = facts(p)
    expect([kept.length, kept[0]?.[2], kept.at(-1)?.[2]]).toEqual([MOST_FACTS, "fleet-node", `${names.at(-1)}x`])
    store.close()
  })
  it("are never among what the hub is told, however many there are", () => {
    const { keeper, store } = world()
    keeper.runs("1.0.0", 1)
    const paths = Array.from({ length: 300 }, (_, i) => `/r/${i}`)
    // Names that the contract would take.
    keeper.sawClones(seen(2, [...paths, ...paths.map((_, i) => `clone-${i}`)]), ["/r"], false)
    for (const hasTools of [true, false])
      expect(keeper.toTell(hasTools).orThrow()).toEqual([
        { at: 1, kind: "program", name: "fleet-node", value: "1.0.0", there: true },
      ])
    store.close()
  })
})

const dbText = (p: Places): string =>
  ["inventory.db", "inventory.db-wal"]
    .map((f) => join(p.data, f))
    .filter((f) => existsSync(f))
    .map((f) => readFileSync(f, "latin1"))
    .join("")
const statusIn = (p: Places) => JSON.parse(readFileSync(statusPath(p), "utf8")) as NodeStatus
const node = async (dirs: ReadonlyArray<unknown> | undefined, more: object = {}, launcher = None<number>()) => {
  const hub = await fakeHub()
  const p = joined(places(), hub.url)
  writePolicy(p, { long: HOLDS })
  const settings = (repoDirs: unknown) =>
    put(
      localPath(p),
      JSON.stringify({ localVersion: 1, tools: false, ...(repoDirs === undefined ? {} : { repoDirs }), ...more }),
    )
  settings(dirs)
  const read = (host: string) => Promise.resolve(reading(host))
  const open = (limits: Partial<Limits> = {}) =>
    openNode({
      places: p,
      read,
      launcher,
      systemDirs: [],
      processes: noProcesses(),
      limits: { tellMs: 0, firstLookMs: 0, clonesMs: 0, ...limits },
    })
  return { hub, p, open, settings }
}
/** Long enough for a look that should not be there. */
const someSyncs = async (n: { readonly sync: () => Promise<void> }) => {
  for (const _ of [1, 2, 3, 4]) {
    await n.sync()
    await wait(40)
  }
}
const clonesOf = (p: Places): ReadonlyArray<string> =>
  readItems(p)
    .map((all) => all.filter((i) => i.kind === "repo").map((i) => i.name))
    .getOrElse(() => [])

describe("a node that looks for clones", () => {
  it("looks for none until its owner names folders", async () => {
    const w = await node(undefined)
    vi.stubEnv("HOME", make(join(tempHome(), "home")))
    const n = w.open()
    await someSyncs(n)
    await n.close()
    expect(facts(w.p).map(([, kind]) => kind)).not.toContain("repo")
    expect(statusIn(w.p).inventory?.clones).toEqual({ here: 0, why: null })
    expect((await call(w.p, "status")).out).not.toContain("git clones")
  })
  it("keeps them here, and tells the hub no more of them than how many", async () => {
    const at = tempHome()
    const config = FOLLOWS.replace("https://", `https://someone:${HUSH}@`)
    for (let i = 0; i < 120; i++) make(join(at, `clone-${i}`), { ...PLAIN, config })
    const w = await node([at, "no/path"])
    const n = w.open()
    await vi.waitFor(async () => {
      await n.sync()
      expect(clonesOf(w.p)).toHaveLength(120)
    }, PATIENT)
    await n.close()
    // A node tells all of it once after each start, and now they are in the file.
    const before = w.hub.histories.length
    const again = w.open()
    await vi.waitFor(async () => {
      await again.sync()
      expect(w.hub.histories.slice(before).some((r) => r.changes !== null)).toBe(true)
    }, PATIENT)
    await again.close()
    const told = w.hub.histories.flatMap((r: HistoryRequest) => (r.changes ?? []) as ReadonlyArray<Change>)
    expect(new Set(told.map((c) => c.kind))).toEqual(new Set(["os", "program"]))
    const said = JSON.stringify([w.hub.histories, w.hub.seen])
    for (const no of [at, "clone-", "git.example", A, HUSH]) expect(said).not.toContain(no)
    expect(besidesCounts(w.hub)).not.toContain("repo")
    // Nor is a password anywhere on this machine.
    expect(dbText(w.p)).toContain("git.example/team/app.git")
    for (const no of [HUSH, "someone"]) expect(dbText(w.p)).not.toContain(no)
    const { out } = await call(w.p, "status")
    expect(out).toMatch(/^clones {4}git clones here now: 120$/m)
    expect(out).toContain("ignored   in repoDirs of local.json: repoDirs[1]: it is not a full path")
  })
  it("needs no hub, waits a minute after its start, and then an hour", async () => {
    const at = tempHome()
    make(join(at, "a"))
    const w = await node([at])
    await w.hub.close()
    const early = w.open({ firstLookMs: 60_000 })
    await someSyncs(early)
    await early.close()
    expect(clonesOf(w.p)).toEqual([])
    const n = w.open({ clonesMs: 60 * 60_000 })
    await vi.waitFor(async () => {
      await n.sync()
      expect(clonesOf(w.p)).toEqual([join(at, "a")])
    }, PATIENT)
    make(join(at, "b"))
    await someSyncs(n)
    await n.close()
    expect(clonesOf(w.p)).toEqual([join(at, "a")])
  })
  it("says in `status` why the last look could not finish, and names a folder that is no good", async () => {
    const at = tempHome()
    make(join(at, "a"))
    const w = await node([at, join(at, "gone")])
    const n = w.open()
    await vi.waitFor(async () => {
      await n.sync()
      expect(statusIn(w.p).inventory?.clones).toEqual({ here: 1, why: `${at}/gone: it is not there` })
    }, PATIENT)
    await n.close()
    const { out } = await call(w.p, "status")
    expect(out).toContain(`git clones here now: 1. The last look could not finish: ${at}/gone: it is not there`)
    expect(out).toContain(`ignored   in repoDirs of local.json: ${at}/gone: it is not there`)
  })
  it("takes them out when the owner names no folder any more", async () => {
    const at = tempHome()
    make(join(at, "a"))
    const w = await node([at])
    const first = w.open()
    await vi.waitFor(async () => {
      await first.sync()
      expect(clonesOf(w.p)).toHaveLength(1)
    }, PATIENT)
    await first.close()
    w.settings(undefined)
    const n = w.open()
    await vi.waitFor(async () => {
      await n.sync()
      expect(clonesOf(w.p)).toEqual([])
    }, PATIENT)
    await n.close()
    expect(facts(w.p).at(-1)?.slice(1)).toEqual(["repo", join(at, "a"), null, false])
  })
  it("doesn't look while its version is on trial, or with the inventory turned off", async () => {
    const at = tempHome()
    make(join(at, "a"))
    const w = await node([at], {}, Option(1))
    mkdirSync(w.p.state, { recursive: true, mode: 0o700 })
    const trial = { version: PROGRAM_VERSION, id: "0b8f5a52-6c1e-4d3a-9f27-000000000001", startedAt: 1, crashes: 0 }
    const plain = { updateVersion: 1, current: PROGRAM_VERSION, previous: null, pending: null, last: null }
    put(pointerPath(w.p), JSON.stringify({ ...plain, trial }))
    const n = w.open()
    await someSyncs(n)
    await n.close()
    expect(statusIn(w.p).inventory).toBeUndefined()
    expect(existsSync(w.p.data)).toBe(false)
    const off = await node([at], { inventory: false })
    const m = off.open()
    await someSyncs(m)
    await m.close()
    expect(existsSync(dbPath(off.p, "inventory.db"))).toBe(false)
  })
  it("doesn't look while a job runs, and does once that is over", async () => {
    const at = tempHome()
    make(join(at, "a"))
    const w = await node([at])
    const n = w.open()
    w.hub.orders.push(jobOrder("long"))
    // The order comes with the first sync, so the job runs before the first look.
    await someSyncs(n)
    expect(clonesOf(w.p)).toEqual([])
    await n.close()
    w.hub.orders.length = 0
    const next = w.open()
    await vi.waitFor(async () => {
      await next.sync()
      expect(clonesOf(w.p)).toEqual([join(at, "a")])
    }, PATIENT)
    await next.close()
  })
  it("keeps those of a folder that was named before while another entry is bad", async () => {
    const at = tempHome()
    make(join(at, "a"))
    const w = await node([at])
    const first = w.open()
    await vi.waitFor(async () => {
      await first.sync()
      expect(clonesOf(w.p)).toHaveLength(1)
    }, PATIENT)
    await first.close()
    w.settings(["no/path"])
    const n = w.open()
    await someSyncs(n)
    await n.close()
    expect(clonesOf(w.p)).toEqual([join(at, "a")])
  })
  it("syncs and tells the rest when the clones can't be written", async () => {
    const at = tempHome()
    make(join(at, "a"))
    const w = await node([at])
    openFacts(w.p, () => undefined)
      .orThrow()
      .close()
    const db = new DatabaseSync(dbPath(w.p, "inventory.db"))
    db.exec("CREATE TRIGGER no BEFORE INSERT ON item WHEN new.kind = 'repo' BEGIN SELECT raise(ABORT, 'x'); END")
    db.close()
    const n = w.open()
    await vi.waitFor(async () => {
      await n.sync()
      expect(statusIn(w.p).inventory?.off).toBe("inventory.db: SQLite error 19")
    }, PATIENT)
    await n.close()
    expect(statusIn(w.p)).toMatchObject({ why: null, history: { off: null } })
    expect(facts(w.p).map(([, kind]) => kind)).not.toContain("repo")
  })
})

describe("`repoDirs` in local.json", () => {
  it("is a list of at most 8 full paths, and a bad one turns nothing else off", () => {
    const dirs = (repoDirs: unknown) => {
      const l = localIn({ localVersion: 1, toolDirs: ["/t"], repoDirs }).orThrow()
      expect(l).toMatchObject({ tools: true, toolDirs: ["/t"], toolDirFaults: [], unknown: [] })
      return [l.repoDirs, l.repoDirFaults]
    }
    expect(dirs(["/a/", "/b//c/../d", "/e:f"])).toEqual([["/a", "/b/d", "/e:f"], []])
    expect(dirs(["~/a", 1, "/b"])).toEqual([["/b"], [0, 1].map((i) => `repoDirs[${i}]: it is not a full path`)])
    for (const bad of ["/a", null, Array.from({ length: 9 }, () => "/a")])
      expect(dirs(bad)).toEqual([[], ["repoDirs: it is not a list of at most 8 folders"]])
  })
})

describe("fleet-node inventory --kind", () => {
  const filled = () => {
    const w = world()
    const now = Date.UTC(2026, 0, 2)
    w.keeper.runs("1.0.0", now)
    const some = [
      clone("/r/a-long-name"),
      clone("/r/b", { branch: "x\u202ey", upstream: "differs" }),
      clone("/r/c", { branch: null, upstream: "none" }),
      clone("/r/d", { upstream: null }),
    ]
    w.keeper.sawClones(seen(now, some), ["/r"], true)
    w.store.close()
    return w.p
  }
  const AT = "seen 2026-01-02T00:00:00Z"
  const CLONES = [
    `repo  /r/a-long-name  main       same as its remote       ${AT}`,
    `repo  /r/b            x?y        differs from its remote  ${AT}`,
    `repo  /r/c            no branch  no remote branch         ${AT}`,
    `repo  /r/d            main       its remote is not known  ${AT}`,
  ]
  const PROGRAM = `program  fleet-node  1.0.0  since 2026-01-02T00:00:00Z  ${AT}`
  it("gives only that kind, and without it the clones come in a table of their own", async () => {
    const p = filled()
    expect((await call(p, "inventory", "--kind", "repo")).out.split("\n")).toEqual(CLONES)
    expect((await call(p, "inventory", "--kind", "program")).out).toBe(PROGRAM)
    expect((await call(p, "inventory")).out.split("\n")).toEqual([PROGRAM, ...CLONES])
    const { here } = JSON.parse((await call(p, "inventory", "--kind", "repo", "--json")).out) as { here: Array<object> }
    expect(here).toHaveLength(4)
    expect(here[0]).toMatchObject({ kind: "repo", name: "/r/a-long-name", value: "main", detail: { head: A } })
  })
  it("gives an empty list and 0 for a kind that it doesn't know", async () => {
    const p = filled()
    expect(await call(p, "inventory", "--kind", "none")).toMatchObject({ code: 0, out: "nothing is known yet" })
    const { code, out } = await call(p, "inventory", "--kind", "none", "--json")
    expect([code, JSON.parse(out)]).toEqual([0, { inventoryVersion: 1, here: [] }])
  })
  it("goes with --changes too, and with no other command", async () => {
    const p = filled()
    const { out } = await call(p, "inventory", "--changes", "--since", "99999", "--kind", "repo")
    expect(out).toMatch(/^(?:\S+ {2}repo {2}\/r\/\S+ +came\n?){4}$/)
    expect((await call(p, "status", "--kind", "repo")).code).toBe(2)
  })
})
