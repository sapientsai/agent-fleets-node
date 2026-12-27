/**
 * Tells the hub the history, beside the syncs: one request at a time, and never one that a sync waits for. What the hub answers
 * says where to go on. This side never goes by its own memory of that, because a hub that crashed can be behind what it said.
 */
import { None, Option, Ref } from "functype"

import type { NodeConfig } from "./config"
import { HISTORY_VERSION, type HistoryAnswer, historyAnswerIn, type Inventory, MOST_SAMPLES } from "./contract"
import { because } from "./files"
import type { History } from "./history"
import { ask, statusOf } from "./hub"

const LIMIT_MS = 10_000
export type TellingLimits = {
  /** Between two requests, once the hub has all, or after a fault. */
  readonly tellMs: number
  /** For a hub that doesn't know the address. */
  readonly tellAgainMs: number
}
export const TELLING_LIMITS: TellingLimits = { tellMs: 60_000, tellAgainMs: 60 * 60_000 }

export type Telling = {
  /** After a good sync. It returns at once. */
  readonly go: (config: NodeConfig, history: History) => void
  /** What the machine has, to be told when it is not what the hub was last told. */
  readonly has: (inventory: Inventory) => void
  /** Why the hub has not got all, when that is so. */
  readonly fault: () => Option<string>
  /** Once no request is under way. */
  readonly settled: () => Promise<void>
  readonly close: () => Promise<void>
}
const sameAs = ({ osRelease, tools }: Inventory): string => JSON.stringify([osRelease, tools])

export const openTelling = (limits: TellingLimits, warn: (text: string) => void): Telling => {
  const stop = new AbortController()
  const now = Ref(None<Promise<void>>())
  /** By a clock that nobody can set. */
  const notBefore = Ref(0)
  /** Where the hub said it is, and None until it has said so. Of this hub and this credential only. */
  const upTo = Ref(None<number>())
  const talksTo = Ref("")
  const inventory = Ref(None<Inventory>())
  const told = Ref(None<string>())
  const fault = Ref(None<string>())

  const settled = (): Promise<void> => now.get().getOrElse(() => Promise.resolve())
  const failed = (e: Error): false => {
    if (stop.signal.aborted) return false
    const isUnknown = statusOf(e).exists((s) => s === 404 || s === 405)
    notBefore.set(performance.now() + (isUnknown ? limits.tellAgainMs : limits.tellMs))
    const why = isUnknown ? "the hub takes no history" : e.message
    if (!fault.getAndSet(Option(why)).contains(why)) warn(`the history was not told: ${why}`)
    return false
  }
  /** True when the hub went on, so that there may be more for it at once. */
  const heard = (from: Option<number>, { upTo: is }: HistoryAnswer, sent: Option<Inventory>): boolean => {
    fault.set(None())
    // One that has gone back may have lost the rest too.
    told.set(from.exists((f) => is < f) ? None() : sent.map(sameAs).orElse(() => told.get()))
    upTo.set(Option(is))
    return from.fold(
      () => true,
      (f) => is > f,
    )
  }
  const talk = async (config: NodeConfig, history: History): Promise<void> => {
    const from = upTo.get()
    // The first only asks how far the hub is.
    const samples = from.fold(
      () => [],
      (f) => history.after(f, MOST_SAMPLES),
    )
    const news = inventory.get().filter((i) => !told.get().contains(sameAs(i)))
    notBefore.set(performance.now() + limits.tellMs)
    if (from.isSome() && samples.length === 0 && news.isNone()) return
    const { epoch } = history
    const said = await ask({
      ...{ hub: config.hub, path: "v1/history", credential: Option(config.credential) },
      body: JSON.stringify({ historyVersion: HISTORY_VERSION, epoch, samples, inventory: news.orNull(), heal: null }),
      ...{ stop: stop.signal, limitMs: LIMIT_MS },
    })
    const goesOn = said
      .flatMap((v) => historyAnswerIn(v).mapLeft((e) => new Error(`the hub's answer is no good: ${e.message}`)))
      .fold(failed, (answer) =>
        answer.epoch === epoch
          ? heard(from, answer, news)
          : failed(new Error("the hub's answer is about another history")),
      )
    if (goesOn && !stop.signal.aborted) await talk(config, history)
  }
  return {
    go: (config, history) => {
      const who = `${config.hub} ${config.credential}`
      if (now.get().isSome()) return
      if (talksTo.getAndSet(who) !== who) {
        upTo.set(None())
        told.set(None())
        notBefore.set(0)
      }
      if (performance.now() < notBefore.get()) return
      now.set(
        Option(
          talk(config, history)
            .catch((e: unknown) => void failed(because(e as Error)))
            .finally(() => now.set(None())),
        ),
      )
    },
    has: (i) => inventory.set(Option(i)),
    fault: () => fault.get(),
    settled,
    close: () => {
      stop.abort()
      return settled()
    },
  }
}
