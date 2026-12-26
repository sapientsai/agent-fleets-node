/** What the node tells the hub of itself with each sync, so that the hub knows what it may ask of it. */
import type { Option, Wire } from "functype"

import { version } from "../package.json" with { type: "json" }
import type { Action } from "./contract"
import type { Places } from "./files"
import { loadPointer } from "./pointer"
import { ACTIONS } from "./policy"

/** The version that runs. The build puts it in. */
export const PROGRAM_VERSION = version
/** Of all that a hub and a node say to each other. It goes up by one when one of them must know more than the other said before. */
export const CONTRACT = 1

type Coming = { readonly state: "staged" | "trial"; readonly version: string }
export type About = Wire<{
  readonly programVersion: string
  readonly contract: number
  readonly runtime: { readonly node: string; readonly platform: string; readonly arch: string }
  /** Null with no helper, or one that can't be read or trusted. */
  readonly helperVersion: number | null
  /** Null when no launcher started this program. */
  readonly launcherVersion: number | null
  /** What this program can do. What it may do is in the policy, which the hub is not told. */
  readonly capabilities: ReadonlyArray<Action>
  readonly update: Coming | null
}>

/** What `update.json` says is on its way. One that can't be read says nothing: the launcher is the one to tell of that. */
const comingIn = (places: Places): Option<Coming> =>
  loadPointer(places)
    .toOption()
    .flatMap(({ pending, trial }) =>
      trial
        .map((t): Coming => ({ state: "trial", version: t.version }))
        .orElse(() => pending.map((p): Coming => ({ state: "staged", version: p.version }))),
    )
export const aboutNode = (places: Places, helper: Option<number>, launcher: Option<number>): About => ({
  programVersion: PROGRAM_VERSION,
  contract: CONTRACT,
  runtime: { node: process.versions.node, platform: process.platform, arch: process.arch },
  helperVersion: helper.orNull(),
  launcherVersion: launcher.orNull(),
  capabilities: ACTIONS,
  update: comingIn(places).orNull(),
})
