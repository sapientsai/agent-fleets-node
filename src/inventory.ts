/** Keeps what the machine has in `inventory.db`, as it is now and with the time of each change. A fault here is said, and stops nothing else. */
import { type Either, List, Map, None, Option, Ref, Set, Try, Tuple } from "functype"

import type { Clone } from "./clone"
import { type CloneLook, isIn } from "./clones"
import {
  type Change,
  changesIn as goodChangesIn,
  type Counts,
  type Inventory,
  MOST_CHANGES,
  MOST_COUNT,
} from "./contract"
import { type Fact, type Facts, keyOf, openFacts, REPO, RUNNING, SESSIONS, SETUP, type Sight } from "./facts"
import { because, type Places } from "./files"
import type { Local } from "./local"
import { byAgent, type RunningLook } from "./running"
import type { SessionLook } from "./sessions"
import type { SetupLook } from "./setup"
import { AGENTS, type Look } from "./tools"

/** One look can miss a tool that is there, such as when the machine is busy and the tool is slow. */
const GONE_AFTER = 2
/** How many of the last changes the hub is told, beside the newest of each thing. */
const TOLD_OF_LAST = 100
/** What the hub may be told of. All else that is kept here stays here. */
const TOLD: ReadonlyArray<string> = ["os", "program"]
const TOLD_WITH_TOOLS: ReadonlyArray<string> = List(TOLD).add("tool").toArray()

/** Of what else it may be told how many there are, and never more than that. Only while somebody looks, or the number is an old one. */
const countedIn = ({ repoDirs, agentSetup, agentSessions, agentRunning }: Local): ReadonlyArray<string> =>
  List(agentSetup ? SETUP : [])
    .concat(List(repoDirs.length > 0 ? [REPO] : []))
    .concat(List(agentSessions ? [SESSIONS] : []))
    .concat(List(agentRunning ? [RUNNING] : []))
    .toArray()
const capped = (n: number): number => Math.min(Math.max(0, n), MOST_COUNT)

type Source = "tools" | "clones" | "setup" | "sessions" | "running"
export type InventoryState = {
  readonly kept: number
  readonly changedAt: Option<number>
  /** How many things are here now. */
  readonly here: number
  /** How many of them are git clones, and why the last look for those could not finish. */
  readonly clones: number
  readonly clonesFault: Option<string>
  /** The same of what the agent programs are set up with. */
  readonly setup: number
  readonly setupFault: Option<string>
  /** And of their sessions. */
  readonly sessions: number
  readonly sessionsFault: Option<string>
  /** How many agent programs ran at the last look, and why that could not finish. */
  readonly running: number
  readonly runningFault: Option<string>
  /** Why the last change is not kept, or why none are. */
  readonly off: Option<string>
  /** Why the hub is not told of the changes, when they can't be read. */
  readonly notTold: Option<string>
  /** The same of the counts. */
  readonly countsNotTold: Option<string>
}
export type Keeper = {
  /** After a look that ran to its end. */
  readonly saw: (look: Look) => void
  /** After a look for git clones. Those that are in none of `dirs` go at once, when it is sure that these are all that are named. */
  readonly sawClones: (look: CloneLook, dirs: ReadonlyArray<string>, isAllNamed: boolean) => void
  /** After a look at what the agent programs are set up with. */
  readonly sawSetup: (look: SetupLook) => void
  /** Takes those out, since nobody looks any more. Their changes stay. */
  readonly forgetSetup: () => void
  /** The same for their sessions. */
  readonly sawSessions: (look: SessionLook) => void
  readonly forgetSessions: () => void
  /** The same for which of them run now. None of that is ever a change. */
  readonly sawRunning: (look: RunningLook) => void
  readonly forgetRunning: () => void
  /** Which version of this program runs. */
  readonly runs: (version: string, at: number) => void
  /** What the hub is to be told of the changes, or None when there is nothing or it can't be read. */
  readonly toTell: (hasTools: boolean) => Option<ReadonlyArray<Change>>
  /** How many there are of all else, or None when it can't be read. With nothing here it has no rows, so that the hub hears of that too. */
  readonly toCount: (local: Local, at: number) => Option<Counts>
  readonly state: () => InventoryState
  readonly close: () => void
}
export const noInventory = (why: string): Keeper => ({
  ...{ sawSetup: () => undefined, forgetSetup: () => undefined },
  ...{ sawSessions: () => undefined, forgetSessions: () => undefined },
  ...{ sawRunning: () => undefined, forgetRunning: () => undefined },
  ...{ saw: () => undefined, sawClones: () => undefined, runs: () => undefined, close: () => undefined },
  ...{ toTell: () => None(), toCount: () => None() },
  state: () => ({
    kept: 0,
    changedAt: None(),
    here: 0,
    clones: 0,
    clonesFault: None(),
    setup: 0,
    setupFault: None(),
    sessions: 0,
    sessionsFault: None(),
    running: 0,
    runningFault: None(),
    off: Option(why),
    notTold: None(),
    countsNotTold: None(),
  }),
})
/** Only what differs from the newest of its name is a change. */
const changesIn = (seen: List<Sight>, newest: ReadonlyArray<Fact>): List<Fact> => {
  const known = Map(newest.map((n) => [keyOf(n), n] as const))
  return seen.filter((f) => !known.get(keyOf(f)).exists((n) => n.value === f.value && n.there === f.there))
}
/** Its branch changes too often to be a change that is kept. */
const cloneAt = (at: number, { path, branch, ...detail }: Clone): Sight => ({
  ...{ at, kind: REPO, name: path, value: null, there: true, now: Option(branch), detail },
})
const seenIn = ({ inventory: { at, osRelease, tools }, paths }: Look): List<Sight> =>
  Option(osRelease)
    .map((value): Sight => ({ at, kind: "os", name: "release", value, there: true, now: Option(value), detail: {} }))
    .toList()
    .concat(
      List(tools ?? []).map(({ name, version }): Sight => ({
        ...{ at, kind: "tool", name, value: version, there: true, now: Option(version) },
        detail: {
          ...paths
            .get(name)
            .map((path) => ({ path }))
            .orUndefined(),
          ...(AGENTS.includes(name) ? { agent: true } : {}),
        },
      })),
    )

const programAt = (value: string, at: number): Sight => ({
  ...{ at, kind: "program", name: "fleet-node", value, there: true, now: Option(value), detail: {} },
})

export const keeperIn = (store: Facts, warn: (text: string) => void): Keeper => {
  /** For each look, why what it found is not kept. Apart, or a good one would hide that another one can't be written. */
  const faults = Ref(Map<Source, string>([]))
  const count = Ref(store.count())
  const notTold = Ref(None<string>())
  const countsNotTold = Ref(None<string>())
  const isClosed = Ref(false)
  const running = Ref(None<string>())
  /** For each tool that was there, how many looks in a row did not find it. */
  const misses = Ref(Map<string, number>([]))
  const cloneMisses = Ref(Map<string, number>([]))
  const clonesFault = Ref(None<string>())
  const setupFault = Ref(None<string>())
  const sessionsFault = Ref(None<string>())
  const runningFault = Ref(None<string>())
  /** The next one is tried again, since only what differs is written. */
  const failed = (source: Source, why: string): void => {
    const before = faults.get().get(source)
    faults.set(faults.get().add(Tuple([source, why])))
    if (!before.contains(why)) warn(`a change of what this machine has is not kept: ${why}`)
  }
  type Changes = (newest: ReadonlyArray<Fact>) => List<Fact>
  const write = (seen: List<Sight>, changesFrom: Changes): Either<Error, void> =>
    store
      .newest()
      .map((newest) => changesIn(seen, newest).concat(changesFrom(newest)))
      .flatMap((changes) => store.add(changes.toArray(), seen.toArray()))
  const doing = (source: Source, work: () => Either<Error, void>): void => {
    // A look can end just after the stop, and that is nobody's fault.
    if (isClosed.get()) return
    Try(work)
      .toEither((e) => new Error(`it broke (${because(e).message})`))
      .flatMap((written) => written)
      .fold(
        (e) => failed(source, `inventory.db: ${e.message}`),
        () => {
          faults.set(faults.get().remove(source))
          count.set(store.count())
        },
      )
  }
  const note = (source: Source, seen: List<Sight>, changesFrom: Changes = () => List([])): void =>
    doing(source, () => write(seen, changesFrom))
  /** Those that this look missed once too often. With the tools turned off nobody looked, so none is missed. */
  const goneIn = ({ at, tools }: Inventory, newest: ReadonlyArray<Fact>): List<Fact> => {
    if (tools === null) return List([])
    const missed = List(newest).filter((n) => n.kind === "tool" && n.there && !tools.some((t) => t.name === n.name))
    const before = misses.get()
    misses.set(Map(missed.map((n) => [n.name, before.get(n.name).getOrElse(() => 0) + 1] as const).toArray()))
    return missed
      .filter((n) =>
        misses
          .get()
          .get(n.name)
          .exists((times) => times >= GONE_AFTER),
      )
      .map((n) => ({ ...n, at, value: null, there: false }))
  }
  const clonesGone = (
    { at, found, why, unread }: CloneLook,
    dirs: ReadonlyArray<string>,
    isAllNamed: boolean,
    newest: ReadonlyArray<Fact>,
  ): List<Fact> => {
    const paths = Set(found.map((c) => c.path))
    const missed = List(newest).filter((n) => n.kind === REPO && n.there && !paths.has(n.name))
    const [named, others] = missed.partition((n) => dirs.some((d) => isIn(d, n.name)))
    const before = cloneMisses.get()
    const isCounted = (path: string): boolean => why.isNone() && !unread.some((d) => isIn(d, path))
    const timesOf = (path: string): number => before.get(path).getOrElse(() => 0) + (isCounted(path) ? 1 : 0)
    cloneMisses.set(Map(named.map((n) => [n.name, timesOf(n.name)] as const).toArray()))
    return named
      .filter((n) =>
        cloneMisses
          .get()
          .get(n.name)
          .exists((times) => times >= GONE_AFTER),
      )
      .concat(isAllNamed ? others : List([]))
      .map((n) => ({ ...n, at, value: null, there: false }))
  }
  /** One that is not in a part that was read whole is gone. There is no second look, since a file is there or it isn't. */
  const setupGone = ({ at, found, whole }: SetupLook, newest: ReadonlyArray<Fact>): List<Fact> => {
    const there = Set(found.map(keyOf))
    return List(newest)
      .filter((n) => n.there && !there.has(keyOf(n)))
      .filter((n) => whole.some(({ agent, kind }) => n.kind === kind && n.name.startsWith(`${agent}/`)))
      .map((n) => ({ ...n, at, value: null, there: false }))
  }
  const sessionsGone = ({ at, found, whole }: SessionLook, newest: ReadonlyArray<Fact>): List<Fact> => {
    const there = Set(found.map((s) => s.name))
    return List(newest)
      .filter((n) => n.kind === SESSIONS && n.there && !there.has(n.name))
      .filter((n) => whole.some((agent) => n.name.startsWith(`${agent}/`)))
      .map((n) => ({ ...n, at, value: null, there: false }))
  }
  const cantTell = (why: string): Option<ReadonlyArray<Change>> => {
    if (!notTold.getAndSet(Option(why)).contains(why))
      warn(`the hub is not told of the changes of what this machine has: ${why}`)
    return None()
  }
  const toTell = (hasTools: boolean): Option<ReadonlyArray<Change>> => {
    if (isClosed.get()) return None()
    return Try(() => store.last(TOLD_OF_LAST, hasTools ? TOLD_WITH_TOOLS : TOLD))
      .toEither((e) => new Error(`it broke (${because(e).message})`))
      .flatMap((read) => read)
      .fold(
        (e) => cantTell(`inventory.db: ${e.message}`),
        (facts) => {
          notTold.set(None())
          // A later version can have left rows that this contract doesn't take, and one of them would spoil the whole list.
          const good = facts.filter((f) => goodChangesIn([f]).isRight()).slice(-MOST_CHANGES)
          return good.length === 0 ? None() : Option(good)
        },
      )
  }
  const toCount = (local: Local, at: number): Option<Counts> => {
    if (isClosed.get()) return None()
    return Try(() => store.counts(countedIn(local)))
      .toEither((e) => new Error(`it broke (${because(e).message})`))
      .flatMap((read) => read)
      .fold(
        (e) => {
          const why = `inventory.db: ${e.message}`
          if (!countsNotTold.getAndSet(Option(why)).contains(why))
            warn(`the hub is not told how many things this machine has: ${why}`)
          return None<Counts>()
        },
        (rows) => {
          countsNotTold.set(None())
          return Option({
            at,
            rows: rows
              // A name that begins with anything but an agent would be told with it.
              .filter(({ kind, agent }) => (agent === null ? kind === REPO : AGENTS.includes(agent)))
              .map(({ kind, agent, items, total }) => ({
                ...{ kind, agent, items: capped(items), total: total === null ? null : capped(total) },
              })),
          })
        },
      )
  }
  return {
    toTell,
    toCount,
    // This program is there too, as long as it looks.
    saw: (look) =>
      note(
        "tools",
        seenIn(look).concat(
          running
            .get()
            .map((value) => programAt(value, look.inventory.at))
            .toList(),
        ),
        (newest) => goneIn(look.inventory, newest),
      ),
    sawClones: (look, dirs, isAllNamed) => {
      clonesFault.set(look.why)
      note("clones", List(look.found.map((c) => cloneAt(look.at, c))), (newest) =>
        clonesGone(look, dirs, isAllNamed, newest),
      )
    },
    sawSetup: (look) => {
      setupFault.set(look.why)
      const seen = look.found.map(({ kind, name, value, detail }): Sight => ({
        ...{ at: look.at, kind, name, value: value.orNull(), there: true, now: value, detail },
      }))
      note("setup", List(seen), (newest) => setupGone(look, newest))
    },
    forgetSetup: () => doing("setup", () => store.forget(SETUP)),
    sawSessions: (look) => {
      sessionsFault.set(look.why)
      // How many there are changes too often to be a change that is kept.
      const seen = look.found.map(({ name, count: many, ...detail }): Sight => ({
        ...{ at: look.at, kind: SESSIONS, name, value: null, there: true, now: Option(String(many)), detail },
      }))
      note("sessions", List(seen), (newest) => sessionsGone(look, newest))
    },
    forgetSessions: () => doing("sessions", () => store.forget([SESSIONS])),
    sawRunning: ({ at, found, why, isWhole }) => {
      runningFault.set(why)
      // A look that is not whole has a number that is too small, so the last good one stays.
      if (!isWhole) return
      const seen = byAgent(found).map(({ agent, count: many, oldestAt, folders, moreFolders }): Sight => ({
        ...{ at, kind: RUNNING, name: agent, value: null, there: true, now: Option(String(many)) },
        detail: { oldestAt: oldestAt.orNull(), folders, ...(moreFolders > 0 ? { moreFolders } : {}) },
      }))
      doing("running", () => store.swap(RUNNING, seen))
    },
    forgetRunning: () => doing("running", () => store.forget([RUNNING])),
    runs: (value, at) => {
      running.set(Option(value))
      note("tools", List([programAt(value, at)]))
    },
    state: () => ({
      ...{ ...count.get(), clonesFault: clonesFault.get(), setupFault: setupFault.get() },
      sessionsFault: sessionsFault.get(),
      runningFault: runningFault.get(),
      off: faults
        .get()
        .toList()
        .headOption()
        .map(([, why]) => why),
      notTold: notTold.get(),
      countsNotTold: countsNotTold.get(),
    }),
    close: () => {
      isClosed.set(true)
      store.close()
    },
  }
}
export const openInventory = (places: Places, warn: (text: string) => void): Keeper =>
  openFacts(places, warn).fold(
    (e) => {
      warn(`no inventory is kept until the next start: ${e.message}`)
      return noInventory(e.message)
    },
    (store) => keeperIn(store, warn),
  )
