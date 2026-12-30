/**
 * Tells the hub the history, beside the syncs: one request at a time, and never one that a sync waits for. What the hub answers
 * says where to go on. This side never goes by its own memory of that, because a hub that crashed can be behind what it said.
 */
import { None, Option, Ref } from "functype"

import type { NodeConfig } from "./config"
import {
  type Change,
  type HealState,
  HISTORY_VERSION,
  type HistoryAnswer,
  historyAnswerIn,
  type Inventory,
  MOST_SAMPLES,
} from "./contract"
import { because } from "./files"
import type { History } from "./history"
import { ask, statusOf } from "./hub"

const LIMIT_MS = 10_000
const NOT_TAKEN = "the hub doesn't take the changes"
export type TellingLimits = {
  /** Between two requests, once the hub has all, or after a fault. */
  readonly tellMs: number
  /** For a hub that doesn't know the address, and for the changes with one that doesn't keep them. */
  readonly tellAgainMs: number
}
export const TELLING_LIMITS: TellingLimits = { tellMs: 60_000, tellAgainMs: 60 * 60_000 }

export type Telling = {
  /** After a good sync. It returns at once. `changes` is asked only when a request may be due. */
  readonly go: (config: NodeConfig, history: History, changes: () => Option<ReadonlyArray<Change>>) => void
  /** What the machine has, to be told when it is not what the hub was last told. */
  readonly has: (inventory: Inventory) => void
  /** How the rules are doing, told in the same way. */
  readonly heals: (rules: ReadonlyArray<HealState>) => void
  /** Why the hub has not got all, when that is so. */
  readonly fault: () => Option<string>
  /** Why the hub has not got the changes, when it answered well and didn't keep them. */
  readonly changesFault: () => Option<string>
  /** Once no request is under way. */
  readonly settled: () => Promise<void>
  readonly close: () => Promise<void>
}
/** What goes along with the samples when the hub was not told it yet. */
type News = {
  readonly inventory: Option<Inventory>
  readonly heal: Option<ReadonlyArray<HealState>>
  /** All that the hub is to hold of them, and not only the new ones. So there is no place to go on from that could be lost. */
  readonly changes: Option<ReadonlyArray<Change>>
}
const NO_NEWS: News = { inventory: None(), heal: None(), changes: None() }
const sameAs = ({ osRelease, tools }: Inventory): string => JSON.stringify([osRelease, tools])
const textOf = (rows: ReadonlyArray<HealState | Change>): string => JSON.stringify(rows)

export const openTelling = (limits: TellingLimits, warn: (text: string) => void): Telling => {
  const stop = new AbortController()
  const now = Ref(None<Promise<void>>())
  /** By a clock that nobody can set. */
  const notBefore = Ref(0)
  /** Where the hub said it is, and None until it has said so. Of this hub and this credential only. */
  const upTo = Ref(None<number>())
  const talksTo = Ref("")
  const is = Ref<Omit<News, "changes">>(NO_NEWS)
  const told = Ref(NO_NEWS)
  const fault = Ref(None<string>())
  /** When the changes may be sent again to a hub that didn't keep them. By the same clock. */
  const changesNotBefore = Ref(0)
  const changesFault = Ref(None<string>())
  const wasWarned = Ref(false)

  const settled = (): Promise<void> => now.get().getOrElse(() => Promise.resolve())
  const failed = (e: Error): false => {
    if (stop.signal.aborted) return false
    const isUnknown = statusOf(e).exists((s) => s === 404 || s === 405)
    notBefore.set(performance.now() + (isUnknown ? limits.tellAgainMs : limits.tellMs))
    const why = isUnknown ? "the hub takes no history" : e.message
    if (!fault.getAndSet(Option(why)).contains(why)) warn(`the history was not told: ${why}`)
    return false
  }
  /** One of before passes over the changes. What it keeps of the rest is as good as ever. */
  const heardOfChanges = (isKept: boolean): void => {
    changesNotBefore.set(isKept ? 0 : performance.now() + limits.tellAgainMs)
    changesFault.set(isKept ? None() : Option(NOT_TAKEN))
    if (!isKept && !wasWarned.getAndSet(true)) warn(`the changes of what this machine has were not told: ${NOT_TAKEN}`)
  }
  /** True when the hub went on, so that there may be more for it at once. */
  const heard = (from: Option<number>, { upTo: at, changes: word }: HistoryAnswer, sent: News): boolean => {
    fault.set(None())
    const isKept = word === "kept"
    if (sent.changes.isSome()) heardOfChanges(isKept)
    // One that has gone back may have lost the rest too.
    const { inventory, heal, changes } = told.get()
    told.set(
      from.exists((f) => at < f)
        ? NO_NEWS
        : {
            inventory: sent.inventory.orElse(() => inventory),
            heal: sent.heal.orElse(() => heal),
            changes: sent.changes.filter(() => isKept).orElse(() => changes),
          },
    )
    upTo.set(Option(at))
    return from.fold(
      () => true,
      (f) => at > f,
    )
  }
  const talk = async (
    config: NodeConfig,
    history: History,
    changesNow: () => Option<ReadonlyArray<Change>>,
  ): Promise<void> => {
    const from = upTo.get()
    // The first only asks how far the hub is.
    const samples = from.fold(
      () => [],
      (f) => history.after(f, MOST_SAMPLES),
    )
    const news: News = {
      inventory: is.get().inventory.filter((i) => !told.get().inventory.map(sameAs).contains(sameAs(i))),
      heal: is.get().heal.filter((h) => !told.get().heal.map(textOf).contains(textOf(h))),
      changes: (performance.now() < changesNotBefore.get() ? None<ReadonlyArray<Change>>() : changesNow()).filter(
        (c) => !told.get().changes.map(textOf).contains(textOf(c)),
      ),
    }
    notBefore.set(performance.now() + limits.tellMs)
    const hasNews = news.inventory.isSome() || news.heal.isSome() || news.changes.isSome()
    if (from.isSome() && samples.length === 0 && !hasNews) return
    const { epoch } = history
    const said = await ask({
      ...{ hub: config.hub, path: "v1/history", credential: Option(config.credential) },
      body: JSON.stringify({
        ...{ historyVersion: HISTORY_VERSION, epoch, samples },
        ...{ inventory: news.inventory.orNull(), heal: news.heal.orNull(), changes: news.changes.orNull() },
      }),
      ...{ stop: stop.signal, limitMs: LIMIT_MS },
    })
    const goesOn = said
      .flatMap((v) => historyAnswerIn(v).mapLeft((e) => new Error(`the hub's answer is no good: ${e.message}`)))
      .fold(failed, (answer) =>
        answer.epoch === epoch
          ? heard(from, answer, news)
          : failed(new Error("the hub's answer is about another history")),
      )
    if (goesOn && !stop.signal.aborted) await talk(config, history, changesNow)
  }
  return {
    go: (config, history, changesNow) => {
      const who = `${config.hub} ${config.credential}`
      if (now.get().isSome()) return
      if (talksTo.getAndSet(who) !== who) {
        upTo.set(None())
        told.set(NO_NEWS)
        notBefore.set(0)
        changesNotBefore.set(0)
        changesFault.set(None())
      }
      if (performance.now() < notBefore.get()) return
      now.set(
        Option(
          talk(config, history, changesNow)
            .catch((e: unknown) => void failed(because(e as Error)))
            .finally(() => now.set(None())),
        ),
      )
    },
    has: (i) => is.set({ ...is.get(), inventory: Option(i) }),
    heals: (h) => is.set({ ...is.get(), heal: Option(h) }),
    fault: () => fault.get(),
    changesFault: () => changesFault.get(),
    settled,
    close: () => {
      stop.abort()
      return settled()
    },
  }
}
