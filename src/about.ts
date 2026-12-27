/** What the node tells the hub of itself with each sync, so that the hub knows what it may ask of it. */
import type { Option } from "functype"

import { version } from "../package.json" with { type: "json" }
import { CONTRACT, type NodeInfo } from "./contract"
import type { Places } from "./files"
import { HELPER_VERSION } from "./helper"
import { loadPointer } from "./pointer"
import { ACTIONS } from "./policy"

/** The version that runs. The build puts it in. */
export const PROGRAM_VERSION = version

type Coming = NonNullable<NodeInfo["update"]>
/** What `update.json` says is on its way. One that can't be read says nothing: the launcher is the one to tell of that. */
const comingIn = (places: Places): Option<Coming> =>
  loadPointer(places)
    .toOption()
    .flatMap(({ pending, trial }) =>
      trial
        .map((t): Coming => ({ state: "trial", version: t.version }))
        .orElse(() => pending.map((p): Coming => ({ state: "staged", version: p.version }))),
    )
export const aboutNode = (places: Places, helper: Option<number>, launcher: Option<number>): NodeInfo => ({
  programVersion: PROGRAM_VERSION,
  contract: CONTRACT,
  runtime: { node: process.versions.node, platform: process.platform, arch: process.arch },
  helperVersion: helper.orNull(),
  launcherVersion: launcher.orNull(),
  helperWanted: HELPER_VERSION,
  // Without a launcher nothing could make the switch.
  capabilities: ACTIONS.filter((a) => a !== "update-node" || launcher.isSome()),
  update: comingIn(places).orNull(),
})
