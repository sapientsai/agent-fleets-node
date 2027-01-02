/**
 * Tells the hub the history, beside the syncs: one request at a time, and never one that a sync waits for. What the hub answers
 * says where to go on. This side never goes by its own memory of that, because a hub that crashed can be behind what it said.
 */
import { None, Option, Ref } from "functype"

import type { NodeConfig } from "./config"
import {
  type Change,
  type Counts,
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
import { openSessionTelling, type SessionsToTell } from "./session-telling"

const LIMIT_MS = 10_000
export type TellingLimits = {
  /** Between two requests, once the hub has all, or after a fault. */
  readonly tellMs: number
  /**
   * For a hub that doesn't know the address, and for the changes and the counts with one that doesn't keep them. Also how old the
   * counts that the hub kept may be before it is told them again.
   */
  readonly tellAgainMs: number
}
export const TELLING_LIMITS: TellingLimits = { tellMs: 60_000, tellAgainMs: 60 * 60_000 }

export type Telling = {
  /** After a good sync. It returns at once. */
  readonly go: (config: NodeConfig, history: History, more: More) => void
  /** What the machine has, to be told when it is not what the hub was last told. */
  readonly has: (inventory: Inventory) => void
  /** How the rules are doing, told in the same way. */
  readonly heals: (rules: ReadonlyArray<HealState>) => void
  /** Why the hub has not got all, when that is so. */
  readonly fault: () => Option<string>
  /** Why the hub has not got the changes, when it answered well and didn't keep them. */
  readonly changesFault: () => Option<string>
  /** The same for the counts. */
  readonly countsFault: () => Option<string>
  /** Why the hub has not got the sessions, and how far it is with those of this epoch, when it has said so. */
  readonly sessionsFault: () => Option<string>
  readonly sessionsUpTo: (epoch: string) => Option<number>
  /** Once no request is under way. */
  readonly settled: () => Promise<void>
  readonly close: () => Promise<void>
}
/** Each is asked only when a request may be due, and throws nothing. */
export type More = {
  readonly changes: () => Option<ReadonlyArray<Change>>
  /** Made anew each time. */
  readonly counts: () => Option<Counts>
  /** None when the owner has not turned it on, or when they are not known yet. */
  readonly sessions: () => Option<SessionsToTell>
}
/** What goes along with the samples when the hub was not told it yet. */
type News = {
  readonly inventory: Option<Inventory>
  readonly heal: Option<ReadonlyArray<HealState>>
  /** All that the hub is to hold of them, and not only the new ones. So there is no place to go on from that could be lost. */
  readonly changes: Option<ReadonlyArray<Change>>
  readonly counts: Option<Counts>
}
const NO_NEWS: News = { inventory: None(), heal: None(), changes: None(), counts: None() }
const sameAs = ({ osRelease, tools }: Inventory): string => JSON.stringify([osRelease, tools])
const textOf = (rows: ReadonlyArray<HealState | Change>): string => JSON.stringify(rows)
/** When it was counted is no difference. That the node still counts is told once the last ones are old. */
const countsOf = ({ rows }: Counts): string => JSON.stringify(rows)

/** A part that a hub of before doesn't know. It counts as told only when the hub says that it kept it, and else waits a while. */
type Part = {
  readonly isDue: () => boolean
  readonly heard: (isKept: boolean) => void
  /** With another hub. */
  readonly forget: () => void
  readonly fault: () => Option<string>
}
const openPart = (what: string, againMs: number, warn: (text: string) => void): Part => {
  const notTaken = `the hub doesn't take the ${what}`
  /** By a clock that nobody can set. */
  const notBefore = Ref(0)
  const fault = Ref(None<string>())
  const wasWarned = Ref(false)
  return {
    isDue: () => performance.now() >= notBefore.get(),
    heard: (isKept) => {
      notBefore.set(isKept ? 0 : performance.now() + againMs)
      fault.set(isKept ? None() : Option(notTaken))
      if (!isKept && !wasWarned.getAndSet(true)) warn(`the ${what} of what this machine has were not told: ${notTaken}`)
    },
    forget: () => {
      notBefore.set(0)
      fault.set(None())
    },
    fault: () => fault.get(),
  }
}

export const openTelling = (limits: TellingLimits, warn: (text: string) => void): Telling => {
  const stop = new AbortController()
  const now = Ref(None<Promise<void>>())
  /** By a clock that nobody can set. */
  const notBefore = Ref(0)
  /** Where the hub said it is, and None until it has said so. Of this hub and this credential only. */
  const upTo = Ref(None<number>())
  const talksTo = Ref("")
  const is = Ref<Omit<News, "changes" | "counts">>(NO_NEWS)
  const told = Ref(NO_NEWS)
  const fault = Ref(None<string>())
  const changesPart = openPart("changes", limits.tellAgainMs, warn)
  const countsPart = openPart("counts", limits.tellAgainMs, warn)
  /** When the hub last kept the counts, by a clock that nobody can set. */
  const countsKeptAt = Ref(0)

  const sessions = openSessionTelling(limits.tellAgainMs, warn)
  /** What is told of the sessions just now, and what cuts it off. */
  const beside = Ref(Promise.resolve())
  const cut = Ref(new AbortController())

  const settled = async (): Promise<void> => {
    await now.get().getOrElse(() => Promise.resolve())
    await beside.get()
  }
  const failed = (e: Error): false => {
    if (stop.signal.aborted) return false
    const isUnknown = statusOf(e).exists((s) => s === 404 || s === 405)
    notBefore.set(performance.now() + (isUnknown ? limits.tellAgainMs : limits.tellMs))
    const why = isUnknown ? "the hub takes no history" : e.message
    if (!fault.getAndSet(Option(why)).contains(why)) warn(`the history was not told: ${why}`)
    return false
  }
  /** True when the hub went on, so that there may be more for it at once. */
  const heard = (from: Option<number>, { upTo: at, ...words }: HistoryAnswer, sent: News): boolean => {
    fault.set(None())
    const [keptChanges, keptCounts] = [words.changes === "kept", words.counts === "kept"]
    if (sent.changes.isSome()) changesPart.heard(keptChanges)
    if (sent.counts.isSome()) {
      countsPart.heard(keptCounts)
      if (keptCounts) countsKeptAt.set(performance.now())
    }
    // One that has gone back may have lost the rest too.
    const { inventory, heal, changes, counts } = told.get()
    told.set(
      from.exists((f) => at < f)
        ? NO_NEWS
        : {
            inventory: sent.inventory.orElse(() => inventory),
            heal: sent.heal.orElse(() => heal),
            changes: sent.changes.filter(() => keptChanges).orElse(() => changes),
            counts: sent.counts.filter(() => keptCounts).orElse(() => counts),
          },
    )
    upTo.set(Option(at))
    return from.fold(
      () => true,
      (f) => at > f,
    )
  }
  const talk = async (config: NodeConfig, history: History, more: More): Promise<void> => {
    const from = upTo.get()
    // The first only asks how far the hub is.
    const samples = from.fold(
      () => [],
      (f) => history.after(f, MOST_SAMPLES),
    )
    const areCountsOld = performance.now() - countsKeptAt.get() >= limits.tellAgainMs
    const news: News = {
      inventory: is.get().inventory.filter((i) => !told.get().inventory.map(sameAs).contains(sameAs(i))),
      heal: is.get().heal.filter((h) => !told.get().heal.map(textOf).contains(textOf(h))),
      changes: (changesPart.isDue() ? more.changes() : None<ReadonlyArray<Change>>()).filter(
        (c) => !told.get().changes.map(textOf).contains(textOf(c)),
      ),
      counts: (countsPart.isDue() ? more.counts() : None<Counts>()).filter(
        (c) => areCountsOld || !told.get().counts.map(countsOf).contains(countsOf(c)),
      ),
    }
    notBefore.set(performance.now() + limits.tellMs)
    const hasNews = news.inventory.isSome() || news.heal.isSome() || news.changes.isSome() || news.counts.isSome()
    if (from.isSome() && samples.length === 0 && !hasNews) return
    const { epoch } = history
    const said = await ask({
      ...{ hub: config.hub, path: "v1/history", credential: Option(config.credential) },
      body: JSON.stringify({
        ...{ historyVersion: HISTORY_VERSION, epoch, samples },
        ...{ inventory: news.inventory.orNull(), heal: news.heal.orNull(), changes: news.changes.orNull() },
        counts: news.counts.orNull(),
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
    if (goesOn && !stop.signal.aborted) await talk(config, history, more)
  }
  /** After the rest, and never at the same time. A fault in it makes only the sessions wait. */
  const tellSessions = (config: NodeConfig, history: History, more: More): void => {
    if (stop.signal.aborted || fault.get().isSome() || !sessions.isDue()) return
    const { signal } = cut.get()
    beside.set(
      more.sessions().foldAsync(
        () => Promise.resolve(),
        (ours) => sessions.tell(config, history.epoch, ours, AbortSignal.any([stop.signal, signal])),
      ),
    )
  }
  /** The samples are due, so what is under way of the sessions ends first, and at once. */
  const begin = async (config: NodeConfig, history: History, more: More): Promise<void> => {
    cut.getAndSet(new AbortController()).abort()
    await beside.get()
    await talk(config, history, more).catch((e: unknown) => void failed(because(e as Error)))
  }
  return {
    go: (config, history, more) => {
      const who = `${config.hub} ${config.credential}`
      if (now.get().isSome()) return
      if (talksTo.getAndSet(who) !== who) {
        upTo.set(None())
        told.set(NO_NEWS)
        notBefore.set(0)
        changesPart.forget()
        countsPart.forget()
        sessions.forget()
      }
      if (performance.now() < notBefore.get()) return
      now.set(
        Option(
          begin(config, history, more).finally(() => {
            now.set(None())
            tellSessions(config, history, more)
          }),
        ),
      )
    },
    has: (i) => is.set({ ...is.get(), inventory: Option(i) }),
    heals: (h) => is.set({ ...is.get(), heal: Option(h) }),
    fault: () => fault.get(),
    changesFault: changesPart.fault,
    countsFault: countsPart.fault,
    sessionsFault: sessions.fault,
    sessionsUpTo: sessions.upTo,
    settled,
    close: () => {
      stop.abort()
      return settled()
    },
  }
}
