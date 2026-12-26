import { readFileSync } from "node:fs"

import { tsdown } from "ts-builds/tsdown"

const BUNDLED = ["fleet-collector", "functype", "functype-log"]

/**
 * `fleet-collector` reads its version from the package.json one folder up when it starts. Built in here, that would be ours. So its
 * version is put in its place. The build fails when that line isn't found, rather than tell a wrong version.
 */
const READS_VERSION =
  /JSON\.parse\(\w+\(new URL\([`"']\.\.\/package\.json[`"'],\s*import\.meta\.url\),\s*[`"']utf8[`"']\)\)/g
const collectorVersion = {
  name: "collector-version",
  transform(code: string, id: string) {
    if (!id.includes("/fleet-collector/") || !code.includes("package.json")) return undefined
    const { version } = JSON.parse(readFileSync("node_modules/fleet-collector/package.json", "utf8")) as {
      readonly version: string
    }
    const found = code.match(READS_VERSION) ?? []
    if (found.length !== 1) throw new Error("fleet-collector reads its version in another way than it did")
    return { code: code.replace(READS_VERSION, () => JSON.stringify({ version })), map: null }
  },
}

/**
 * Each entry is built by itself, so each is one file that needs nothing but Node. A package that isn't named here fails the build:
 * what is published must hold every byte that will run.
 *
 * The types are another matter. They ask for the `functype` of whoever imports them: with a copy of its types in here, TypeScript
 * would compare the two copies piece by piece, and run out of memory.
 */
const alone = (name: string, clean: boolean) => ({
  ...tsdown,
  entry: { [name]: `src/${name}.ts` },
  clean,
  target: "node24.15",
  sourcemap: false,
  plugins: [collectorVersion],
  deps: {
    alwaysBundle: BUNDLED,
    onlyBundle: BUNDLED,
    // For the types alone. test/package.spec.ts checks that no program asks for it.
    onlyImport: ["functype"],
    dts: { neverBundle: ["functype"] },
  },
})

export default [alone("cli", true), alone("launch", false), alone("contract", false), alone("fixtures", false)]
