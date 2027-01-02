/**
 * The node itself. It asks the hub, tells it what came of earlier orders, and does what this machine's policy allows. Nobody calls
 * it: every word between the two is in a request that starts here.
 */
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

import type { HostReading } from "fleet-collector"
import { type Either, Left, List, Map, None, Option, Ref, Set, Try, type Wire } from "functype"

import { aboutNode, PROGRAM_VERSION } from "./about"
import { append, type Approved, type AuditLine, claim, claims, dropOldClaims, isHeld, readAudit } from "./audit"
import { CLONE_LIMITS, type CloneLimits, lookForClones } from "./clones"
import { loadConfig, type NodeConfig } from "./config"
import {
  type Change,
  type Counts,
  idIn,
  isHigh,
  MOST_AT_ONCE,
  MOST_BODY_BYTES,
  type NodeInfo,
  type Order,
  orderIn,
  type OrderResult,
  OS_UPDATE_MOST_MS,
  RUN_COMMAND_MOST_MS,
  signedArgs,
  SYNC_VERSION,
  type SyncAnswer,
  syncAnswerIn,
} from "./contract"
import { dropDb } from "./database"
import { readItems, REPO } from "./facts"
import { because, type Places, replaceOwn } from "./files"
import { type Healing, type HealStatus, openHealing, rulesIn } from "./heal"
import type { Verb } from "./helper"
import { type History, noHistory, openHistory, WRITE_EVERY_MS } from "./history"
import { ask, LIMIT_MS } from "./hub"
import { type Keeper, noInventory, openInventory } from "./inventory"
import { type Ended, runJob } from "./job"
import { isIndexed, type Local, readLocal, type Switches, switchesOf, tellsSessions } from "./local"
import { log } from "./log"
import { loadOutbox, saveOutbox } from "./outbox"
import { askForSwitch, loadPointer, type Pointer } from "./pointer"
import { type Job, loadPolicy, mayDo, type Policy } from "./policy"
import { helperVersion, isUpdating, ROOT_TOOLS, rootFault, type RootTools, runRoot } from "./root"
import { lookAtRunning, type ProcessSource, RUNNING_LIMITS, type RunningLimits } from "./running"
import { openSessions, type Sessions, SESSIONS_DB } from "./session-db"
import { INDEX_LIMITS, type IndexLimits, type IndexState, lookIntoSessions, NO_INDEX } from "./session-index"
import type { SessionsToTell } from "./session-telling"
import type { LeftOut } from "./session-told"
import { lookAtSessions, SESSION_LIMITS, type SessionLimits } from "./sessions"
import { lookAtSetup, SETUP_LIMITS, type SetupLimits } from "./setup"
import { dropVersion, FETCH_MS, keepOnly, stage } from "./stage"
import { openTelling, TELLING_LIMITS, type TellingLimits } from "./telling"
import { homeNow, takeInventory } from "./tools"
import { forgetUpdate, noteUpdate, updateNoted } from "./updating"
import { compareVersions } from "./version"

export const SYNC_EVERY_MS = 10_000
const MOST_WHY = 200
export type Limits = {
  readonly updateMs: number
  /** What a command gets, also from the helper. */
  readonly commandMs: number
  /** How much later the node gives up on the helper, so that the helper is the one that ends a command. */
  readonly graceMs: number
  readonly rebootMs: number
  /** How long nothing starts once a restart was asked for. It comes after a minute, unless somebody calls it off. */
  readonly quietMs: number
  /** To get a new version of this program. */
  readonly fetchMs: number
  /** For the one request that says that a new version waits. */
  readonly stagedMs: number
  /** How often the history is written. */
  readonly historyMs: number
  /** How often it is looked at which tools the machine has. */
  readonly toolsMs: number
  /** When it is first looked at with no word from the hub. */
  readonly firstLookMs: number
  /** How often git clones are looked for, then what the agent programs have, then their sessions, and how much each look may take. */
  readonly clonesMs: number
  readonly clones: CloneLimits
  readonly setup: SetupLimits
  readonly sessions: SessionLimits
  /** How often it is noted which agent programs run, and how much one look may take. */
  readonly runningMs: number
  readonly running: RunningLimits
  /** How often the sessions are read, how soon again when there is more to read, and how much one look may take. */
  readonly indexMs: number
  readonly indexSoonMs: number
  readonly index: IndexLimits
} & TellingLimits
export const LIMITS: Limits = {
  ...{ updateMs: OS_UPDATE_MOST_MS, commandMs: RUN_COMMAND_MOST_MS, graceMs: 30_000 },
  ...{ rebootMs: 30_000, quietMs: 5 * 60_000, fetchMs: FETCH_MS, stagedMs: 10_000 },
  ...{ historyMs: WRITE_EVERY_MS, toolsMs: 6 * 60 * 60_000, firstLookMs: 60_000 },
  ...{ clonesMs: 60 * 60_000, clones: CLONE_LIMITS, setup: SETUP_LIMITS, sessions: SESSION_LIMITS },
  ...{ runningMs: 5 * 60_000, running: RUNNING_LIMITS },
  ...{ indexMs: 5 * 60_000, indexSoonMs: 60_000, index: INDEX_LIMITS },
  ...TELLING_LIMITS,
}

/** `noted` is true when the look came to its end, and `over` is there once nothing of it goes on. */
type Hourly = { readonly noted: Promise<boolean>; readonly over: Promise<void> }
/** Why no rule counts, or how each is doing. */
type HealNow = Wire<{ readonly off: string | null; readonly rules: ReadonlyArray<HealStatus> }>
export type NodeStatus = Wire<{
  readonly statusVersion: 1
  /** When the node last tried. */
  readonly at: number
  /** What went wrong with that, or null. */
  readonly why: string | null
  /** What the hub said of the reading, or null. */
  readonly reading: string | null
  /** Why the node takes no orders, or null when it does. */
  readonly ordersOff: string | null
  /** The samples that are kept, why none are added, and why the hub hasn't got them. Not there on trial, or from 0.1.0. */
  readonly heal?: HealNow
  /**
   * The changes that are kept of what the machine has, when the last was, why one is not kept, and why the hub is not told of them.
   * Not there in the same cases. 0.3.0 doesn't write the last.
   */
  readonly inventory?: {
    readonly kept: number
    readonly changedAt: number | null
    readonly off: string | null
    readonly notTold?: string | null
    /** How many things are here now. 0.3.0 doesn't write it either. */
    readonly here?: number
    /** How many of them are git clones, and why the last look for those could not finish. Nor this. */
    readonly clones?: { readonly here: number; readonly why: string | null }
    /** The same of what the agent programs are set up with. Nor this. */
    readonly agentSetup?: { readonly here: number; readonly why: string | null }
    /** How many sessions they have here in all, and the same. Nor this. */
    readonly agentSessions?: { readonly here: number; readonly why: string | null }
    /** How many of them ran at the last look, and the same. Nor this. */
    readonly agentRunning?: { readonly here: number; readonly why: string | null }
    /** Why the hub is not told how many there are of each. 0.4.0 doesn't write it. */
    readonly counts?: { readonly notTold: string | null }
  }
  readonly history?: { readonly kept: number; readonly off: string | null; readonly notTold: string | null }
  /**
   * How many files of sessions and their helpers there are, and how many of them were read. Of these: how many are helpers, how many
   * helpers have no session here, and in how many a reply is no longer known again. Then how many lines were passed over, and why the
   * last look could not finish. Not there unless the owner turned it on. 0.5.1 doesn't know it.
   */
  readonly sessionIndex?: {
    readonly files: number
    readonly indexed: number
    readonly helpers: number
    readonly alone: number
    readonly letGo: number
    readonly tooLong: number
    readonly broken: number
    readonly why: string | null
  }
  /**
   * What the hub has of the sessions: how many rows it kept, or null when it has not said so yet, how many wait, and how many projects
   * may be named. Then how many sessions have no row and why, and why the hub is not told of the others. Not there unless the owner
   * turned it on. 0.7.0 doesn't know it.
   */
  readonly sessionsTold?: {
    readonly kept: number | null
    readonly waiting: number
    readonly projects: number
    readonly noTime: number
    readonly sameId: number
    readonly odd: number
    readonly notTold: string | null
  }
  /**
   * The mark of the `local.json` that the node started with, and what of it is on, or null when that was no good. Not there on trial.
   * 0.6.0 doesn't write it.
   */
  readonly settings?: { readonly mark: string; readonly isOn: Switches | null }
}>
export const statusPath = (places: Places): string => join(places.state, "status.json")

export type NodeOptions = {
  readonly places: Places
  readonly read: (host: string) => Promise<HostReading>
  readonly now?: () => number
  readonly stop?: AbortSignal
  /** The number of the launcher that started this program, if one did. */
  readonly launcher?: Option<number>
  /** Tells the launcher that this program works. Called after each good sync while it is on trial. */
  readonly confirm?: () => void
  /** Ends this program, so that the launcher makes the switch. */
  readonly leave?: () => void
  /** Given only by tests, and so are the limits. */
  readonly tools?: RootTools
  readonly systemDirs?: ReadonlyArray<string>
  readonly processes?: Partial<ProcessSource>
  readonly limits?: Partial<Limits>
}
export type FleetNode = {
  /** One request, and what it brings. It does not wait for a job to end. */
  readonly sync: () => Promise<void>
  /**
   * Whether this program works: the hub took a sync of its own, and it takes orders. A node that syncs and takes no orders could
   * never be updated again. Whatever else must hold for that comes in here.
   */
  readonly isHealthy: () => boolean
  /** Tells the hub how the last update of this program ended, once. For when the launcher says that it has. */
  readonly settleUpdate: () => void
  /** Once nothing runs beside the syncs, nor anything that comes of it. */
  readonly idle: () => Promise<void>
  /** Ends a job that runs, and writes down what came of it. What belongs to root goes on. */
  readonly close: () => Promise<void>
}

/** The body to send, and which results are in it: the oldest first, and no more than fit. */
export const bodyFrom = (
  reading: Option<HostReading>,
  waiting: ReadonlyArray<OrderResult>,
  about: NodeInfo,
): { readonly body: string; readonly sent: ReadonlyArray<string> } => {
  const text = (results: ReadonlyArray<OrderResult>): string =>
    JSON.stringify({ syncVersion: SYNC_VERSION, node: about, reading: reading.orNull(), results })
  const some = waiting.slice(0, MOST_AT_ONCE)
  const fits = some.findLastIndex((_, i) => Buffer.byteLength(text(some.slice(0, i + 1))) < MOST_BODY_BYTES)
  const results = some.slice(0, fits + 1)
  return { body: text(results), sent: results.map((r) => r.id) }
}

/** Whether the hub should be asked again at once, and with which new reading. */
type Soon = { readonly isDue: boolean; readonly reading: Option<HostReading> }
const LATER: Soon = { isDue: false, reading: None() }
/** What the helper ends with when it had to end a command: by `timeout`, by SIGKILL or by SIGTERM. */
const CUT = [124, 137, 143]
/** What may still have come of an order that a node left behind. */
const LEFT = Map([
  ["run-job", ", and the job may have gone on"],
  ["run-command", ", and the command may have gone on"],
  ["run-command-root", ", and the command may have gone on"],
  ["reboot", ", and the machine may have restarted"],
])
export const openNode = ({
  places,
  read,
  now = Date.now,
  stop,
  launcher = None(),
  confirm = () => undefined,
  leave = () => undefined,
  tools = ROOT_TOOLS,
  systemDirs,
  processes = {},
  limits: given,
}: NodeOptions): FleetNode => {
  const limits = { ...LIMITS, ...given }
  const known = Ref(Set<string>([]))
  /** Taken by this very process, so they are not left behind. */
  const mine = Ref(Set<string>([]))
  const outbox = Ref(List<OrderResult>([]))
  const ordersOff = Ref(None<string>())
  /** The one thing at a time that this node does beside its readings, and how to stop it or to let go of it. */
  const running = Ref(None<{ readonly stop: () => void; readonly settled: Promise<void> }>())
  /** How to let go of an update that this process started. It is there until that is over, also past its time limit. */
  const ownUpdate = Ref(None<() => void>())
  /** One that an earlier run of the node started. */
  const leftUpdate = Ref(false)
  /** Until when nothing starts, because the machine is about to restart. By a clock that nobody can set. */
  const quietUntil = Ref(0)
  const isBusy = (): boolean =>
    running.get().isSome() || ownUpdate.get().isSome() || leftUpdate.get() || performance.now() < quietUntil.get()
  const badBefore = Ref(Set<string>([]))
  /** Whether another process of this node had an order when this one looked. */
  const othersHold = Ref(false)
  const isStopping = Ref(false)
  /** A new version waits, and this one is about to end. */
  const isLeaving = Ref(false)
  const wasHeard = Ref(false)
  const isHealthy = (): boolean => wasHeard.get() && ordersOff.get().isNone()

  /** Until the node is started again, by somebody who has seen why. */
  const turnOff = (why: string): void => {
    if (ordersOff.get().isSome()) return
    ordersOff.set(Option(why))
    log.error(`it takes no orders: ${why}`)
  }
  const write = (line: AuditLine): boolean =>
    append(places, line)
      .tapLeft((e) => turnOff(e.message))
      .isRight()
  const save = (): void =>
    void saveOutbox(places, outbox.get().toArray()).tapLeft((e) =>
      log.warn(`outbox.json can't be written: ${e.message}`),
    )
  const finish = (result: OrderResult): void => {
    // Also when it can't be written: the hub should still hear what happened.
    write({ event: "result", id: result.id, result, at: now() })
    outbox.set(outbox.get().add(result))
    save()
  }
  const settled = (id: string, state: "failed" | "refused", why: string): OrderResult => ({
    ...{ id, state, why: why.slice(0, MOST_WHY), exitCode: null, startedAt: null, endedAt: now(), tail: null },
  })

  const pointerNow = (): Option<Pointer> => loadPointer(places).toOption()
  /** None while this version may still be taken back: until then it does only what 0.1.0 does. */
  const history = Ref(None<History>())
  const inventory = Ref(None<Keeper>())
  const local = Ref(None<Local>())
  const startedWith = Ref(None<string>())
  const telling = openTelling(limits, (text) => log.warn(text))
  /** Ends a tool that is asked for its version just then. */
  const noMoreTools = new AbortController()
  const lookingAtTools = Ref(None<Promise<void>>())
  const nextTools = Ref(0)
  /** Until nothing of it goes on, also not a read that never ends. */
  const lookingHourly = Ref(None<Promise<void>>())
  const nextClones = Ref(0)
  const nextSetup = Ref(0)
  const nextSessions = Ref(0)
  const lookingAtRunning = Ref(None<Promise<void>>())
  const nextRunning = Ref(0)
  /** The index of the sessions, or why there is none. It is opened with the first look, and only when the owner turned it on. */
  const index = Ref(None<Either<Error, Sessions>>())
  const indexNow = Ref(None<IndexState>())
  /** What came of giving the rows for the hub their numbers, the last time, and whether it went well once since the start. */
  const numbered = Ref(None<Either<Error, LeftOut>>())
  const isNumbered = Ref(false)
  const lookingAtIndex = Ref(None<Promise<void>>())
  const nextIndex = Ref(0)
  /** The rules, or why there are none that count. */
  const healing = Ref(None<Either<Error, Healing>>())
  /** Runs one of a rule's jobs as the one thing that runs, so that an order that comes meanwhile waits its turn. */
  const runForRule = (job: Job, then: (ended: Ended) => void): void => {
    const { ended, stop: end } = runJob(job, now)
    const over = ended.then((how) => {
      running.set(None())
      withHealing(() => then(how))
    })
    running.set(Option({ stop: () => end("the node was stopped, and ended it"), settled: over }))
  }
  const startHealing = (): Either<Error, Healing> =>
    local
      .get()
      .toEither(new Error("local.json is no good"))
      .flatMap(({ heal }) => rulesIn(heal))
      .map((rules) =>
        openHealing({
          ...{ rules, now, clock: () => performance.now(), write, run: runForRule },
          audit: () => readAudit(places),
          policy: policyNow,
          mayStart: () => mayLook() && ordersOff.get().isNone(),
        }),
      )
      .tapLeft((e) => {
        if (local.get().isSome()) log.warn(`no rule of local.json counts: ${e.message}`)
      })
  /** Caught here, as with the history. */
  const withHealing = (use: (h: Healing) => void): void =>
    healing.get().forEach((made) =>
      made.forEach((h) =>
        Try(() => use(h)).fold(
          (e) => {
            const why = `they broke (${because(e).message})`
            healing.set(Option(Left(new Error(why))))
            log.warn(`no rule of local.json counts until the next start: ${why}`)
          },
          () => undefined,
        ),
      ),
    )
  const healNow = (): Option<HealNow> =>
    healing.get().flatMap((made) =>
      made
        .flatMap((h) => Try(() => h.states()).toEither((e) => new Error(`they broke (${because(e).message})`)))
        .fold<Option<HealNow>>(
          (e) => Option({ off: e.message, rules: [] }),
          (rules) => Option({ off: null, rules }),
        ),
    )
  const mayLook = (): boolean => !isBusy() && !isStopping.get() && !isLeaving.get()
  /** Beside the syncs, and never while something runs. What is cut short is done again after the next sync. */
  const lookAtTools = (): void => {
    if (lookingAtTools.get().isSome() || performance.now() < nextTools.get() || !mayLook()) return
    const isOn = local.get().exists((l) => l.tools)
    const more = local.get().fold(
      () => [],
      (l) => l.toolDirs,
    )
    const look = takeInventory(now(), isOn, mayLook, noMoreTools.signal, { more, system: systemDirs }).then(
      (found) => {
        found.forEach((has) => {
          nextTools.set(performance.now() + limits.toolsMs)
          telling.has(has.inventory)
          withInventory((i) => i.saw(has))
        })
        lookingAtTools.set(None())
      },
      (e: unknown) => {
        nextTools.set(performance.now() + limits.toolsMs)
        log.warn(`it can't be told which tools are here: ${because(e as Error).message}`)
        lookingAtTools.set(None())
      },
    )
    lookingAtTools.set(Option(look))
  }
  const broke = (e: Error): void => {
    const why = `it broke (${because(e).message})`
    history.set(Option(noHistory(why)))
    log.warn(`no history is kept until the next start: ${why}`)
  }
  /** Caught here, whatever comes of it: a history is never worth a sync, an order or a stop. A fault turns it off. */
  const withHistory = (use: (h: History) => void): void =>
    history.get().forEach((h) => Try(() => use(h)).fold(broke, () => undefined))
  /** Apart from the history, so that a fault in one of them costs nothing of the other. */
  const withInventory = (use: (i: Keeper) => void): void =>
    inventory.get().forEach((i) =>
      Try(() => use(i)).fold(
        (e) => {
          const why = `it broke (${because(e).message})`
          inventory.set(Option(noInventory(why)))
          log.warn(`no inventory is kept until the next start: ${why}`)
        },
        () => undefined,
      ),
    )
  /** None after a fault, so that the samples and the rest are told all the same. */
  const changesToTell = (): Option<ReadonlyArray<Change>> => {
    const found = Ref(None<ReadonlyArray<Change>>())
    withInventory((i) => found.set(i.toTell(local.get().exists((l) => l.tools))))
    return found.get()
  }
  /** The same for how many there are of what it is not told by name. */
  const countsToTell = (): Option<Counts> => {
    const found = Ref(None<Counts>())
    local
      .get()
      .filter((l) => l.counts)
      .forEach((l) => withInventory((i) => found.set(i.toCount(l, now()))))
    return found.get()
  }
  const openedIndex = (): Option<Sessions> => index.get().flatMap((made) => made.toOption())
  /** Only after a whole look since the start, or a row could still have the name of a project that is no longer listed. */
  const sessionsToTell = (): Option<SessionsToTell> => openedIndex().filter(() => isNumbered.get())
  const numberSessions = (store: Sessions): void =>
    local
      .get()
      .filter((l) => tellsSessions(l) && !isStopping.get())
      .forEach(({ projects }) => {
        const made = store
          .number(projects)
          .tapLeft((e) => log.warn(`the sessions have no new rows for the hub: ${e.message}`))
        numbered.set(Option(made))
        if (made.isRight()) isNumbered.set(true)
      })
  /** Nothing unless it is on. */
  const sessionsTold = (): Pick<NodeStatus, "sessionsTold"> =>
    local
      .get()
      .filter(tellsSessions)
      .fold(
        () => ({}),
        ({ projects }) => {
          const upTo = openedIndex().flatMap((store) => telling.sessionsUpTo(store.epoch))
          const { kept, waiting } = openedIndex()
            .flatMap((store) => Try(() => store.countTold(upTo.getOrElse(() => 0))).toOption())
            .getOrElse(() => ({ kept: 0, waiting: 0 }))
          const leftOut = numbered
            .get()
            .flatMap((made) => made.toOption())
            .getOrElse(() => ({ noTime: 0, sameId: 0, odd: 0 }))
          const notTold = index
            .get()
            .flatMap((made) => made.swap().toOption())
            .orElse(() => numbered.get().flatMap((made) => made.swap().toOption()))
            .map((e) => e.message)
            .orElse(() => Option(isNumbered.get() ? undefined : "not all of them are read yet since the start"))
            .orElse(telling.sessionsFault)
          const count = { kept: upTo.map(() => kept).orNull(), waiting, projects: projects.length }
          return { sessionsTold: { ...count, ...leftOut, notTold: notTold.orNull() } }
        },
      )
  const beganAt = performance.now()
  /** What the machine has is true without a hub too, so a hub that is away delays the look and doesn't keep it off. */
  const lookAnyway = (): void => {
    if (history.get().isSome() && performance.now() - beganAt >= limits.firstLookMs) lookAtTools()
  }
  const lookForClonesNow = ({ repoDirs, repoDirFaults }: Local): Hourly => {
    const { look, over } = lookForClones(now(), repoDirs, mayLook, noMoreTools.signal, { limits: limits.clones })
    const noted = look.then((seen) => {
      seen.forEach((found) => withInventory((i) => i.sawClones(found, repoDirs, repoDirFaults.length === 0)))
      return seen.isSome()
    })
    return { noted, over }
  }
  const lookAtSetupNow = ({ agentSetup }: Local): Hourly => {
    if (!agentSetup) return NOTHING
    const { look, over } = lookAtSetup(now(), homeNow(), mayLook, noMoreTools.signal, { limits: limits.setup })
    const noted = look.then((seen) => {
      seen.forEach((found) => withInventory((i) => i.sawSetup(found)))
      return seen.isSome()
    })
    return { noted, over }
  }
  const lookAtSessionsNow = ({ agentSessions }: Local): Hourly => {
    if (!agentSessions) return NOTHING
    const { look, over } = lookAtSessions(now(), homeNow(), mayLook, noMoreTools.signal, { limits: limits.sessions })
    const noted = look.then((seen) => {
      seen.forEach((found) => withInventory((i) => i.sawSessions(found)))
      return seen.isSome()
    })
    return { noted, over }
  }
  const NOTHING: Hourly = { noted: Promise.resolve(true), over: Promise.resolve() }
  /** Does it when its time has come. One that was put off is done again soon. A fault in it is said, and is no reason for that. */
  const whenDue = (what: string, next: Ref<number>, everyMs: number, begin: () => Hourly): Hourly => {
    if (performance.now() < next.get()) return NOTHING
    const failed = (e: Error): boolean => {
      log.warn(`${what} can't be looked at: ${because(e).message}`)
      return true
    }
    const { noted, over } = Try(begin).fold<Hourly>(
      (e) => ({ noted: Promise.resolve(failed(e)), over: Promise.resolve() }),
      (begun) => begun,
    )
    return {
      noted: noted
        .catch((e: unknown) => failed(e as Error))
        .then((isDone) => {
          if (isDone) next.set(performance.now() + everyMs)
          return isDone
        }),
      over: over.catch(() => undefined),
    }
  }
  const onceAnHour = (what: string, next: Ref<number>, begin: () => Hourly): Hourly =>
    whenDue(what, next, limits.clonesMs, begin)
  /** Where it only reads, a job that runs is no reason to wait. */
  const mayLookAtRunning = (): boolean =>
    (processes.platform ?? process.platform) === "linux" ? !isStopping.get() && !isLeaving.get() : mayLook()
  const lookAtRunningNow = (): Hourly => {
    const { look, over } = lookAtRunning(now(), mayLookAtRunning, noMoreTools.signal, {
      ...{ ...processes, limits: limits.running },
    })
    const noted = look.then((seen) => {
      seen.forEach((found) => withInventory((i) => i.sawRunning(found)))
      return seen.isSome()
    })
    return { noted, over }
  }
  /** Which agent programs run now. Beside the other looks, since it is short. A hub hears only how many. */
  const noteRunning = (): void => {
    if (performance.now() - beganAt < limits.firstLookMs) return
    if (lookingAtRunning.get().isSome() || !mayLookAtRunning()) return
    if (!local.get().exists((l) => l.inventory && l.agentRunning)) return
    const { noted, over } = whenDue("the running agent programs", nextRunning, limits.runningMs, lookAtRunningNow)
    lookingAtRunning.set(Option(noted.then(() => undefined)))
    void Promise.all([noted, over]).then(() => lookingAtRunning.set(None()))
  }
  const openIndex = (): Either<Error, Sessions> => {
    const made = index
      .get()
      .getOrElse(() =>
        openSessions(places, (text) => log.warn(text)).tapLeft((e) =>
          log.warn(`no session is read until the next start: ${e.message}`),
        ),
      )
    index.set(Option(made))
    return made
  }
  const readSessionsNow = (store: Sessions): Hourly => {
    const clones = readItems(places)
      .toOption()
      .map((items) => items.filter((i) => i.kind === REPO).map((i) => i.name))
    const { look, over } = lookIntoSessions({
      ...{ at: now(), home: homeNow(), store, clones, mayGoOn: mayLook, stop: noMoreTools.signal },
      limits: limits.index,
    })
    const noted = look.then((seen) => {
      // What it read before something else began is kept, and counts.
      const why = Option("something else began, so it goes on after that")
      indexNow.set(seen.orElse(() => indexNow.get().map((before) => ({ ...before, ...store.count(), why }))))
      // While there is more to read, the numbers of a session can be too low.
      seen.filter((s) => !s.isMore).forEach(() => numberSessions(store))
      return seen.isSome()
    })
    return { noted, over }
  }
  /** Reads the sessions, only when the owner turned that on. Beside the other looks, since it can take many turns. A hub hears of it only with `tellSessions` on. */
  const noteSessions = (): void => {
    if (performance.now() - beganAt < limits.firstLookMs) return
    if (lookingAtIndex.get().isSome() || !mayLook() || !local.get().exists(isIndexed)) return
    openIndex().fold(
      (e) => indexNow.set(Option({ ...NO_INDEX, why: Option(e.message) })),
      (store) => {
        const { noted, over } = whenDue("the sessions", nextIndex, limits.indexMs, () => readSessionsNow(store))
        const begun = noted.then(() => {
          const soon = performance.now() + limits.indexSoonMs
          if (indexNow.get().exists((s) => s.isMore)) nextIndex.set(Math.min(nextIndex.get(), soon))
        })
        lookingAtIndex.set(Option(begun))
        void Promise.all([begun, over]).then(() => lookingAtIndex.set(None()))
      },
    )
  }
  /**
   * The same for git clones, then for what the agent programs are set up with, and then for their sessions. A hub hears only how many
   * there are of each. With no folder named, the first only takes out the clones of before.
   */
  const lookHourly = (): void => {
    // On trial `local` is not read yet, so there is nothing to look for.
    if (performance.now() - beganAt < limits.firstLookMs) return
    const isDue = performance.now() >= Math.min(nextClones.get(), nextSetup.get(), nextSessions.get())
    if (lookingHourly.get().isSome() || !isDue || !mayLook()) return
    local
      .get()
      .filter((l) => l.inventory)
      .forEach((l) => {
        const clones = onceAnHour("git clones", nextClones, () => lookForClonesNow(l))
        const setup = clones.noted.then(() =>
          onceAnHour("what the agent programs have", nextSetup, () => lookAtSetupNow(l)),
        )
        const sessions = setup
          .then((s) => s.noted)
          .then(() => onceAnHour("the sessions of the agent programs", nextSessions, () => lookAtSessionsNow(l)))
        const noted = sessions.then((s) => s.noted).then(() => undefined)
        lookingHourly.set(Option(noted))
        void Promise.all([noted, clones.over, setup.then((s) => s.over), sessions.then((s) => s.over)]).then(() =>
          lookingHourly.set(None()),
        )
      })
  }
  /** After a good sync. Nothing waits for it. */
  const tellMore = (config: NodeConfig): void =>
    withHistory((h) => {
      if (isStopping.get() || isLeaving.get()) return
      lookAtTools()
      // One that was not checked yet is not told, because nobody knows yet how it is doing.
      healNow().forEach(({ rules }) =>
        telling.heals(
          rules
            .filter((r) => r.checkedAt !== null || r.state === "off")
            .map(({ name, state, failures, ranToday, lastRanAt }) => ({ name, state, failures, ranToday, lastRanAt })),
        ),
      )
      telling.go(config, h, { changes: changesToTell, counts: countsToTell, sessions: sessionsToTell })
    })
  /** With no launcher there is nothing to be taken back to. With one, an `update.json` that can't be read says nothing. */
  const isOnTrial = (): boolean =>
    loadPointer(places).fold(
      () => launcher.isSome(),
      ({ trial }) => trial.exists((t) => t.version === PROGRAM_VERSION),
    )
  const startHistory = (): History => {
    const { mark, local: read } = readLocal(places)
    startedWith.set(Option(mark))
    local.set(read.toOption())
    return read.fold(
      (e) => {
        log.warn(e.message)
        return noHistory(e.message)
      },
      (l) =>
        l.history
          ? openHistory(places, limits.historyMs, (text) => log.warn(text))
          : noHistory("local.json turns it off"),
    )
  }
  const startInventory = (): Keeper =>
    local.get().fold(
      () => noInventory("local.json is no good"),
      (l) => (l.inventory ? openInventory(places, (text) => log.warn(text)) : noInventory("local.json turns it off")),
    )
  const goFurther = (): void => {
    if (history.get().isSome() || isOnTrial()) return
    Try(() => history.set(Option(startHistory()))).fold(broke, () => undefined)
    inventory.set(Option(Try(startInventory).getOrElse(() => noInventory("it could not be started"))))
    withInventory((i) => i.runs(PROGRAM_VERSION, now()))
    if (local.get().exists((l) => !l.agentSetup)) withInventory((i) => i.forgetSetup())
    if (local.get().exists((l) => !l.agentSessions)) withInventory((i) => i.forgetSessions())
    if (local.get().exists((l) => !l.agentRunning)) withInventory((i) => i.forgetRunning())
    // Nothing that was read from a session stays when its owner no longer wants it.
    if (local.get().exists((l) => !isIndexed(l)))
      dropDb(places, SESSIONS_DB).tapLeft((e) => log.warn(`${SESSIONS_DB} can't be taken away: ${e.message}`))
    healing.set(
      Option(
        Try(startHealing).fold<Either<Error, Healing>>(
          () => Left(new Error("they could not be started")),
          (made) => made,
        ),
      ),
    )
  }
  /** The last update that this run knows to be told, so that the log is not read through after every sync. */
  const lastSettled = Ref(None<string>())
  /** What `update.json` says of the last update, when the hub was not told yet. Only the version that ends up running gets here. */
  const settleUpdate = (): void =>
    pointerNow().forEach(({ current, previous, pending, trial, last }) => {
      last
        .filter(({ id }) => !lastSettled.getAndSet(Option(id)).contains(id) && !isTold(id))
        .forEach(({ id, version, outcome, why, at }) => {
          const startedAt = readAudit(places)
            .toOption()
            .flatMap((lines) => Option(lines.find((l) => l.event === "taken" && l.id === id)))
            .map((l) => l.at)
            .getOrElse(() => at)
          known.set(known.get().add(id))
          // One that waits or is on trial too: the next update can be under way before this one is told.
          const kept = List.of(PROGRAM_VERSION, current)
            .concat(previous.toList())
            .concat(pending.map((c) => c.version).toList())
            .concat(trial.map((c) => c.version).toList())
          if (outcome === "done") keepOnly(places, kept.toArray())
          else if (!kept.contains(version)) dropVersion(places, version)
          finish(
            outcome === "done"
              ? { ...{ id, state: "done", why: null, exitCode: null, startedAt }, endedAt: now(), tail: null }
              : settled(id, "failed", `rolled back: ${why.getOrElse(() => "no reason was given")}`),
          )
        })
    })
  /** What was taken and never settled, by a process that is gone. It never runs again, and the hub is told. */
  const settleLeft = (): void =>
    readAudit(places).fold(
      (e) => turnOff(e.message),
      (lines) => {
        const taken = lines.flatMap((l) => (l.event === "taken" ? [l] : []))
        const done = Set(lines.flatMap((l) => (l.event === "result" ? [l.id] : [])))
        const seen = Set(taken.map((l) => l.id)).union(Set(claims(places)))
        known.set(known.get().union(seen).union(done))
        const update = updateNoted(places).flatMap((u) => u.id)
        // An update is told of when it has ended, and not before. One of this program is told of by the version that ends up running.
        const own = pointerNow()
        const later = Set(
          update
            .toArray()
            .concat(own.flatMap((p) => p.pending.map((c) => c.id)).toArray())
            .concat(own.flatMap((p) => p.trial.map((c) => c.id)).toArray())
            .concat(own.flatMap((p) => p.last.map((c) => c.id)).toArray()),
        )
        const open = seen.toArray().filter((id) => !done.has(id) && !mine.get().has(id) && !later.has(id))
        // Looked at once each, since one can end meanwhile and would then be neither, or both.
        const [held, left] = List(open).partition((id) => isHeld(places, id, now()))
        othersHold.set(!held.isEmpty)
        left.forEach((id) =>
          finish(
            settled(
              id,
              "failed",
              Option(taken.find((l) => l.id === id)).fold(
                () => "the node stopped before it ran",
                (l) => `the node stopped while it ran${LEFT.get(l.action).getOrElse(() => "")}`,
              ),
            ),
          ),
        )
      },
    )
  const start = (): void => {
    readAudit(places)
      .flatMap(() => append(places, { event: "started", at: now() }))
      .flatMap(() => loadOutbox(places, now()))
      .fold(
        (e) => turnOff(e.message),
        (results) => {
          outbox.set(List(results))
          settleUpdate()
          settleLeft()
        },
      )
    dropOldClaims(places, now())
  }

  /** Whether this process is the one that may go on with it. */
  const takes = (id: string): boolean => {
    const isMine = claim(places, id)
      .tapLeft((e) => turnOff(e.message))
      .getOrElse(() => false)
    known.set(known.get().add(id))
    if (isMine) mine.set(mine.get().add(id))
    return isMine
  }
  const refuse = (id: string, why: string): void => {
    if (takes(id)) finish(settled(id, "refused", why))
  }
  const refresh = async (order: Order, host: string): Promise<Soon> => {
    if (!begins(order, None())) return LATER
    const startedAt = now()
    const reading = await readingOf(host)
    finish(
      reading.fold<OrderResult>(
        () => settled(order.id, "failed", "a reading could not be taken"),
        () => ({ id: order.id, state: "done", why: null, exitCode: null, startedAt, endedAt: now(), tail: null }),
      ),
    )
    return { isDue: reading.isSome(), reading }
  }
  /** Whether it may go on: it is this process's, and it is written down. */
  const begins = (order: Order, job: Option<string>): boolean => {
    const more: Partial<Approved> = isHigh(order.action) && "approval" in order ? { approval: order.approval } : {}
    const args = order.action === "refresh-reading" || order.action === "run-job" ? {} : signedArgs(order)
    return (
      takes(order.id) &&
      write({ event: "taken", id: order.id, action: order.action, job: job.orNull(), ...more, ...args, at: now() })
    )
  }
  /** Goes on beside the syncs. */
  const watch = (id: string, ended: Promise<Ended>, end: () => void): void => {
    const settledNow = ended.then((result) => {
      finish({ id, ...result })
      running.set(None())
    })
    running.set(Option({ stop: end, settled: settledNow }))
  }
  const run = (order: Order, name: Option<string>, job: Job): void => {
    if (!begins(order, name)) return
    const { ended, stop: end } = runJob(job, now)
    watch(order.id, ended, () => end("the node was stopped, and ended it"))
  }
  const update = (order: Order): void => {
    if (!begins(order, None())) return
    // Before it starts, or a node that starts after a crash would not know of it.
    const noted = noteUpdate(places, order.id, None())
    if (noted.isLeft()) {
      finish(settled(order.id, "failed", `os-update.json can't be written: ${noted.value.message}`))
      return
    }
    const late = `still running after ${Math.round(limits.updateMs / 60_000)} minutes`
    const { pid, ended, gone, letGo } = runRoot(
      { verb: "os-update", input: "", limitMs: limits.updateMs, late },
      tools,
      now,
    )
    void noteUpdate(places, order.id, pid).tapLeft((e) => log.warn(`os-update.json can't be written: ${e.message}`))
    // With no word to the hub: the node tells it when it has started again and the update is over.
    ownUpdate.set(Option(() => letGo(None())))
    void ended.then((result) => finish({ id: order.id, ...result }))
    void Promise.all([gone, ended]).then(() => {
      forgetUpdate(places)
      ownUpdate.set(None())
    })
  }
  const asRoot = (order: Order, text: string): void => {
    if (!begins(order, None())) return
    const late = "it was not over in time, and may go on"
    const limitMs = limits.commandMs + limits.graceMs
    const { ended, letGo } = runRoot({ verb: "run-root", input: text, limitMs, late }, tools, now)
    const began = performance.now()
    const told = ended.then((r) => {
      const isCut = Option(r.exitCode).exists((c) => CUT.includes(c)) && performance.now() - began >= limits.commandMs
      return isCut ? { ...r, why: `it ran past its ${limits.commandMs / 1000} seconds, and was ended` } : r
    })
    watch(order.id, told, () => letGo(Option("the node was stopped, and the command may have gone on")))
  }
  const reboot = async (order: Order): Promise<Soon> => {
    if (!begins(order, None())) return LATER
    const late = "the restart was not confirmed in time, and may still come"
    quietUntil.set(performance.now() + limits.quietMs)
    const { ended } = runRoot({ verb: "reboot", input: "", limitMs: limits.rebootMs, late }, tools, now)
    const result = await ended
    // With an exit code, it is known that no restart will come.
    if (Option(result.exitCode).exists((c) => c !== 0)) quietUntil.set(0)
    finish({ id: order.id, ...result })
    // The hub should hear of it while there is time.
    return { isDue: true, reading: None() }
  }
  /** Why this program can't be changed to that version, if it can't. */
  const updateFault = (version: string): Option<string> => {
    if (launcher.isNone()) return Option("no launcher started this program, so nothing could make the switch")
    if (compareVersions(version, PROGRAM_VERSION) <= 0)
      return Option(`it runs ${PROGRAM_VERSION}, and only a newer version is taken`)
    return loadPointer(places).fold(
      (e) => Option(e.message),
      ({ pending, trial }) =>
        pending
          .map((p) => p.version)
          .orElse(() => trial.map((t) => t.version))
          .map((v) => `an update to ${v} is under way`),
    )
  }
  /** Goes on beside the syncs. When the new version is in its folder, this program tells the hub so, and ends. */
  const updateSelf = (order: Order & { readonly action: "update-node" }, number: number): void => {
    if (!begins(order, None())) return
    const { id, args } = order
    const cut = new AbortController()
    const staged = stage({ places, args, launcher: number, stop: cut.signal, fetchMs: limits.fetchMs })
    const over = staged.then(async (made) => {
      // From here on no order is taken, or it would be cut off by the switch.
      isLeaving.set(true)
      const asked = made.flatMap(() => askForSwitch(places, { version: args.version, id }))
      if (asked.isLeft()) {
        isLeaving.set(false)
        const why = cut.signal.aborted ? "the node was stopped before the new version was ready" : asked.value.message
        finish(settled(id, "failed", why))
        running.set(None())
        return
      }
      log.info(`fleet-node ${args.version} is ready, and this one ends for the switch`)
      await tellStaged()
      leave()
    })
    running.set(Option({ stop: () => cut.abort(), settled: over }))
  }
  /** One try. The switch doesn't wait for a hub that is away. */
  const tellStaged = (): Promise<void> =>
    loadConfig(places).foldAsync(
      () => Promise.resolve(),
      async (config) => exchange(config, await readingOf(config.host), limits.stagedMs),
    )
  /** What needs a person's approval. The contract let no order through without it. */
  const approved = async (order: Extract<Order, { readonly approval: unknown }>): Promise<Soon> => {
    if (order.action === "run-command") {
      const { text } = order.args
      const job = {
        program: "/bin/sh",
        args: List.of("-c", text).toArray(),
        cwd: homedir(),
        timeoutSec: limits.commandMs / 1000,
      }
      run(order, None(), job)
      return LATER
    }
    if (order.action === "update-node") {
      updateFault(order.args.version).fold(
        () => launcher.forEach((number) => updateSelf(order, number)),
        (why) => refuse(order.id, why),
      )
      return LATER
    }
    const verb: Verb = order.action === "run-command-root" ? "run-root" : order.action
    const fault = await rootFault(verb, tools)
    // The node can have been stopped while sudo was asked.
    if (!mayGoOn(order.id)) return LATER
    if (fault.isSome()) {
      fault.forEach((why) => refuse(order.id, why))
      return LATER
    }
    if (order.action === "reboot") return reboot(order)
    if (order.action === "os-update") update(order)
    else asRoot(order, order.args.text)
    return LATER
  }
  /** An update that an earlier run of the node started. Nothing else begins before it is over. */
  const lookAfterUpdate = async (): Promise<void> => {
    if (ownUpdate.get().isSome()) return
    const noted = updateNoted(places)
    const isOn = await noted.foldAsync(
      () => Promise.resolve(false),
      ({ pid }) => isUpdating(pid, tools),
    )
    leftUpdate.set(isOn)
    if (isOn) return
    // Another process that started it, and still runs, tells of it itself.
    if (noted.flatMap((u) => u.id).exists((i) => isHeld(places, i, now()))) return
    noted.forEach(({ id }) => {
      id.filter((i) => !isTold(i)).forEach((i) =>
        finish(settled(i, "failed", "the node was started again during the update, so how it ended is not known")),
      )
      forgetUpdate(places)
    })
  }
  const isTold = (id: string): boolean =>
    readAudit(places).fold(
      // Then it can't be told from here either.
      () => true,
      (lines) => lines.some((l) => l.event === "result" && l.id === id),
    )
  const unknownBefore = Ref("")
  /** Told once, and again when the file names others. */
  const noteUnknown = (unknown: ReadonlyArray<string>): void => {
    const names = unknown.join(", ")
    if (unknownBefore.getAndSet(names) !== names && names !== "")
      log.warn(`policy.json has actions that this version doesn't know, and they are ignored: ${names}`)
  }
  const policyNow = (): Either<Error, Policy> =>
    loadPolicy(places).map((policy) => {
      noteUnknown(policy.unknown)
      return policy
    })
  const obey = async (order: Order, host: string): Promise<Soon> => {
    // Left as it is, with no line: the hub sends it again, and it gets all its checks when its turn comes.
    if (order.action !== "refresh-reading" && isBusy()) return LATER
    const may = mayDo(order, host, now(), policyNow())
    if (may.isLeft()) {
      refuse(order.id, may.value.message)
      return LATER
    }
    if (order.action === "refresh-reading") return refresh(order, host)
    if (order.action !== "run-job") return approved(order)
    may.forEach((job) => job.forEach((j) => run(order, Option(order.args.job), j)))
    return LATER
  }

  /** The hub sends it again each time, so it is written down only when the last answer did not have it. */
  const noteBad = (bad: ReadonlyArray<unknown>): void => {
    const marked = bad.map((v) => [createHash("sha256").update(JSON.stringify(v)).digest("hex"), v] as const)
    marked
      .filter(([mark]) => !badBefore.get().has(mark))
      .forEach(([, v]) => {
        const why = orderIn(v).fold(
          (e) => e.message,
          () => "",
        )
        write({ event: "bad-order", why, at: now() })
      })
    badBefore.set(Set(marked.map(([mark]) => mark)))
  }
  const handle = async (given: SyncAnswer["orders"], host: string): Promise<Soon> => {
    if (ordersOff.get().isSome()) return LATER
    noteBad(given.filter((v) => idIn(v).isNone()))
    const fresh = given
      .filter((v) => idIn(v).exists((id) => !known.get().has(id)))
      .map((v) => [idIn(v), orderIn(v)] as const)
    fresh.forEach(([id, read]) =>
      read.tapLeft((e) => id.filter(mayGoOn).forEach((bad) => refuse(bad, `it is not a good order: ${e.message}`))),
    )
    const orders = fresh.flatMap(([, read]) => read.toOption().toArray()).toSorted((a, b) => a.issuedAt - b.issuedAt)
    return orders.reduce<Promise<Soon>>(async (before, order) => {
      const so = await before
      if (!mayGoOn(order.id)) return so
      const more = await obey(order, host)
      return { isDue: so.isDue || more.isDue, reading: more.reading.orElse(() => so.reading) }
    }, Promise.resolve(LATER))
  }
  const mayGoOn = (id: string): boolean =>
    ordersOff.get().isNone() && !isStopping.get() && !isLeaving.get() && !known.get().has(id)

  const readingOf = (host: string): Promise<Option<HostReading>> =>
    read(host).then(
      (r) => {
        withHistory((h) => h.take(r))
        return Option(r)
      },
      () => None(),
    )
  /** What the last request came to, for `fleet-node status`. It is told once, when it changes. */
  const lastWhy = Ref(Option("nothing was asked yet"))
  const note = (why: Option<string>, reading: Option<string>): void => {
    const status: NodeStatus = {
      ...{ statusVersion: 1, at: now(), why: why.orNull(), reading: reading.orNull() },
      ordersOff: ordersOff.get().orNull(),
      ...history
        .get()
        .flatMap((h) => Try(() => h.state()).toOption())
        .fold(
          () => ({}),
          ({ kept, off }) => ({ history: { kept, off: off.orNull(), notTold: telling.fault().orNull() } }),
        ),
      ...inventory
        .get()
        .flatMap((i) => Try(() => i.state()).toOption())
        .fold(
          () => ({}),
          ({
            kept,
            changedAt,
            here,
            clones,
            clonesFault,
            setup,
            setupFault,
            sessions,
            sessionsFault,
            running: agentsRunning,
            runningFault,
            off,
            notTold,
            countsNotTold,
          }) => ({
            inventory: {
              kept,
              changedAt: changedAt.orNull(),
              here,
              clones: { here: clones, why: clonesFault.orNull() },
              agentSetup: { here: setup, why: setupFault.orNull() },
              agentSessions: { here: sessions, why: sessionsFault.orNull() },
              agentRunning: { here: agentsRunning, why: runningFault.orNull() },
              counts: {
                notTold: local
                  .get()
                  .filter((l) => !l.counts)
                  .map(() => "local.json turns it off")
                  .orElse(() => countsNotTold)
                  .orElse(telling.countsFault)
                  .orNull(),
              },
              off: off.orNull(),
              notTold: notTold.orElse(telling.changesFault).orNull(),
            },
          }),
        ),
      ...healNow().fold(
        () => ({}),
        (heal) => ({ heal }),
      ),
      ...indexNow.get().fold(
        () => ({}),
        ({ isMore: _, why: notAll, ...read }) => ({ sessionIndex: { ...read, why: notAll.orNull() } }),
      ),
      ...sessionsTold(),
      ...startedWith.get().fold(
        () => ({}),
        (mark) => ({ settings: { mark, isOn: local.get().map(switchesOf).orNull() } }),
      ),
    }
    void replaceOwn(statusPath(places), status, false).tapLeft((e) =>
      log.warn(`status.json can't be written: ${e.message}`),
    )
    if (lastWhy.getAndSet(why).orNull() !== why.orNull()) log.info(why.getOrElse(() => "the hub answers"))
  }
  const exchange = async (
    { hub, host, credential }: NodeConfig,
    reading: Option<HostReading>,
    limitMs = LIMIT_MS,
  ): Promise<void> => {
    const { body, sent } = bodyFrom(reading, outbox.get().toArray(), aboutNode(places, helperVersion(tools), launcher))
    const said = await ask({ hub, path: "v1/sync", body, credential: Option(credential), stop, limitMs })
    const answer: Either<Error, SyncAnswer> = said.flatMap((v) =>
      syncAnswerIn(v).mapLeft((e) => new Error(`the hub's answer is no good: ${e.message}`)),
    )
    if (answer.isLeft()) {
      // A stop cuts the request off, and that is nobody's fault.
      if (!isStopping.get()) note(Option(answer.value.message), None())
      return
    }
    const { value } = answer
    if (sent.length > 0) {
      outbox.set(outbox.get().filter((r) => !sent.includes(r.id)))
      save()
    }
    // The launcher's word can be lost. Before any order, since a new update would put its files where the old ones are taken away.
    settleUpdate()
    const asked = await handle(value.orders, host)
    wasHeard.set(true)
    note(None(), Option(value.reading))
    tellMore({ hub, host, credential })
    if (asked.isDue && !isStopping.get()) await exchange({ hub, host, credential }, asked.reading)
  }
  /** With or without a hub, and after the orders that the hub sent. */
  const sync = async (): Promise<void> => {
    await syncOnce()
    lookAnyway()
    lookHourly()
    noteRunning()
    noteSessions()
    withHealing((h) => h.next())
  }
  const syncOnce = async (): Promise<void> => {
    if (othersHold.get()) settleLeft()
    goFurther()
    await lookAfterUpdate()
    // Read each time, so that joining again needs no restart.
    const config = loadConfig(places)
    if (config.isLeft()) return note(Option(config.value.message), None())
    const { value } = config
    await exchange(value, await readingOf(value.host))
    if (isHealthy() && pointerNow().exists((p) => p.trial.exists((t) => t.version === PROGRAM_VERSION))) confirm()
  }
  const idle = (): Promise<void> =>
    running.get().foldAsync(
      () => Promise.resolve(),
      async ({ settled: over }) => {
        await over
        return idle()
      },
    )
  const close = async (): Promise<void> => {
    isStopping.set(true)
    noMoreTools.abort()
    withHistory((h) => h.close())
    withInventory((i) => i.close())
    index.get().forEach((made) => made.forEach((i) => i.close()))
    ownUpdate.get().forEach((letGo) => letGo())
    await running.get().foldAsync(
      () => undefined,
      ({ stop: end, settled: over }) => {
        end()
        return over
      },
    )
    await telling.close()
    await lookingAtTools.get().getOrElse(() => Promise.resolve())
    await lookingHourly.get().getOrElse(() => Promise.resolve())
    await lookingAtRunning.get().getOrElse(() => Promise.resolve())
    await lookingAtIndex.get().getOrElse(() => Promise.resolve())
  }
  start()
  void policyNow()
  stop?.addEventListener("abort", () => isStopping.set(true), { once: true })
  return { sync, isHealthy, settleUpdate, idle, close }
}

async function* turns(everyMs: number, stop: AbortSignal): AsyncGenerator<void, void, void> {
  while (!stop.aborted) {
    const began = performance.now()
    yield
    const rest = Math.max(0, everyMs - (performance.now() - began))
    await wait(rest, undefined, { signal: stop }).catch(() => undefined)
  }
}
/** Asks every 10 seconds until it is stopped. */
export const runNode = async (
  o: NodeOptions & {
    readonly stop: AbortSignal
    readonly everyMs?: number
    /** Calls it each time that the launcher says how an update ended. */
    readonly onSettled?: (go: () => void) => void
  },
): Promise<void> => {
  const node = openNode(o)
  o.onSettled?.(node.settleUpdate)
  for await (const _ of turns(o.everyMs ?? SYNC_EVERY_MS, o.stop)) await node.sync()
  await node.close()
}
