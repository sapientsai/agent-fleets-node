/**
 * The helper that would run as root, run here as this user. It finds only what is in a folder of ours, where `apt-get`, `shutdown`
 * and `systemd-run` are made up. No test ever calls the real ones, nor the real `sudo`.
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, symlinkSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { HELPER, helperText, sudoersText } from "../src/helper"
import { call, places, program, put, tempHome, textOf } from "./fixture"

const has = (name: string): boolean => spawnSync("which", [name]).status === 0
/** The helper with our own folder for a PATH, and with only the tools that it is said to have. */
const box = (extra: ReadonlyArray<string> = ["timeout", "setsid"].filter(has), limitSec = 5) => {
  const dir = tempHome()
  const at = (name: string): string => join(dir, name)
  mkdirSync(at("bin"))
  for (const name of ["head", "wc", "tail", "sleep", "cat", "env", ...extra])
    symlinkSync(spawnSync("which", [name], { encoding: "utf8" }).stdout.trim(), at(`bin/${name}`))
  const fake = (name: string, text: string): void => program(at(`bin/${name}`), text)
  put(at("helper"), `${helperText({ path: at("bin"), log: at("log"), systemd: at("systemd"), limitSec })}\n`)
  const run = (args: ReadonlyArray<string>, input = "", shell = "/bin/sh") =>
    spawnSync(shell, [at("helper"), ...args], { encoding: "utf8", input, timeout: 20_000 })
  return { at, fake, run }
}
const APT = (at: (name: string) => string, more = ""): string =>
  `echo "$DEBIAN_FRONTEND $*" >>'${at("apt")}'; echo "said $1"; ${more}`
const UPGRADE = "noninteractive --yes -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade\n"

describe("the helper", () => {
  it("is a good script that names its own places", () => {
    const text = helperText()
    expect(spawnSync("/bin/sh", ["-n"], { input: text })).toMatchObject({ status: 0 })
    expect(text).toContain("\nPATH=/usr/sbin:/usr/bin:/sbin:/bin\n")
    expect(text).toContain("exec >/var/log/fleet-node-os-update.log 2>&1 </dev/null")
    expect(text).toContain("exec timeout -k 5 600 ")
  })
  it.each([[[]], [["other"]], [["reboot", "now"]], [["run-root", "id"]]])("does nothing for the words %j", (args) => {
    const b = box()
    b.fake("shutdown", `echo ran >'${b.at("ran")}'`)
    expect(b.run(args)).toMatchObject({ status: 64, stdout: "" })
    expect(existsSync(b.at("ran"))).toBe(false)
  })
  it("restarts in a minute, and never at once", () => {
    const b = box()
    b.fake("shutdown", `echo "$*" >'${b.at("ran")}'`)
    expect(b.run(["reboot"])).toMatchObject({ status: 0 })
    expect(textOf(b.at("ran"))).toBe("-r +1\n")
    b.fake("shutdown", "exit 3")
    expect(b.run(["reboot"])).toMatchObject({ status: 3 })
  })
})

describe("a system update", () => {
  it("is not tried where there is no apt-get", () => {
    expect(box().run(["os-update"])).toMatchObject({ status: 69 })
  })
  it.runIf(has("setsid"))("asks no questions, keeps changed files, and writes its log anew (needs setsid)", () => {
    const b = box()
    b.fake("apt-get", APT(b.at))
    put(b.at("log"), "old\n")
    expect(b.run(["os-update"])).toMatchObject({ status: 0, stdout: "said update\nsaid --yes\n" })
    expect(textOf(b.at("apt"))).toBe(`noninteractive update\n${UPGRADE}`)
    expect(textOf(b.at("log"))).toBe("said update\nsaid --yes\n")
  })
  it.runIf(has("setsid"))("upgrades nothing when the lists can't be had, and says so (needs setsid)", () => {
    const b = box()
    b.fake("apt-get", APT(b.at, "exit 100"))
    expect(b.run(["os-update"])).toMatchObject({ status: 100, stdout: "said update\n" })
    expect(textOf(b.at("apt"))).toBe("noninteractive update\n")
  })
  it("is a unit of its own where systemd runs the machine", () => {
    const b = box()
    mkdirSync(b.at("systemd"))
    b.fake("apt-get", APT(b.at))
    // It says what it was called with, and then does what the real one would.
    b.fake("systemd-run", `echo "$1 $2 $3 $4 $5 $6" >'${b.at("unit")}'; shift 4; "$@"; exit 7`)
    expect(b.run(["os-update"])).toMatchObject({ status: 7, stdout: "said update\nsaid --yes\n" })
    expect(textOf(b.at("unit"))).toBe("--quiet --collect --wait --unit=fleet-node-os-update /bin/sh -c\n")
    expect(textOf(b.at("apt"))).toBe(`noninteractive update\n${UPGRADE}`)
  })
})

describe("a command as root", () => {
  it("is what came on stdin, to the byte", () => {
    const b = box()
    const text = `printf '%s|' "a  b" 'c\\d' "\${X-none}"\n# é\nexit 4\n\n`
    expect(b.run(["run-root"], text)).toMatchObject({ status: 4, stdout: "a  b|c\\d|none|", stderr: "" })
  })
  it("has no input of its own, and leaves its text to nobody", () => {
    const b = box()
    const said = b.run(["run-root"], "cat; env; /bin/sh -c env").stdout
    expect(said).toContain("PATH=")
    expect(said).not.toContain("FLEET_NODE_TEXT")
    expect(said).not.toContain("cat; env")
  })
  it("is refused whole when it is too long, and never cut", () => {
    const b = box()
    const start = `echo ran >'${b.at("ran")}'\n#`
    const fits = start.padEnd(2000, "x")
    expect(b.run(["run-root"], `${fits}x`)).toMatchObject({ status: 65 })
    expect(existsSync(b.at("ran"))).toBe(false)
    expect(b.run(["run-root"], fits)).toMatchObject({ status: 0 })
    expect(textOf(b.at("ran"))).toBe("ran\n")
  })
  const LONG = `/bin/sh -c 'sleep 4; echo late' & sleep 4; echo late`
  it.runIf(has("timeout"))("is ended when its time is up, with what it started (needs timeout)", () => {
    const began = performance.now()
    expect(box(undefined, 1).run(["run-root"], LONG)).toMatchObject({ status: 124, stdout: "" })
    expect(performance.now() - began).toBeLessThan(3500)
  })
  // The sh of macOS is a bash, and that is where there is no `timeout`.
  it("is ended just the same where there is no timeout", () => {
    const b = box([], 1)
    const began = performance.now()
    expect(b.run(["run-root"], LONG, "bash")).toMatchObject({ status: 143, stdout: "" })
    expect(performance.now() - began).toBeLessThan(3500)
    expect(b.run(["run-root"], "echo quick; exit 5", "bash")).toMatchObject({ status: 5, stdout: "quick\n" })
  })
})

describe("the sudoers lines", () => {
  const TWO = `ada ALL=(root) NOPASSWD: ${HELPER} os-update\nada ALL=(root) NOPASSWD: ${HELPER} reboot`
  it("let this user run two verbs, and the third only when asked", () => {
    const made = (isRoot: boolean) => sudoersText("ada", isRoot).orThrow()
    expect(made(false)).toBe(`# Made by \`fleet-node units --sudoers\`. Make it again rather than edit it.\n${TWO}`)
    expect(made(true)).toBe(
      `# Made by \`fleet-node units --sudoers --root\`. Make it again rather than edit it.\n${TWO}\nada ALL=(root) NOPASSWD: ${HELPER} run-root`,
    )
  })
  it.each(["root", "", "a b", "ALL ALL=(ALL) ALL\n", "%wheel", "#0", "a,b", "a\\"])("are not made for %j", (user) => {
    expect(sudoersText(user, true).isLeft()).toBe(true)
  })
  it.runIf(has("visudo"))("are good to visudo (needs visudo)", () => {
    const file = join(tempHome(), "sudoers")
    put(file, `${sudoersText("ada", true).orThrow()}\n`, 0o440)
    const { status, stderr } = spawnSync("visudo", ["-cf", file], { encoding: "utf8" })
    expect([status, stderr]).toEqual([0, expect.not.stringContaining("error")])
  })
})

describe("fleet-node units", () => {
  it("prints the helper and the lines, and says how to install them", async () => {
    const helper = await call(places(), "units", "--helper")
    expect(helper).toMatchObject({ code: 0, out: helperText() })
    expect(helper.err).toContain("sudo install -d -o root -m 0755 /usr/local/libexec && sudo install -o root -m 0755")
    const two = await call(places(), "units", "--sudoers")
    expect(two.out).not.toContain("run-root")
    expect(two.err).toContain("visudo -cf")
    expect(two.err).toContain("install -o root -m 0440 fleet-node.sudoers /etc/sudoers.d/fleet-node")
    expect(two.err).not.toContain("as good as root")
    const three = await call(places(), "units", "--sudoers", "--root")
    expect(three.out).toContain(`${HELPER} run-root`)
    expect(three.err).toContain("as good as root")
  })
  it.each([
    [["units", "--root"]],
    [["units", "--helper", "--root"]],
    [["units", "--helper", "--sudoers"]],
    [["units", "--systemd", "--helper"]],
    [["run", "--root"]],
    [["status", "--helper"]],
  ])("gives 2 for %j, and prints nothing", async (argv) => {
    expect(await call(places(), ...argv)).toMatchObject({ code: 2, out: "" })
  })
})
