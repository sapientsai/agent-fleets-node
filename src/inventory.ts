/** Keeps what the machine has in `inventory.db`, as it is now and with the time of each change. A fault here is said, and stops nothing else. */
import { type Either, List, Map, None, Option, Ref, Try } from "functype"

import { type Change, changesIn as goodChangesIn, type Inventory, MOST_CHANGES } from "./contract"
import { type Fact, type Facts, openFacts, type Sight } from "./facts"
import { because, type Places } from "./files"
import { AGENTS, type Look } from "./tools"

/** One look can miss a tool that is there, such as when the machine is busy and the tool is slow. */
const GONE_AFTER = 2
/** How many of the last changes the hub is told, beside the newest of each thing. */
const TOLD_OF_LAST = 100

export type InventoryState = {
  readonly kept: number
  readonly changedAt: Option<number>
  /** How many things are here now. */
  readonly here: number
  /** Why the last change is not kept, or why none are. */
  readonly off: Option<string>
  /** Why the hub is not told of the changes, when they can't be read. */
  readonly notTold: Option<string>
}
export type Keeper = {
  /** After a look that ran to its end. */
  readonly saw: (look: Look) => void
  /** Which version of this program runs. */
  readonly runs: (version: string, at: number) => void
  /** What the hub is to be told of the changes, or None when there is nothing or it can't be read. */
  readonly toTell: (hasTools: boolean) => Option<ReadonlyArray<Change>>
  readonly state: () => InventoryState
  readonly close: () => void
}
export const noInventory = (why: string): Keeper => ({
  ...{ saw: () => undefined, runs: () => undefined, close: () => undefined },
  toTell: () => None(),
  state: () => ({ kept: 0, changedAt: None(), here: 0, off: Option(why), notTold: None() }),
})
const isSame = (a: Fact, b: Fact): boolean =>
  a.kind === b.kind && a.name === b.name && a.value === b.value && a.there === b.there
/** Only what differs from the newest of its name is a change. */
const changesIn = (seen: List<Sight>, newest: ReadonlyArray<Fact>): List<Fact> =>
  seen.filter((f) => !newest.some((n) => isSame(n, f)))
const seenIn = ({ inventory: { at, osRelease, tools }, paths }: Look): List<Sight> =>
  Option(osRelease)
    .map((value): Sight => ({ at, kind: "os", name: "release", value, there: true, detail: {} }))
    .toList()
    .concat(
      List(tools ?? []).map(({ name, version }): Sight => ({
        ...{ at, kind: "tool", name, value: version, there: true },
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
  ...{ at, kind: "program", name: "fleet-node", value, there: true, detail: {} },
})

export const keeperIn = (store: Facts, warn: (text: string) => void): Keeper => {
  const fault = Ref(None<string>())
  const count = Ref(store.count())
  const notTold = Ref(None<string>())
  const isClosed = Ref(false)
  const running = Ref(None<string>())
  /** For each tool that was there, how many looks in a row did not find it. */
  const misses = Ref(Map<string, number>([]))
  /** The next one is tried again, since only what differs is written. */
  const failed = (why: string): void => {
    if (!fault.getAndSet(Option(why)).contains(why)) warn(`a change of what this machine has is not kept: ${why}`)
  }
  type Changes = (newest: ReadonlyArray<Fact>) => List<Fact>
  const write = (seen: List<Sight>, changesFrom: Changes): Either<Error, void> =>
    store
      .newest()
      .map((newest) => changesIn(seen, newest).concat(changesFrom(newest)))
      .flatMap((changes) => store.add(changes.toArray(), seen.toArray()))
  const note = (seen: List<Sight>, changesFrom: Changes = () => List([])): void => {
    // A look can end just after the stop, and that is nobody's fault.
    if (isClosed.get()) return
    Try(() => write(seen, changesFrom))
      .toEither((e) => new Error(`it broke (${because(e).message})`))
      .flatMap((written) => written)
      .fold(
        (e) => failed(`inventory.db: ${e.message}`),
        () => {
          fault.set(None())
          count.set(store.count())
        },
      )
  }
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
  const cantTell = (why: string): Option<ReadonlyArray<Change>> => {
    if (!notTold.getAndSet(Option(why)).contains(why))
      warn(`the hub is not told of the changes of what this machine has: ${why}`)
    return None()
  }
  const toTell = (hasTools: boolean): Option<ReadonlyArray<Change>> => {
    if (isClosed.get()) return None()
    return Try(() => store.last(TOLD_OF_LAST, hasTools ? None() : Option("tool")))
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
  return {
    toTell,
    // This program is there too, as long as it looks.
    saw: (look) =>
      note(
        seenIn(look).concat(
          running
            .get()
            .map((value) => programAt(value, look.inventory.at))
            .toList(),
        ),
        (newest) => goneIn(look.inventory, newest),
      ),
    runs: (value, at) => {
      running.set(Option(value))
      note(List([programAt(value, at)]))
    },
    state: () => ({ ...count.get(), off: fault.get(), notTold: notTold.get() }),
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
