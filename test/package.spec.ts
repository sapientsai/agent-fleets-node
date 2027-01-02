/** What is published: which files, what they ask for, and that they work with nothing else there. */
import { spawn, spawnSync } from "node:child_process"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import ts from "typescript"
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest"

import { batchBytes } from "../src/contract"
import { placesIn } from "../src/files"
import { batches } from "../src/fixtures"
import { LAUNCHER_VERSION } from "../src/launcher"
import { fakeHub, joined, PATIENT, spawnGroup, tempHome } from "./fixture"

const BUNDLED = ["fleet-collector", "functype", "functype-log"]
type Package = Readonly<Record<"name" | "version" | "license", string>> & {
  readonly dependencies?: unknown
  readonly optionalDependencies?: unknown
  readonly peerDependencies: Readonly<Record<string, string>>
  readonly peerDependenciesMeta: Readonly<Record<string, { readonly optional: boolean }>>
  readonly devDependencies: Readonly<Record<string, string>>
  readonly bin: Readonly<Record<string, string>>
  readonly engines: { readonly node: string }
  readonly fleetNode: { readonly launcher: number }
  readonly scripts: Readonly<Record<string, string>>
}
const pkg = JSON.parse(readFileSync("package.json", "utf8")) as Package

/** Everything a file asks for by name: imports, types, re-exports, `import()`, `require()` and references. */
const askedFor = (text: string): ReadonlyArray<string> => {
  const { importedFiles, referencedFiles, typeReferenceDirectives } = ts.preProcessFile(text, true, true)
  return [...importedFiles, ...referencedFiles, ...typeReferenceDirectives].map((f) => f.fileName)
}
const isNodes = (name: string): boolean => name.startsWith("node:") && isBuiltin(name)
const strays = (text: string): ReadonlyArray<string> =>
  askedFor(text).filter((name) => !name.startsWith("./") && !BUNDLED.includes(name) && !isNodes(name))
/** The one file outside `src` that is asked for, by the one that tells the version. */
const isVersion = (stray: string): boolean => stray === "about.ts: ../package.json"

describe("the source", () => {
  it("asks for nothing but Node and the three packages that are built in", () => {
    const files = readdirSync("src")
    expect(files).toContain("contract.ts")
    const found = files.flatMap((f) => strays(readFileSync(join("src", f), "utf8")).map((name) => `${f}: ${name}`))
    expect(found.filter(isVersion)).toHaveLength(1)
    expect(found.filter((stray) => !isVersion(stray))).toEqual([])
  })
  it("would be caught asking for more, in every way there is to ask", () => {
    const bad = [
      `import { a } from "../test/fixture"`,
      `import type { A } from "../other/a"`,
      `export * from "../index"`,
      `const x = await import("left-pad")`,
      `const x = require("left-pad")`,
      `type X = import("left-pad").X`,
      `/// <reference path="../a.ts" />`,
      `import { Option } from "functype/option"`,
      `import { join } from "path"`,
      `import a from "node:nothing"`,
    ]
    for (const text of bad) expect([text, strays(text).length]).toEqual([text, 1])
  })
  it("keeps the contract and the fixtures clear of files, programs and the network", () => {
    const asked = ["contract", "fixtures"].map((f) => askedFor(readFileSync(`src/${f}.ts`, "utf8")).toSorted())
    expect(asked).toEqual([
      ["fleet-collector", "functype", "node:buffer", "node:crypto"],
      ["./contract", "functype"],
    ])
  })
})

describe("package.json", () => {
  it("says which launcher this version needs, and that is no newer than the one that it brings", () => {
    expect(pkg.fleetNode.launcher).toBeGreaterThan(0)
    expect(pkg.fleetNode.launcher).toBeLessThanOrEqual(LAUNCHER_VERSION)
  })
  it("needs no other package to run", () => {
    expect([pkg.name, pkg.license, pkg.bin]).toEqual(["fleet-node", "MIT", { "fleet-node": "dist/cli.js" }])
    expect([pkg.dependencies, pkg.optionalDependencies]).toEqual([undefined, undefined])
    // For who imports the contract's types. npm leaves an optional one out.
    expect(Object.keys(pkg.peerDependencies)).toEqual(["functype"])
    expect(pkg.peerDependenciesMeta).toEqual({ functype: { optional: true } })
  })
  it("runs nothing when it is installed", () => {
    const run = ["preinstall", "install", "postinstall", "prepare", "preuninstall", "uninstall", "postuninstall"]
    expect(run.filter((s) => Object.hasOwn(pkg.scripts, s))).toEqual([])
  })
  it("names the exact versions of what is built in, since those bytes are published", () => {
    expect(BUNDLED.map((name) => pkg.devDependencies[name])).toEqual(
      BUNDLED.map(() => expect.stringMatching(/^\d+\.\d+\.\d+$/)),
    )
  })
  it("says the oldest Node that will do, and builds for that one", () => {
    expect(pkg.engines.node).toBe(">=24.15.0")
    expect(readFileSync("tsdown.config.ts", "utf8")).toContain(`target: "node24.15"`)
  })
})

describe("what is built", () => {
  const home = tempHome()
  const dist = join(home, "node_modules", "fleet-node", "dist")
  const built = (name: string): string => readFileSync(join(dist, name), "utf8")
  /** From a folder where no other package can be found. */
  const node = (...args: ReadonlyArray<string>) =>
    spawnSync(process.execPath, args, {
      cwd: home,
      encoding: "utf8",
      env: { HOME: tempHome(), PATH: process.env.PATH },
    })
  beforeAll(() => {
    const run = spawnSync("node_modules/.bin/tsdown", ["--out-dir", dist], {
      encoding: "utf8",
      // As `pnpm run build` does it, so that this is what would be published.
      env: { ...process.env, NODE_ENV: "production" },
    })
    expect([run.status, run.stderr]).toEqual([0, expect.any(String)])
    spawnSync("cp", ["package.json", "LICENSE", dirname(dist)])
  }, 120_000)

  it("is one file for each entry, with its types, and no map", () => {
    const names = ["cli", "contract", "fixtures", "launch"].flatMap((n) => [`${n}.d.ts`, `${n}.js`])
    expect(readdirSync(dist).toSorted()).toEqual(names)
  })
  it("asks for nothing but Node, and its types for functype besides", () => {
    for (const name of readdirSync(dist)) {
      const others = new Set(askedFor(built(name)).filter((asked) => !isNodes(asked)))
      expect([name, [...others]]).toEqual([name, ["contract.d.ts", "fixtures.d.ts"].includes(name) ? ["functype"] : []])
    }
  })
  it("holds no path of the machine that built it", () => {
    for (const name of readdirSync(dist))
      expect([process.cwd(), homedir()].filter((path) => built(name).includes(path))).toEqual([])
  })
  it("has a contract and fixtures that read no file, not even their own package.json", () => {
    // The build leaves some imports that take nothing, such as `import "node:fs"`. They do nothing.
    const uses = (name: string) => [...built(name).matchAll(/\bfrom ?"([^"]+)"/g)].map((m) => m[1]!).toSorted()
    expect([uses("contract.js"), uses("fixtures.js")]).toEqual([["node:buffer", "node:crypto"], []])
    for (const name of readdirSync(dist)) expect([name, built(name).includes("import.meta")]).toEqual([name, false])
  })
  it("tells the version that was built, and the collector's own, whatever package.json says later", async () => {
    const hub = await fakeHub()
    joined(placesIn(home), hub.url)
    // This package's version is made another, or the two could be the same by chance.
    const path = join(dirname(dist), "package.json")
    writeFileSync(path, readFileSync(path, "utf8").replace(`"version": "${pkg.version}"`, `"version": "99.0.0"`))
    const child = spawn(process.execPath, [join(dist, "cli.js"), "run"], { cwd: home, env: { HOME: home } })
    const over = new Promise((done) => child.once("exit", done))
    try {
      await vi.waitFor(() => expect(hub.seen).not.toEqual([]), PATIENT)
    } finally {
      child.kill("SIGTERM")
      writeFileSync(path, readFileSync("package.json", "utf8"))
    }
    expect(await over).toBe(0)
    const { version } = JSON.parse(readFileSync("node_modules/fleet-collector/package.json", "utf8")) as Package
    expect(hub.seen[0]!.body.node).toMatchObject({ programVersion: pkg.version, launcherVersion: null })
    expect(hub.seen[0]!.body.reading).toMatchObject({ collector: { name: "agent-fleets-collector", version } })
  })
  it("runs with no other package there", () => {
    expect(node(join(dist, "cli.js"), "--help")).toMatchObject({
      ...{ status: 0, stderr: "", stdout: expect.stringContaining("fleet-node join") },
    })
    const status = node(join(dist, "cli.js"), "status")
    expect([status.status, status.stdout]).toEqual([1, expect.stringContaining("joined    no: ")])
  })
  it("has a launcher that is small, and holds nothing but its own code", () => {
    expect(new Set(askedFor(built("launch.js")))).toEqual(
      new Set(["node:child_process", "node:fs", "node:os", "node:path"]),
    )
    expect(Buffer.byteLength(built("launch.js"))).toBeLessThan(8000)
  })
  it("installs itself, and then its launcher keeps it running, and it ends with its launcher", async () => {
    const [hub, own] = [await fakeHub(), tempHome()]
    const p = joined(placesIn(own), hub.url)
    const env = { HOME: own, PATH: process.env.PATH }
    const put = spawnSync(process.execPath, [join(dist, "cli.js"), "install"], { encoding: "utf8", env })
    expect([put.status, put.stderr]).toEqual([0, ""])
    const launcher = join(p.code, "launcher.mjs")
    const start = () => {
      const { child, endAll } = spawnGroup([launcher], { env, stdio: ["ignore", "ignore", "pipe"] })
      onTestFinished(endAll)
      const over = new Promise((done) => child.once("exit", (code, signal) => done(code ?? signal)))
      // The program holds this pipe too, so it closes only when both have ended.
      const allOver = new Promise((done) => child.stderr.once("close", done))
      child.stderr.resume()
      return { child, over, allOver }
    }
    const synced = (n: number) => vi.waitFor(() => expect(hub.seen.length).toBeGreaterThanOrEqual(n), PATIENT)
    const first = start()
    await synced(1)
    expect(hub.seen[0]!.body.node).toMatchObject({ launcherVersion: 1, programVersion: pkg.version, update: null })
    first.child.kill("SIGTERM")
    expect(await first.over).toBe(0)
    await first.allOver
    const second = start()
    await synced(2)
    second.child.kill("SIGKILL")
    expect(await second.over).toBe("SIGKILL")
    await second.allOver
  }, 60_000)
  it("lets a program sign the same bytes, by the names that it imports", () => {
    const code = `
      import { batchBytes, batchChallenge, batchIn } from "fleet-node/contract"
      import { batches } from "fleet-node/fixtures"
      const all = batches.map(({ batch }) => [batchIn(batch).isRight(), batchBytes(batch).toString(), batchChallenge(batch)])
      console.log(JSON.stringify(all))`
    const { stdout, stderr } = node("--input-type=module", "-e", code)
    expect(stderr).toBe("")
    expect(JSON.parse(stdout)).toEqual(batches.map((b) => [true, b.bytes, b.challenge]))
    expect(batches.map((b) => batchBytes(b.batch).toString())).toEqual(batches.map((b) => b.bytes))
  })
})
