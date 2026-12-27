/** `fleet-node install`, from a made-up package. */
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { PROGRAM_VERSION } from "../src/about"
import type { Places } from "../src/files"
import { install, launcherPath } from "../src/install"
import { pointerPath } from "../src/pointer"
import { call, places, put, tempHome } from "./fixture"

const LAUNCHER = "// fleet-node launcher 1\nlaunch\n"
const FRESH = { updateVersion: 1, current: PROGRAM_VERSION, previous: null, pending: null, trial: null, last: null }
const LAST = { id: "0b8f5a52-6c1e-4d3a-9f27-000000000001", version: "0.2.0", outcome: "rolled back", why: "no", at: 1 }
/** A package with this program in it, and more than it needs. Gives the path of the program. */
const packed = (more: object = {}): string => {
  const dir = join(tempHome(), "fleet-node")
  for (const d of ["dist", "src", "node_modules"]) mkdirSync(join(dir, d), { recursive: true })
  put(join(dir, "package.json"), JSON.stringify({ name: "fleet-node", version: PROGRAM_VERSION, ...more }))
  for (const f of ["LICENSE", "notes", "dist/cli.js", "src/cli.ts"]) put(join(dir, f), f)
  put(join(dir, "dist/launch.js"), "launch\n")
  return join(dir, "dist/cli.js")
}
const versions = (p: Places) => join(p.code, "versions")
const pointer = (p: Places): unknown => JSON.parse(readFileSync(pointerPath(p), "utf8"))
const point = (p: Places, more: object): void => {
  mkdirSync(p.state, { recursive: true, mode: 0o700 })
  put(pointerPath(p), JSON.stringify({ ...FRESH, ...more }))
}
const did = (p: Places, isCurrent = false, program = packed()): string =>
  install(p, program, isCurrent).fold(
    (e) => `no: ${e.message}`,
    (lines) => lines.join("\n"),
  )

describe("fleet-node install", () => {
  it("puts what is needed in the version's folder, with the launcher and a first update.json", () => {
    const p = places()
    expect(did(p)).toBe(
      `installed ${PROGRAM_VERSION} in ${versions(p)}\n${PROGRAM_VERSION} is the version that runs\nto keep it running: fleet-node units --systemd or --launchd`,
    )
    expect(readdirSync(p.code).toSorted()).toEqual(["launcher.mjs", "versions"])
    expect(readdirSync(versions(p))).toEqual([PROGRAM_VERSION])
    const dir = join(versions(p), PROGRAM_VERSION)
    expect(readdirSync(dir, { recursive: true }).map(String).toSorted()).toEqual([
      ...["LICENSE", "dist", "dist/cli.js", "dist/launch.js", "package.json"],
    ])
    expect(readFileSync(join(dir, "dist/cli.js"), "utf8")).toBe("dist/cli.js")
    expect([readFileSync(launcherPath(p), "utf8"), pointer(p)]).toEqual([LAUNCHER, FRESH])
    for (const path of [p.code, versions(p), dir, join(dir, "dist/cli.js"), launcherPath(p)])
      expect([path, statSync(path).mode & 0o022]).toEqual([path, 0])
  })
  it("mends a version that is there, and leaves the launcher and update.json", () => {
    const p = places()
    did(p)
    const cli = join(versions(p), PROGRAM_VERSION, "dist/cli.js")
    put(cli, "broken")
    put(join(versions(p), PROGRAM_VERSION, "stray"), "")
    put(launcherPath(p), `${LAUNCHER}mine`)
    expect(did(p)).not.toMatch(/launcher|units/)
    expect([readFileSync(cli, "utf8"), existsSync(join(versions(p), PROGRAM_VERSION, "stray"))]).toEqual([
      ...["dist/cli.js", false],
    ])
    expect(readFileSync(launcherPath(p), "utf8")).toBe(`${LAUNCHER}mine`)
  })
  it("can be run by the very version that it puts there", () => {
    const p = places()
    did(p)
    const cli = join(versions(p), PROGRAM_VERSION, "dist/cli.js")
    expect(did(p, false, cli)).toContain("installed")
    expect(readFileSync(cli, "utf8")).toBe("dist/cli.js")
  })
  it("replaces a launcher that is older or has no number, says so, and leaves a newer one", () => {
    const p = places()
    did(p)
    for (const [text, isKept] of [
      ["// something else\n", false],
      ["", false],
      ["// fleet-node launcher 0\n", false],
      ["// fleet-node launcher 2\n", true],
    ] as const) {
      put(launcherPath(p), text)
      const said = did(p)
      expect([text, said.includes("restart the service")]).toEqual([text, !isKept])
      expect(readFileSync(launcherPath(p), "utf8")).toBe(isKept ? text : LAUNCHER)
    }
  })
  it("doesn't change which version runs, and says how to", () => {
    const p = places()
    point(p, { current: "0.0.9", last: LAST })
    expect(did(p)).toContain("0.0.9 is still the version that runs. To change that, stop the service")
    expect(pointer(p)).toEqual({ ...FRESH, current: "0.0.9", last: LAST })
  })
  it("does with --set-current, and ends what was under way", () => {
    const p = places()
    const coming = { version: "0.3.0", id: LAST.id }
    point(p, { current: "9.0.0", pending: coming, trial: { ...coming, startedAt: 1, crashes: 0 }, last: LAST })
    expect(did(p, true)).toContain(`${PROGRAM_VERSION} is the version that runs`)
    expect(pointer(p)).toEqual({ ...FRESH, previous: "9.0.0", last: LAST })
    // Once more doesn't make it its own previous one.
    did(p, true)
    expect(pointer(p)).toEqual({ ...FRESH, previous: "9.0.0", last: LAST })
  })
  it("mends an update.json that can't be used, but only with --set-current", () => {
    const p = places()
    mkdirSync(p.state, { recursive: true, mode: 0o700 })
    put(pointerPath(p), "{")
    expect(did(p)).toBe(
      "no: update.json can't be used: it is not JSON. To name this version there: fleet-node install --set-current",
    )
    expect(readFileSync(pointerPath(p), "utf8")).toBe("{")
    did(p, true)
    expect(pointer(p)).toEqual(FRESH)
  })
  it("finds its package behind a link, as npm makes one", () => {
    const [p, home] = [places(), tempHome()]
    symlinkSync(packed(), join(home, "fleet-node"))
    expect(did(p, false, join(home, "fleet-node"))).toContain("installed")
  })
  it.each([
    ["another package", () => packed({ name: "other" })],
    ["another version", () => packed({ version: "9.9.9" })],
    ["no package", () => join(tempHome(), "dist", "cli.js")],
  ])("writes nothing from %s", (_, program) => {
    const p = places()
    expect(did(p, true, program())).toMatch(/^no: (?:this program is not in a whole|the package of this program)/)
    expect([existsSync(p.code), existsSync(p.state)]).toEqual([false, false])
  })
  it("leaves the old version whole when the new one can't be read", () => {
    const [p, program] = [places(), packed()]
    did(p)
    const bad = join(tempHome(), "fleet-node")
    cpSync(join(program, "..", ".."), bad, { recursive: true })
    mkdirSync(join(bad, "dist", "a-folder"))
    expect(did(p, false, join(bad, "dist", "cli.js"))).toMatch(/^no: .* can't be put in its folder: EISDIR/)
    expect(readdirSync(versions(p))).toEqual([PROGRAM_VERSION])
    expect(existsSync(join(versions(p), PROGRAM_VERSION, "dist/cli.js"))).toBe(true)
  })
  it("leaves no draft when the old folder can't be replaced", () => {
    const p = places()
    did(p)
    const dist = join(versions(p), PROGRAM_VERSION, "dist")
    chmodSync(dist, 0o500)
    const said = did(p)
    chmodSync(dist, 0o700)
    // Linux says the first, and macOS the second.
    expect(said).toMatch(/^no: .* can't be put in its folder: (EACCES|ENOTEMPTY)$/)
    expect(readdirSync(versions(p))).toEqual([PROGRAM_VERSION])
  })
  it("is a command, with one word more that is its own", async () => {
    const p = places()
    // The tests are no package, so it says that and no more.
    expect(await call(p, "install")).toMatchObject({ code: 1, out: "" })
    expect(await call(p, "install", "now")).toMatchObject({ code: 2 })
    expect(await call(p, "run", "--set-current")).toMatchObject({ code: 2 })
    expect(existsSync(p.code)).toBe(false)
  })
})
