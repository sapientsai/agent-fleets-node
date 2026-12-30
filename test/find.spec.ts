/** Where a tool is looked for, and which folders and files are passed over. Everything here is in folders of the test. */
import { chmodSync, chownSync, mkdirSync, statSync, symlinkSync } from "node:fs"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { type Asker, findTool, rightsFault, SYSTEM_DIRS, toolDirFault, toolDirs } from "../src/find"
import { runJob } from "../src/job"
import { takeInventory } from "../src/tools"
import { program, put, tempHome } from "./fixture"

afterEach(() => void vi.unstubAllEnvs())
const never = new AbortController().signal
const ME = process.getuid!()
/** A home with these folders in it, and nothing on the PATH. */
const home = (...dirs: ReadonlyArray<string>) => {
  const at = tempHome()
  for (const d of dirs) mkdirSync(join(at, d), { recursive: true, mode: 0o755 })
  vi.stubEnv("PATH", "/made-up/none")
  vi.stubEnv("HOME", at)
  return at
}
const look = async (more: ReadonlyArray<string> = []) => {
  const { inventory, paths } = (await takeInventory(1, true, () => true, never, { more, system: [] })).orThrow()
  return inventory.tools?.map(({ name, version }) => [name, version, paths.get(name).orNull()])
}

describe("the rights of a folder of tools", () => {
  const me: Asker = { uid: 1234, platform: "linux" }
  const mac: Asker = { uid: 501, platform: "darwin" }
  const at = (mode: number, uid: number, gid: number) => ({ mode: 0o40000 | mode, uid, gid })
  it.each([
    ["this user's, for nobody else", at(0o755, 1234, 1234), me, null],
    ["this user's, and their private group's", at(0o775, 1234, 1234), me, null],
    ["root's", at(0o755, 0, 0), me, null],
    ["root's, and its group's", at(0o775, 0, 0), me, null],
    ["this user's, and the administrators' of macOS", at(0o775, 501, 80), mac, null],
    ["this user's, in a shared group that can't write", at(0o755, 1234, 100), me, null],
    ["another user's", at(0o755, 1235, 1235), me, "another user owns it"],
    ["this user's, and a shared group's", at(0o775, 1234, 100), me, "a group of others can write to it"],
    ["root's, and a shared group's", at(0o2775, 0, 50), me, "a group of others can write to it"],
    ["this user's, and the group 80 of another system", at(0o775, 1234, 80), me, "a group of others can write to it"],
    [
      "this user's, and the group that all users of macOS have",
      at(0o775, 501, 20),
      mac,
      "a group of others can write to it",
    ],
    ["everybody's", at(0o777, 1234, 1234), me, "everybody can write to it"],
    ["root's, and everybody's as /tmp", at(0o1777, 0, 0), me, "everybody can write to it"],
  ])("%s", (_, stat, who, why) => {
    expect(rightsFault(stat, who).orNull()).toBe(why)
  })
  it.runIf(process.getgid!() === ME)("count as they are on the disk, with a private group", () => {
    const dir = join(home("bin"), "bin")
    chmodSync(dir, 0o775)
    expect(toolDirFault(dir).isNone()).toBe(true)
  })
  it("are those of the real folder, and not of a link to it", () => {
    const at = home("open", "own")
    chmodSync(join(at, "open"), 0o777)
    symlinkSync(join(at, "open"), join(at, "to-open"))
    symlinkSync(join(at, "own"), join(at, "to-own"))
    expect(toolDirFault(join(at, "to-open")).orNull()).toBe("everybody can write to it")
    expect(toolDirFault(join(at, "to-own")).isNone()).toBe(true)
  })
  it("don't matter for what is no folder", () => {
    const at = home()
    put(join(at, "file"), "")
    expect(toolDirFault(join(at, "file")).orNull()).toBe("it is not a folder")
    expect(toolDirFault(join(at, "none")).orNull()).toBe("it is not there")
  })
  it("let the system's own folders in", () => {
    expect([statSync("/usr/bin").uid, toolDirFault("/usr/bin").isNone()]).toEqual([0, true])
  })
})

describe("finding a tool", () => {
  it("looks in the folders of a user when it isn't on the PATH, and gives the full path", async () => {
    const at = home(".local/bin", ".cargo/bin")
    program(join(at, ".local/bin/claude"), "echo '2.1.0 (made up)'")
    program(join(at, ".cargo/bin/rustc"), "echo rustc 1.80.0")
    expect(await look()).toEqual([
      ["claude", "2.1.0", join(at, ".local/bin/claude")],
      ["rustc", "1.80.0", join(at, ".cargo/bin/rustc")],
    ])
  })
  it("goes by the PATH first, then the user's folders, the system's, and the owner's", () => {
    const at = home("path", "system", "more", ".local/bin", ".local/share/mise/shims", ".local/share/pnpm/bin")
    vi.stubEnv("PATH", `${at}/path:relative:${at}/gone:${at}/path/`)
    const dirs = toolDirs(at, [`${at}/more`, `${at}/path`], [`${at}/system`])
    expect(dirs.filter((d) => d.isOfPath).map((d) => d.dir)).toEqual([`${at}/path`, "/relative", `${at}/gone`])
    expect(dirs.filter((d) => !d.isOfPath).map((d) => d.dir)).toEqual(
      [".local/bin", ".local/share/pnpm/bin", ".local/share/pnpm", ".local/share/mise/shims", "system", "more"].map(
        (d) => join(at, d),
      ),
    )
    expect(SYSTEM_DIRS).toEqual(["/opt/homebrew/bin", "/snap/bin"])
  })
  it("takes the first of two with the same name", async () => {
    const at = home("path", ".local/bin")
    vi.stubEnv("PATH", join(at, "path"))
    program(join(at, "path/git"), "echo 1.1.1")
    program(join(at, ".local/bin/git"), "echo 2.2.2")
    expect(await look()).toEqual([["git", "1.1.1", join(at, "path/git")]])
  })
  it("passes over a folder of the list that everybody can write to, and goes on to the next", async () => {
    const at = home("mine", ".local/bin", "bin")
    for (const [dir, version] of [
      ["mine", "1.1.1"],
      [".local/bin", "2.2.2"],
      ["bin", "3.3.3"],
    ])
      program(join(at, dir!, "git"), `echo ${version}`)
    chmodSync(join(at, "mine"), 0o777)
    chmodSync(join(at, ".local/bin"), 0o757)
    expect(await look([join(at, "mine")])).toEqual([["git", "3.3.3", join(at, "bin/git")]])
    chmodSync(join(at, "bin"), 0o777)
    expect(await look([join(at, "mine")])).toEqual([])
  })
  it("takes a folder of the PATH and what is in it as they are, also when it is in the list too", async () => {
    const at = home(".local/bin")
    const dir = join(at, ".local/bin")
    program(join(dir, "git"), "echo 1.1.1")
    chmodSync(join(dir, "git"), 0o777)
    chmodSync(dir, 0o777)
    expect(await look([dir])).toEqual([])
    vi.stubEnv("PATH", dir)
    expect(await look([dir])).toEqual([["git", "1.1.1", join(dir, "git")]])
    // By another name for it.
    symlinkSync(dir, join(at, "link"))
    vi.stubEnv("PATH", join(at, "link"))
    expect(await look()).toEqual([["git", "1.1.1", join(at, "link/git")]])
    // Now it is also good enough for the list, and is still there only once.
    chmodSync(dir, 0o755)
    expect(toolDirs(at, [dir], [])).toEqual([{ dir: join(at, "link"), isOfPath: true }])
  })
  // A folder can only be given to a group that whoever runs the tests is in.
  const shared = process.getgroups!().find((g) => ![0, 80, ME].includes(g))
  it.runIf(shared !== undefined)(
    "looks in a folder that a shared group can write to only when it is on the PATH",
    async () => {
      const at = home(".local/bin")
      const dir = join(at, ".local/bin")
      program(join(dir, "git"), "echo 1.1.1")
      chownSync(dir, ME, shared!)
      chmodSync(dir, 0o775)
      expect(await look()).toEqual([])
      vi.stubEnv("PATH", dir)
      expect(await look()).toEqual([["git", "1.1.1", join(dir, "git")]])
    },
  )
  it("passes over a file that everybody can write to, a folder, and one that can't be run", () => {
    const at = home("a", "b", "c", "d", "e")
    const dirs = ["a", "b", "c", "d", "e"].map((d) => ({ dir: join(at, d), isOfPath: false }))
    program(join(at, "a/git"), "echo 1.1.1")
    chmodSync(join(at, "a/git"), 0o777)
    mkdirSync(join(at, "b/git"))
    put(join(at, "c/git"), "", 0o644)
    // What it links to counts.
    symlinkSync(join(at, "a/git"), join(at, "d/git"))
    expect(findTool("git", dirs).isNone()).toBe(true)
    program(join(at, "e/real"), "echo 5.5.5")
    symlinkSync(join(at, "e/real"), join(at, "e/git"))
    expect(findTool("git", dirs).orNull()).toBe(join(at, "e/git"))
  })
  it("looks in the folders of `toolDirs` too", async () => {
    const at = home("mine")
    program(join(at, "mine/aider"), "echo aider 0.86.2")
    expect(await look()).toEqual([])
    expect(await look([join(at, "gone"), join(at, "mine")])).toEqual([["aider", "0.86.2", join(at, "mine/aider")]])
  })
  it("lets a script find what runs it in any of these folders", async () => {
    const at = home(".local/bin", "bin")
    put(join(at, ".local/bin/codex"), "#!/usr/bin/env made-up-runner\n", 0o755)
    program(join(at, "bin/made-up-runner"), "echo codex 0.9.1")
    expect(await look()).toEqual([["codex", "0.9.1", join(at, ".local/bin/codex")]])
  })
  it("changes nothing of the PATH that a job gets", async () => {
    const at = home(".local/bin")
    program(join(at, ".local/bin/claude"), "echo 2.1.0")
    expect(await look()).toHaveLength(1)
    const job = { program: "/usr/bin/env", args: [], cwd: "/", timeoutSec: 10 }
    const { tail } = await runJob(job).ended
    expect(tail?.split("\n").filter((l) => l.startsWith("PATH="))).toEqual(["PATH=/made-up/none"])
    expect(process.env.PATH).toBe("/made-up/none")
  })
})
