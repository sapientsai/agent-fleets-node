/** What is published: which files, what they ask for, and that they work with nothing else there. */
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"

import { batchBytes } from "../src/contract"
import { batches } from "../src/fixtures"
import { tempHome } from "./fixture"

const BUNDLED = ["fleet-collector", "functype", "functype-log"]
type Package = Readonly<Record<"name" | "version" | "license", string>> & {
  readonly dependencies?: unknown
  readonly optionalDependencies?: unknown
  readonly peerDependencies: Readonly<Record<string, string>>
  readonly peerDependenciesMeta: Readonly<Record<string, { readonly optional: boolean }>>
  readonly devDependencies: Readonly<Record<string, string>>
  readonly bin: Readonly<Record<string, string>>
  readonly engines: { readonly node: string }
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

describe("the source", () => {
  it("asks for nothing but Node and the three packages that are built in", () => {
    const files = readdirSync("src")
    expect(files).toContain("contract.ts")
    expect(files.flatMap((f) => strays(readFileSync(join("src", f), "utf8")).map((name) => `${f}: ${name}`))).toEqual(
      [],
    )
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
    expect(asked).toEqual([["fleet-collector", "functype", "node:buffer", "node:crypto"], ["./contract"]])
  })
})

describe("package.json", () => {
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
      env: { HOME: home, PATH: process.env.PATH },
    })
  beforeAll(() => {
    const run = spawnSync("node_modules/.bin/tsdown", ["--out-dir", dist], { encoding: "utf8" })
    expect([run.status, run.stderr]).toEqual([0, expect.any(String)])
    spawnSync("cp", ["package.json", dirname(dist)])
  }, 120_000)

  it("is one file for each entry, with its types, and no map", () => {
    const names = ["cli", "contract", "fixtures"].flatMap((n) => [`${n}.d.ts`, `${n}.js`])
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
  it("runs with no other package there", () => {
    expect(node(join(dist, "cli.js"), "--help")).toMatchObject({
      ...{ status: 0, stderr: "", stdout: expect.stringContaining("fleet-node join") },
    })
    const status = node(join(dist, "cli.js"), "status")
    expect([status.status, status.stdout]).toEqual([1, expect.stringContaining("joined    no: ")])
  })
  it("prints a unit that runs the built file itself", () => {
    const { status, stdout } = node(join(dist, "cli.js"), "units", "--systemd")
    expect([status, stdout]).toEqual([0, expect.stringContaining(`dist/cli.js" run`)])
  })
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
