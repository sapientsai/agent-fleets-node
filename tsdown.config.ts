import { tsdown } from "ts-builds/tsdown"

const BUNDLED = ["fleet-collector", "functype", "functype-log"]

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
  deps: {
    alwaysBundle: BUNDLED,
    onlyBundle: BUNDLED,
    // For the types alone. test/package.spec.ts checks that no program asks for it.
    onlyImport: ["functype"],
    dts: { neverBundle: ["functype"] },
  },
})

export default [alone("cli", true), alone("contract", false), alone("fixtures", false)]
