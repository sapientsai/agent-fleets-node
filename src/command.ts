/** `fleet-node join | run | status | units`. */
import { realpathSync } from "node:fs"
import { homedir, hostname, userInfo } from "node:os"
import { parseArgs } from "node:util"

import { gpuReader, hostFor, nameHint, readerFor, take } from "fleet-collector"
import { type Either, Left, None, Option, Right, Try } from "functype"

import { hubIn, loadConfig, saveConfig } from "./config"
import { isHigh, JOIN_VERSION, joinAnswerIn, joinRequestIn } from "./contract"
import { because, jsonIn, makeOwnDir, type Places, placesIn, readOwn } from "./files"
import { folderFault } from "./folders"
import { HELPER_HINTS, helperText, sudoersHints, sudoersText } from "./helper"
import { ask } from "./hub"
import { log } from "./log"
import { type NodeStatus, runNode, statusPath } from "./node"
import { loadOutbox } from "./outbox"
import { firstPolicy, loadPolicy, policyPath } from "./policy"
import { unitHints, type UnitKind, unitText } from "./units"

const USAGE = `fleet-node join <hub-url> <token> [--host <name>]   join a hub, with a token that it gave for this machine
fleet-node run                                     ask the hub every 10 seconds, until stopped
fleet-node status                                  what this node may do, and how its last request went
fleet-node units --systemd | --launchd             print a file that keeps "run" going, and say where to save it
fleet-node units --helper                          print the helper that a system update, a restart and root commands need
fleet-node units --sudoers [--root]                print the lines that let sudo run it, with root commands only for --root

It opens no port. What a hub may ask of this machine is in ~/.config/fleet-node/policy.json, and at first that is nothing.
See https://github.com/sapientsai/agent-fleets-node. Exit code: 0 when it went well, 1 when this machine has not joined or could not, 2 for a wrong command.`

type Out = (text: string) => void
const fails = (code: number, why: string): number => {
  log.error(why)
  return code
}

type Joining = { readonly hub: string; readonly host: string; readonly body: string }
const joiningFrom = (args: ReadonlyArray<string>, given: Option<string>): Either<Error, Joining> => {
  if (args.length !== 2) return Left(new Error("join needs the hub's address and a token"))
  const [url, token] = args
  return hubIn(String(url)).flatMap((hub) =>
    hostFor(given, hostname())
      .flatMap((host) => joinRequestIn({ joinVersion: JOIN_VERSION, token, host }))
      .map((request) => ({ hub, host: request.host, body: JSON.stringify(request) })),
  )
}
const credentialFrom = async (places: Places, { hub, host, body }: Joining): Promise<Either<Error, void>> =>
  (await ask({ hub, path: "v1/join", body, credential: None() }))
    .flatMap(joinAnswerIn)
    .mapLeft((e) => new Error(`it did not join: ${e.message}`))
    .flatMap(({ credential }) =>
      saveConfig(places, { hub, host, credential }).mapLeft(
        (e) => new Error(`it joined, but node.json can't be written, so it needs a new token: ${e.message}`),
      ),
    )
/** Whether the policy is a new one. launchd opens its log in the state folder before the node runs, so that is made here too. */
const foldersFor = (places: Places): Either<Error, boolean> =>
  firstPolicy(places)
    .mapLeft((e) => new Error(`policy.json can't be written: ${e.message}`))
    .flatMap((isNew) =>
      Try(() => makeOwnDir(places.state))
        .toEither((e) => new Error(`the state folder can't be made: ${because(e).message}`))
        .map(() => isNew),
    )
const joinAs = async (places: Places, joining: Joining, out: Out): Promise<number> => {
  // Before the token is spent, because this shows whether the folders can be written.
  const made = foldersFor(places)
  if (made.isLeft()) return fails(1, made.value.message)
  const path = policyPath(places)
  const kept = made.fold(
    () => "",
    (isNew) => (isNew ? `everything is denied until you change ${path}` : `kept the policy that was there: ${path}`),
  )
  return (await credentialFrom(places, joining)).fold(
    (e) => fails(1, e.message),
    () => {
      out(`joined as ${joining.host}\n${kept}`)
      return 0
    },
  )
}
/** Only in folders that nobody else can change. Before anything there is read or written, and before anybody is asked. */
const inOwnFolders = (places: Places, go: () => Promise<number>): Promise<number> =>
  folderFault(places).foldAsync(go, (why) => fails(1, why))
const joinHub = (places: Places, args: ReadonlyArray<string>, given: Option<string>, out: Out): Promise<number> =>
  joiningFrom(args, given).foldAsync(
    (e) => fails(2, e.message),
    (joining) =>
      inOwnFolders(places, () => {
        nameHint(given, hostname()).forEach((hint) => log.warn(hint))
        return joinAs(places, joining, out)
      }),
  )

const run = async (places: Places): Promise<number> => {
  const config = loadConfig(places)
  if (config.isLeft()) return fails(1, config.value.message)
  const stop = new AbortController()
  // With no SIGHUP here, a terminal that closes would leave a job running by itself.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  signals.forEach((s) => process.once(s, () => stop.abort()))
  const reader = readerFor(process.platform)
  const gpu = gpuReader()
  await runNode({ places, stop: stop.signal, read: (host) => take(reader, gpu.next, host, process.platform) })
  return 0
}

const statusIn = (v: unknown): Either<Error, NodeStatus> =>
  typeof v === "object" && v !== null && "statusVersion" in v && v.statusVersion === 1
    ? Right(v as NodeStatus)
    : Left(new Error("it is not a version 1 status"))
const secondsAgo = (at: number): string => `${Math.max(0, Math.round((Date.now() - at) / 1000))} s ago`
const status = (places: Places, out: Out): number => {
  const fault = folderFault(places)
  if (fault.isSome()) {
    // The rest would come from a folder that somebody else may have written in.
    fault.forEach((why) => out(`folders   ${why}`))
    return 1
  }
  const config = loadConfig(places)
  const code = config.fold(
    (e) => {
      out(`joined    no: ${e.message}`)
      return 1
    },
    ({ hub, host }) => {
      out(`joined    ${host}, at ${hub}`)
      return 0
    },
  )
  loadPolicy(places).fold(
    (e) => out(`policy    everything is denied: ${e.message}`),
    ({ allowed, jobs, unknown }) => {
      out(
        `allowed   ${allowed.length === 0 ? "nothing" : allowed.map((a) => (isHigh(a) ? `${a} (once approved)` : a)).join(", ")}`,
      )
      if (unknown.length > 0) out(`ignored   ${unknown.join(", ")} (this version doesn't know it)`)
      out(`jobs      ${jobs.length === 0 ? "none" : jobs.map(([name]) => name).join(", ")}`)
    },
  )
  readOwn(statusPath(places), false)
    .flatMap(jsonIn)
    .flatMap(statusIn)
    .fold(
      () => out("last sync none yet"),
      (s) => {
        out(`last sync ${secondsAgo(s.at)}, ${s.why ?? `the hub answered, reading ${s.reading ?? "none"}`}`)
        out(`orders    ${s.ordersOff === null ? "taken" : `not taken: ${s.ordersOff}`}`)
      },
    )
  loadOutbox(places, Date.now()).fold(
    (e) => out(`results   not known: ${e.message}`),
    (waiting) => out(`results   ${waiting.length} not sent yet`),
  )
  return code
}

const prints = (made: Either<Error, string>, hints: ReadonlyArray<string>, out: Out): number =>
  made.fold(
    (e) => fails(1, e.message),
    (text) => {
      out(text)
      hints.forEach((hint) => log.info(hint))
      return 0
    },
  )
const serviceUnit = (kind: UnitKind, places: Places, out: Out): number =>
  Try(() => realpathSync(String(process.argv[1])))
    .toEither((e) => new Error(`the path of this program can't be found: ${because(e).message}`))
    .fold(
      (e) => fails(1, e.message),
      (script) => {
        const first = loadConfig(places).fold<ReadonlyArray<string>>(
          () => ["this machine has not joined a hub yet, so join first: fleet-node join <hub-url> <token>"],
          () => [],
        )
        const made = unitText(kind, { node: process.execPath, script, state: places.state })
        return prints(made, first.concat(unitHints(kind, script, process.platform)), out)
      },
    )
/** Prints one file. It writes, installs and starts nothing. */
const units = (kind: UnitKind | "helper" | "sudoers", isRoot: boolean, places: Places, out: Out): number => {
  if (kind === "helper") return prints(Right(helperText()), HELPER_HINTS, out)
  if (kind === "sudoers") return prints(sudoersText(userInfo().username, isRoot), sudoersHints(isRoot), out)
  return serviceUnit(kind, places, out)
}

export const nodeCommand = async (
  argv: ReadonlyArray<string>,
  places: Places = placesIn(homedir()),
  /** The answer goes to stdout, and everything else to stderr. */
  out: Out = (text) => void process.stdout.write(`${text}\n`),
): Promise<number> => {
  const parsed = Try(() =>
    parseArgs({
      ...{ args: [...argv], allowPositionals: true, strict: true },
      options: {
        host: { type: "string" },
        systemd: { type: "boolean" },
        launchd: { type: "boolean" },
        helper: { type: "boolean" },
        sudoers: { type: "boolean" },
        root: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }),
  )
  if (!parsed.isSuccess()) return fails(2, `that is no command of this program\n${USAGE}`)
  const { values, positionals } = parsed.value
  const [command, ...rest] = positionals
  if (values.help === true) {
    out(USAGE)
    return 0
  }
  const kinds = (["systemd", "launchd", "helper", "sudoers"] as const).filter((k) => values[k] === true)
  const isStray =
    (command !== "join" && (rest.length > 0 || values.host !== undefined)) ||
    (command !== "units" && kinds.length > 0) ||
    (values.root === true && values.sudoers !== true)
  if (isStray) return fails(2, `that is no command of this program\n${USAGE}`)
  if (command === "join") return joinHub(places, rest, Option(values.host), out)
  if (command === "run") return inOwnFolders(places, () => run(places))
  if (command === "status") return status(places, out)
  if (command === "units") {
    // Exactly one, however many kinds there come to be.
    const one = Option(kinds.length === 1 ? kinds.at(0) : undefined)
    return one.fold(
      () => fails(2, "units takes one of --systemd, --launchd, --helper and --sudoers"),
      (kind) => units(kind, values.root === true, places, out),
    )
  }
  return fails(2, USAGE)
}
