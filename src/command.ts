/** `fleet-node join | run | status | inventory | running | sessions | install | units`. */
import { existsSync } from "node:fs"
import { homedir, hostname, userInfo } from "node:os"
import { isAbsolute } from "node:path"
import { parseArgs } from "node:util"

import { gpuReader, hostFor, nameHint, readerFor, take } from "fleet-collector"
import { type Either, Left, List, None, Option, Right, Try, type Wire } from "functype"

import { repoDirFault } from "./clones"
import { hubIn, loadConfig, saveConfig } from "./config"
import { isHigh, JOIN_VERSION, joinAnswerIn, joinRequestIn } from "./contract"
import {
  AGENT_PLUGIN,
  AGENT_SERVER,
  type Fact,
  type Item,
  readFacts,
  readItems,
  REPO,
  RUNNING,
  SESSIONS,
  SETUP,
} from "./facts"
import { because, jsonIn, makeOwnDir, type Places, placesIn, readOwn } from "./files"
import { shown, toolDirFault } from "./find"
import { folderFault } from "./folders"
import { HELPER_HINTS, helperText, sudoersHints, sudoersText } from "./helper"
import { ask } from "./hub"
import { install, launcherPath } from "./install"
import { HEALTHY, LAUNCHER_ENV, nodePath, SETTLED } from "./launcher"
import { isIndexed, loadLocal, type Local, readLocal, type Switches, switchesOf, tellsSessions } from "./local"
import { log } from "./log"
import { type NodeStatus, runNode, statusPath } from "./node"
import { loadOutbox } from "./outbox"
import { firstPolicy, loadPolicy, policyPath } from "./policy"
import { type AgentRunning, byAgent, lookAtRunning, type ProcessSource, type RunningLook } from "./running"
import { type Listed, readSessions, readTellable, type Session } from "./session-db"
import type { Who } from "./session-lines"
import { unitHints, type UnitKind, unitText } from "./units"

const USAGE = `fleet-node join <hub-url> <token> [--host <name>]   join a hub, with a token that it gave for this machine
fleet-node run                                     ask the hub every 10 seconds, until stopped
fleet-node status                                  what this node may do, and how its last request went
fleet-node inventory [--json]                      what this machine has, since when and where. It asks no hub
                     [--kind <kind>]               only that kind: os, program, tool, repo, agent-rule,
                                                   agent-skill, agent-command, agent-subagent, agent-plugin,
                                                   agent-server, agent-sessions or agent-running
                     --changes [--since <days>]    each change of that, the newest first
fleet-node running [--json]                        which agent programs run now. It asks no hub and looks for itself
fleet-node sessions [--json] [--limit <number>]    what was read of the sessions of agent programs, the last active first.
                                                   It asks no hub, and is there only with sessionIndex in local.json
                    --told                         just what the hub is told of them with tellSessions on, as JSON
fleet-node install [--set-current]                 put this version and its launcher in ~/.local/lib/fleet-node
fleet-node units --systemd | --launchd             print a file that keeps it running, and say where to save it
                 [--node <path>]                   with this Node in it, by its full path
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
const joinAs = (places: Places, joining: Joining, out: Out): Promise<number> =>
  // Before the token is spent, because this shows whether the folders can be written.
  foldersFor(places).foldAsync(
    (e) => fails(1, e.message),
    async (isNew) => {
      const path = policyPath(places)
      const kept = isNew ? `everything is denied until you change ${path}` : `kept the policy that was there: ${path}`
      return (await credentialFrom(places, joining)).fold(
        (e) => fails(1, e.message),
        () => {
          out(`joined as ${joining.host}\n${kept}`)
          return 0
        },
      )
    },
  )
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

/** Its number, when a launcher started this program and holds the channel to it. */
const launcherOf = (): Option<number> =>
  Option(process.env[LAUNCHER_ENV])
    .filter((n) => process.send !== undefined && /^[1-9]\d{0,5}$/.test(n))
    .map(Number)
const run = async (places: Places): Promise<number> => {
  const config = loadConfig(places)
  if (config.isLeft()) return fails(1, config.value.message)
  const stop = new AbortController()
  // With no SIGHUP here, a terminal that closes would leave a job running by itself.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  const launcher = launcherOf()
  const end = (): void => stop.abort()
  launcher.fold(
    // A second ctrl-c ends it at once.
    () => signals.forEach((s) => process.once(s, end)),
    () => {
      // Its launcher passes on the ctrl-c that this gets too, and that is no second one.
      signals.forEach((s) => process.on(s, end))
      // Without its launcher it stops: the next launcher starts another, and two must never run.
      process.once("disconnect", end)
      if (!process.connected) end()
    },
  )
  const reader = readerFor(process.platform)
  const gpu = gpuReader()
  await runNode({
    ...{ places, launcher, stop: stop.signal, leave: end },
    // The callback keeps a channel that has just closed from being an error.
    confirm: () => void process.send?.(HEALTHY, undefined, undefined, () => undefined),
    onSettled: (go) => {
      if (launcher.isSome()) process.on("message", (said) => (said === SETTLED ? go() : undefined))
    },
    read: (host) => take(reader, gpu.next, host, process.platform),
  })
  // An open channel would keep this program from its end. One that is no launcher's is left alone.
  if (launcher.isSome() && process.connected) process.disconnect()
  return 0
}

const statusIn = (v: unknown): Either<Error, NodeStatus> =>
  typeof v === "object" && v !== null && "statusVersion" in v && v.statusVersion === 1
    ? Right(v as NodeStatus)
    : Left(new Error("it is not a version 1 status"))
const secondsAgo = (at: number): string => `${Math.max(0, Math.round((Date.now() - at) / 1000))} s ago`
const historyLine = ({ history }: NodeStatus): string => {
  if (history === undefined) return "none yet"
  const kept = history.off === null ? `samples kept on this machine: ${history.kept}` : `off: ${history.off}`
  return Option(history.notTold).fold(
    () => kept,
    (why) => `${kept}. Not told to the hub: ${why}`,
  )
}
/** For a person and in one time zone, so that two machines can be set side by side. */
const timeOf = (at: number): string =>
  Try(() => new Date(at).toISOString().replace(/\.\d+Z$/, "Z")).getOrElse(() => "at a time that is no good")
const inventoryLine = ({ inventory }: NodeStatus): string => {
  if (inventory === undefined) return "none yet"
  const { kept, changedAt, here: count, off, notTold } = inventory
  const last = Option(changedAt).fold(
    () => "",
    (at) => `, the last ${timeOf(at)}`,
  )
  const things = Option(count).fold(
    () => "",
    (n) => `things here now: ${n}, `,
  )
  const facts = `${things}changes kept on this machine: ${kept}${last}`
  const here = Option(off).fold(
    () => facts,
    (why) => (kept === 0 ? `off: ${why}` : `${facts}. Not all are: ${why}`),
  )
  return Option(notTold).fold(
    () => here,
    (why) => `${here}. Not told to the hub: ${why}`,
  )
}
const indexLine = (on: Option<Switches>, { sessionIndex }: Partial<NodeStatus>): string => {
  if (on.exists((l) => l.sessionIndex && !isIndexed(l))) return "off: it needs inventory and agentSessions"
  if (!on.exists(isIndexed)) return "off: no session is opened"
  if (sessionIndex === undefined) return "on, and none is read yet"
  const { files, indexed, helpers, alone, letGo, tooLong, broken, why } = sessionIndex
  const over = tooLong + broken > 0 ? `, lines passed over: ${tooLong} too long and ${broken} no good` : ""
  const ofHelpers = helpers > 0 ? `, ${helpers} of helpers` : ""
  const noSession = alone > 0 ? `, ${alone} of these with no session here` : ""
  const old = letGo > 0 ? `, too old to know a copy of: ${letGo}` : ""
  const read = `on, files read: ${indexed} of ${files}${ofHelpers}${noSession}${old}${over}`
  return Option(why).fold(
    () => read,
    (w) => `${read}. Not all is read: ${w}`,
  )
}
const toldLine = (on: Option<Switches>, { sessionsTold }: Partial<NodeStatus>): string => {
  if (!on.exists((l) => l.tellSessions)) return "off: the hub is told of no session by itself"
  if (!on.exists(tellsSessions)) return "off: it needs sessionIndex, inventory and agentSessions"
  if (sessionsTold === undefined) return "on, and none is told yet"
  const { kept, waiting, projects, noTime, sameId, odd, notTold } = sessionsTold
  const left = [
    ...(noTime > 0 ? [`${noTime} with no time of their own`] : []),
    ...(sameId > 0 ? [`${sameId} whose id another one has`] : []),
    ...(odd > 0 ? [`${odd} with something that can't be told`] : []),
  ]
  const has = kept === null ? "the hub has not said yet how many it has" : `the hub has ${kept}`
  const all = `on, ${has}, waiting: ${waiting}, projects named: ${projects}${left.length > 0 ? `, left out: ${left.join(" and ")}` : ""}`
  return Option(notTold).fold(
    () => all,
    (why) => `${all}. Not told to the hub: ${why}`,
  )
}
type Looked = Wire<{ readonly here: number; readonly why: string | null }>
/** Nothing when nobody looks and none are here. */
const lookedLine = (what: string, looked: Option<Looked>, isOn: boolean): Option<string> =>
  looked
    .filter(({ here }) => isOn || here > 0)
    .map(({ here, why }) =>
      Option(why).fold(
        () => `${what}: ${here}`,
        (w) => `${what}: ${here}. The last look could not finish: ${w}`,
      ),
    )
const healLines = ({ heal }: NodeStatus): ReadonlyArray<string> => {
  if (heal === undefined) return ["none yet"]
  if (heal.off !== null) return [`off: ${heal.off}`]
  if (heal.rules.length === 0) return ["no rules"]
  return heal.rules.map(({ name, state, failures, ranToday, why, checkedAt }) => {
    if (why !== null) return `${name}: off, ${why}`
    if (checkedAt === null) return `${name}: not checked yet`
    return `${name}: ${state === "gave-up" ? "gave up" : state}, failed checks in a row: ${failures}, fixes in the last 24 hours: ${ranToday}`
  })
}
const status = (places: Places, out: Out): number => {
  const fault = folderFault(places)
  if (fault.isSome()) {
    // The rest would come from a folder that somebody else may have written in.
    fault.forEach((why) => out(`folders   ${why}`))
    return 1
  }
  const { mark, local } = readLocal(places)
  const said = readOwn(statusPath(places), false).flatMap(jsonIn).flatMap(statusIn)
  // A node from before this, or one on trial, doesn't say what it started with. Then the file is all there is to go by.
  const settings = said.toOption().flatMap((s) => Option(s.settings))
  const isChanged = settings.exists((s) => s.mark !== mark)
  if (isChanged)
    out("settings  local.json changed since the node started. It counts once the node is started again, and not before")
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
  local.fold(
    (e) =>
      out(`local     nothing is done of its own accord${isChanged ? " once it is started again" : ""}: ${e.message}`),
    ({ unknown, toolDirs, toolDirFaults, repoDirs, repoDirFaults, projectFaults }) => {
      if (unknown.length > 0) out(`ignored   ${unknown.join(", ")} in local.json (this version doesn't know it)`)
      const badIn = (dirs: ReadonlyArray<string>, faultOf: (dir: string) => Option<string>): ReadonlyArray<string> =>
        dirs.flatMap((dir) =>
          faultOf(dir)
            .map((why) => `${dir}: ${why}`)
            .toArray(),
        )
      toolDirFaults
        .concat(badIn(toolDirs, toolDirFault))
        .forEach((why) => out(`ignored   in toolDirs of local.json: ${why}`))
      repoDirFaults
        .concat(badIn(repoDirs, repoDirFault))
        .forEach((why) => out(`ignored   in repoDirs of local.json: ${why}`))
      projectFaults.forEach((why) => out(`ignored   in projects of local.json: ${why}`))
    },
  )
  said.fold(
    () => out("last sync none yet"),
    (s) => {
      out(`last sync ${secondsAgo(s.at)}, ${s.why ?? `the hub answered, reading ${s.reading ?? "none"}`}`)
      out(`orders    ${s.ordersOff === null ? "taken" : `not taken: ${s.ordersOff}`}`)
      out(`history   ${historyLine(s)}`)
      out(`inventory ${inventoryLine(s)}`)
      const on = settings.fold(
        () => local.toOption().map(switchesOf),
        ({ isOn }) => Option(isOn),
      )
      const isOn = (of: (l: Switches) => boolean): boolean => on.exists((l) => l.inventory && of(l))
      lookedLine(
        "git clones here now",
        Option(s.inventory?.clones),
        isOn((l) => l.clones),
      ).forEach((line) => out(`clones    ${line}`))
      lookedLine(
        "rule files, skills and the like of agent programs here now",
        Option(s.inventory?.agentSetup),
        isOn((l) => l.agentSetup),
      ).forEach((line) => out(`agents    ${line}`))
      lookedLine(
        "sessions of agent programs here now",
        Option(s.inventory?.agentSessions),
        isOn((l) => l.agentSessions),
      ).forEach((line) => out(`sessions  ${line}`))
      out(`index     ${indexLine(on, s)}`)
      out(`told      ${toldLine(on, s)}`)
      lookedLine(
        "agent programs that ran at the last look",
        Option(s.inventory?.agentRunning),
        isOn((l) => l.agentRunning),
      ).forEach((line) => out(`running   ${line}`))
      Option(s.inventory?.counts?.notTold).forEach((why) =>
        out(`counts    how many there are of each is not told to the hub: ${why}`),
      )
      healLines(s).forEach((line) => out(`heal      ${line}`))
    },
  )
  loadOutbox(places, Date.now()).fold(
    (e) => out(`results   not known: ${e.message}`),
    (waiting) => out(`results   ${waiting.length} not sent yet`),
  )
  return code
}

/** How many sessions are shown when nobody says. */
const SHOWN_SESSIONS = 20
const DAY_MS = 24 * 60 * 60_000
type Asked = {
  readonly isJson: boolean
  readonly isChanges: boolean
  readonly days: Option<number>
  readonly kind: Option<string>
}
/** In columns, each as wide as its longest. */
const tableOf = (rows: ReadonlyArray<ReadonlyArray<string>>): string =>
  rows
    .map((row) =>
      row
        .map((cell, i) => cell.padEnd(Math.max(...rows.map((r) => r[i]?.length ?? 0))))
        .join("  ")
        .trimEnd(),
    )
    .join("\n")
/** What stands there for a thing that has no value, by its kind. */
const NO_VALUE: Readonly<Partial<Record<string, string>>> = {
  ...Object.fromEntries(SETUP.map((kind) => [kind, "over 1 MB"])),
  ...{ [REPO]: "came", [SESSIONS]: "came", [AGENT_SERVER]: "came", [AGENT_PLUGIN]: "no version" },
}
const valueOf = ({ kind, value, there }: Pick<Fact, "kind" | "value" | "there">): string =>
  there ? (value ?? NO_VALUE[kind] ?? "gave no version") : "went away"
const changesText = (facts: ReadonlyArray<Fact>, isJson: boolean): string => {
  if (isJson) return JSON.stringify({ inventoryVersion: 1, changes: facts }, null, 2)
  return facts.length === 0
    ? "no changes"
    : tableOf(facts.map((f) => [timeOf(f.at), f.kind, shown(f.name), shown(valueOf(f))]))
}
const seenText = (seenAt: Item["seenAt"]): string =>
  Option(seenAt).fold(
    () => "",
    (at) => `seen ${timeOf(at)}`,
  )
const STANDS: Readonly<Record<string, string>> = {
  same: "same as its remote",
  differs: "differs from its remote",
  none: "no remote branch",
}
const cloneRow = ({ kind, name, value, detail, seenAt }: Item): ReadonlyArray<string> => [
  ...[kind, shown(name), shown(value ?? "no branch")],
  ...[STANDS[String(detail.upstream)] ?? "its remote is not known", seenText(seenAt)],
]
const numberOf = (v: unknown): number => (typeof v === "number" ? v : 0)
const UNITS = [
  { least: 1e9, unit: "GB" },
  { least: 1e6, unit: "MB" },
  { least: 1e3, unit: "kB" },
]
const sizeOf = (bytes: number): string =>
  Option(UNITS.find((u) => bytes >= u.least)).fold(
    () => `${bytes} bytes`,
    ({ least, unit }) => `${(bytes / least).toFixed(1)} ${unit}`,
  )
const sessionsRow = ({ kind, name, value, detail }: Item): ReadonlyArray<string> => [
  ...[kind, shown(name), value === "1" ? "1 session" : `${shown(value ?? "no")} sessions`],
  ...[`last active ${timeOf(numberOf(detail.lastAt))}`, sizeOf(numberOf(detail.bytes))],
]
const runningTexts = (count: string, oldestAt: Option<number>): ReadonlyArray<string> => [
  `${count} running`,
  oldestAt.fold(
    () => "start not known",
    (at) => `${count === "1" ? "since" : "the oldest since"} ${timeOf(at)}`,
  ),
]
const runningRow = ({ kind, name, value, detail, seenAt }: Item): ReadonlyArray<string> => [
  ...[kind, shown(name)],
  ...runningTexts(shown(value ?? "no"), Option(detail.oldestAt).map(numberOf)),
  seenText(seenAt),
]
/** The type of a tool server stands where another thing has its value. */
const setupRow = ({ kind, name, value, detail, since, seenAt }: Item): ReadonlyArray<string> => [
  ...[kind, shown(name)],
  kind === AGENT_SERVER
    ? typeof detail.type === "string"
      ? shown(detail.type)
      : "of no known type"
    : shown(valueOf({ kind, value, there: true })),
  ...[
    `since ${timeOf(since)}`,
    seenText(seenAt),
    detail.enabled === false ? "turned off" : detail.overridden === true ? "overridden" : "",
  ],
]
const itemRow = ({ kind, name, value, detail, since, seenAt }: Item): ReadonlyArray<string> => [
  ...[kind, name, valueOf({ kind, value, there: true }), `since ${timeOf(since)}`],
  seenText(seenAt),
  typeof detail.path === "string" ? shown(detail.path) : "",
]
const hereText = (items: ReadonlyArray<Item>, isJson: boolean): string => {
  if (isJson) {
    return JSON.stringify({ inventoryVersion: 1, here: items }, null, 2)
  }
  if (items.length === 0) return "nothing is known yet"
  // Apart, or the long name of one would push the columns of all the rest to the right.
  const [clones, rest] = List(items).partition((i) => i.kind === REPO)
  const [setup, more] = rest.partition((i) => SETUP.includes(i.kind))
  const [sessions, most] = more.partition((i) => i.kind === SESSIONS)
  const [running, others] = most.partition((i) => i.kind === RUNNING)
  const newestFirst = sessions.sortBy((i) => -numberOf(i.detail.lastAt))
  return [
    ...[others.map(itemRow), running.map(runningRow), setup.map(setupRow)],
    ...[newestFirst.map(sessionsRow), clones.map(cloneRow)],
  ]
    .map((rows) => tableOf(rows.toArray()))
    .filter((table) => table !== "")
    .join("\n")
}
/** From this machine's own file. It writes nothing. */
const inventory = (places: Places, { isJson, isChanges, days, kind }: Asked, out: Out): number => {
  const from = days.map((d) => Date.now() - d * DAY_MS).getOrElse(() => 0)
  const isAsked = (of: { readonly kind: string }): boolean => kind.isNone() || kind.contains(of.kind)
  const text = isChanges
    ? readFacts(places).map((facts) =>
        changesText(
          facts.filter((f) => f.at >= from && isAsked(f)),
          isJson,
        ),
      )
    : readItems(places).map((items) => hereText(items.filter(isAsked), isJson))
  return text.fold(
    (e) => fails(1, e.message),
    (said) => {
      out(said)
      return 0
    },
  )
}

const agentText = ({ agent, count, oldestAt, folders, moreFolders }: AgentRunning): string =>
  [
    [agent, ...runningTexts(String(count), oldestAt)].join("  "),
    ...folders.map((folder) => `  ${folder}`),
    ...(moreFolders > 0 ? [`  and ${moreFolders} more folders`] : []),
  ].join("\n")
const runningText = ({ at, found }: RunningLook, isJson: boolean): string => {
  const agents = byAgent(found)
  if (isJson) {
    const running = agents.map(({ oldestAt, ...rest }) => ({ ...rest, oldestAt: oldestAt.orNull() }))
    return JSON.stringify({ runningVersion: 1, at, running }, null, 2)
  }
  return agents.length === 0 ? "no agent program runs" : agents.map(agentText).join("\n")
}
/** Looks for itself, so it needs no service, and is right at that moment. */
const running = async (isJson: boolean, processes: Partial<ProcessSource>, out: Out): Promise<number> => {
  const look = await lookAtRunning(Date.now(), () => true, new AbortController().signal, processes).look
  return look.fold(
    () => fails(1, "it could not be looked at"),
    (seen) => {
      const code = seen.why.fold(
        () => 0,
        (why) => fails(1, `not all could be looked at: ${why}`),
      )
      if (code === 0 || seen.found.length > 0) out(runningText(seen, isJson))
      return code
    },
  )
}

const SAYS: Readonly<Record<Who, string>> = {
  person: "a person asked last",
  program: "a program asked last",
  said: "the agent spoke last",
  call: "a tool was asked for last",
  result: "a tool ran last",
  stopped: "a person stopped it",
}
const sessionRow = (s: Session): ReadonlyArray<string> => [
  Option(s.lastAt).fold(() => "no time", timeOf),
  s.agent,
  Option(s.startedBy).fold(
    () => "",
    (by) => `by a ${by}`,
  ),
  s.asked === 1 ? "1 request" : `${s.asked} requests`,
  s.helpers === 0 ? "" : s.helpers === 1 ? "1 helper" : `${s.helpers} helpers`,
  Option(s.last).fold(
    () => (s.timesFrom === undefined ? "" : "a helper was active last"),
    (who) => SAYS[who],
  ),
  `${s.tokens.reduce((sum, t) => sum + t.output, 0)} tokens out`,
  s.id ?? "no id",
  [s.folder ?? "no folder", ...Option(s.branch).toArray()].map(shown).join(", "),
]
const sessionsText = ({ all, sessions: some }: Listed, isJson: boolean): string => {
  if (isJson) return JSON.stringify({ sessionsVersion: 1, all, sessions: some }, null, 2)
  if (some.length === 0) return "none is read yet"
  const table = tableOf(some.map(sessionRow))
  return all > some.length ? `${table}\n${some.length} of ${all}. --limit <number> shows more` : table
}
const shownSessions = (places: Places, isJson: boolean, limit: number, out: Out): number =>
  readSessions(places, limit).fold(
    (e) => fails(1, e.message),
    (listed) => {
      out(sessionsText(listed, isJson))
      return 0
    },
  )
/** By the projects that are in `local.json` now, so that the owner sees what a start would bring. */
const toldSessions = (places: Places, { projects, tellSessions }: Local, out: Out): number =>
  readTellable(places, projects).fold(
    (e) => fails(1, e.message),
    (told) => {
      if (!tellSessions) log.info("tellSessions is off in local.json, so the hub is told none of these")
      out(JSON.stringify({ toldVersion: 1, ...told }, null, 2))
      return 0
    },
  )
/** From this machine's own file. It opens no session, and writes nothing. */
const sessions = (places: Places, asked: { isJson: boolean; isTold: boolean; limit: number }, out: Out): number =>
  loadLocal(places).fold(
    (e) => fails(1, e.message),
    (local) => {
      if (!isIndexed(local))
        return fails(
          1,
          "no session is opened here: it needs sessionIndex in local.json, with inventory and agentSessions on",
        )
      return asked.isTold ? toldSessions(places, local, out) : shownSessions(places, asked.isJson, asked.limit, out)
    },
  )

const prints = (made: Either<Error, string>, hints: ReadonlyArray<string>, out: Out): number =>
  made.fold(
    (e) => fails(1, e.message),
    (text) => {
      out(text)
      hints.forEach((hint) => log.info(hint))
      return 0
    },
  )
const serviceUnit = (kind: UnitKind, node: string, places: Places, out: Out): number => {
  const launcher = launcherPath(places)
  const first = List.of(
    Option(existsSync(launcher) ? undefined : "the launcher is not there yet, so run this first: fleet-node install"),
    loadConfig(places).fold(
      () => Option("this machine has not joined a hub yet, so join first: fleet-node join <hub-url> <token>"),
      () => None<string>(),
    ),
    Option(existsSync(node) ? undefined : "there is no Node at that path on this machine"),
  )
    .flatMap((hint) => hint.toArray())
    .toArray()
  const made = unitText(kind, { node, launcher, state: places.state })
  return prints(made, first.concat(unitHints(kind, node, process.platform)), out)
}
const installThis = (places: Places, program: string, isCurrent: boolean, out: Out): number =>
  install(places, program, isCurrent).fold(
    (e) => fails(1, e.message),
    (lines) => {
      out(lines.join("\n"))
      return 0
    },
  )
/** Prints one file. It writes, installs and starts nothing. */
const units = (
  kind: UnitKind | "helper" | "sudoers",
  { isRoot, node }: { readonly isRoot: boolean; readonly node: string },
  places: Places,
  out: Out,
): number => {
  if (kind === "helper") return prints(Right(helperText()), HELPER_HINTS, out)
  if (kind === "sudoers") return prints(sudoersText(userInfo().username, isRoot), sudoersHints(isRoot), out)
  return serviceUnit(kind, node, places, out)
}

export const nodeCommand = async (
  argv: ReadonlyArray<string>,
  places: Places = placesIn(homedir()),
  /** The answer goes to stdout, and everything else to stderr. */
  out: Out = (text) => void process.stdout.write(`${text}\n`),
  /** The file that runs. Its package is what `install` copies. */
  program: string = String(process.argv[1]),
  /** Given only by tests. */
  processes: Partial<ProcessSource> = {},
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
        node: { type: "string" },
        "set-current": { type: "boolean" },
        json: { type: "boolean" },
        changes: { type: "boolean" },
        told: { type: "boolean" },
        since: { type: "string" },
        kind: { type: "string" },
        limit: { type: "string" },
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
    (values.root === true && values.sudoers !== true) ||
    (values.node !== undefined && values.systemd !== true && values.launchd !== true) ||
    (values["set-current"] === true && command !== "install") ||
    ((values.changes === true || values.kind !== undefined) && command !== "inventory") ||
    (values.json === true && !["inventory", "running", "sessions"].includes(String(command))) ||
    (values.limit !== undefined && (command !== "sessions" || values.told === true)) ||
    (values.told === true && command !== "sessions") ||
    (values.since !== undefined && values.changes !== true)
  if (isStray) return fails(2, `that is no command of this program\n${USAGE}`)
  if (command === "join") return joinHub(places, rest, Option(values.host), out)
  if (command === "run") return inOwnFolders(places, () => run(places))
  if (command === "install")
    return inOwnFolders(places, () =>
      Promise.resolve(installThis(places, program, values["set-current"] === true, out)),
    )
  if (command === "status") return status(places, out)
  if (command === "running") return running(values.json === true, processes, out)
  if (command === "sessions") {
    const limit = Option(values.limit).getOrElse(() => String(SHOWN_SESSIONS))
    if (!/^[1-9]\d{0,4}$/.test(limit)) return fails(2, "--limit needs a whole number from 1 to 99999")
    return sessions(places, { isJson: values.json === true, isTold: values.told === true, limit: Number(limit) }, out)
  }
  if (command === "inventory") {
    const isDays = values.since === undefined || /^[1-9]\d{0,4}$/.test(values.since)
    if (!isDays) return fails(2, "--since needs a whole number of days, from 1 to 99999")
    const asked = { isJson: values.json === true, isChanges: values.changes === true }
    return inventory(places, { ...asked, days: Option(values.since).map(Number), kind: Option(values.kind) }, out)
  }
  if (command === "units") {
    const node = Option(values.node).getOrElse(() => nodePath(process.argv0, process.execPath))
    if (!isAbsolute(node)) return fails(2, "--node needs the full path of Node")
    // Exactly one, however many kinds there come to be.
    const one = Option(kinds.length === 1 ? kinds.at(0) : undefined)
    return one.fold(
      () => fails(2, "units takes one of --systemd, --launchd, --helper and --sudoers"),
      (kind) => units(kind, { isRoot: values.root === true, node }, places, out),
    )
  }
  return fails(2, USAGE)
}
