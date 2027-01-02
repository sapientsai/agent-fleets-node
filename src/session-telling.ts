/**
 * Tells the hub the sessions, in requests of their own after those of the samples and the rest, which go first. The hub says how far it
 * is, and this side goes on after that, so nothing about a hub is kept here. Only a request that is under way when the next samples are
 * due is cut off. What the hub had of it by then is told again, and that does no harm: a row goes in the place of the one before it.
 */
import { None, Option, Ref } from "functype"

import type { NodeConfig } from "./config"
import {
  HISTORY_VERSION,
  type HistoryAnswer,
  historyAnswerIn,
  MOST_SESSION_BYTES,
  MOST_SESSION_ROWS,
  type SessionRow,
  type SessionsTold,
} from "./contract"
import { because } from "./files"
import { ask, statusOf } from "./hub"

const LIMIT_MS = 10_000
/** For all of a request but its rows. */
const ENVELOPE_BYTES = 1024
/** What `sessions.db` gives. `last` and `after` may throw. */
export type SessionsToTell = {
  readonly epoch: string
  readonly last: () => number
  readonly after: (seq: number, most: number) => ReadonlyArray<SessionRow>
}
export type SessionTelling = {
  /** Until the hub has all, or the stop, or a fault. */
  readonly tell: (config: NodeConfig, history: string, sessions: SessionsToTell, stop: AbortSignal) => Promise<void>
  readonly isDue: () => boolean
  /** With another hub. */
  readonly forget: () => void
  readonly fault: () => Option<string>
  /** How far the hub is with this epoch, and None until it has said so. */
  readonly upTo: (epoch: string) => Option<number>
}
type Place = { readonly epoch: string; readonly at: number }

/** The first of them that fit in one request, and always one. */
const fitting = (rows: ReadonlyArray<SessionRow>): ReadonlyArray<SessionRow> => {
  const { most } = rows.reduce(
    ({ most: n, bytes }, row, i) => {
      const all = bytes + Buffer.byteLength(JSON.stringify(row)) + 1
      return { most: all <= MOST_SESSION_BYTES - ENVELOPE_BYTES ? i + 1 : n, bytes: all }
    },
    { most: 1, bytes: 0 },
  )
  return rows.slice(0, most)
}
const bodyOf = (epoch: string, sessions: SessionsTold): string =>
  JSON.stringify({
    ...{ historyVersion: HISTORY_VERSION, epoch, samples: [] },
    ...{ inventory: null, heal: null, changes: null, counts: null, sessions },
  })

/** `againMs` is how long it waits for a hub that doesn't take them. */
export const openSessionTelling = (againMs: number, warn: (text: string) => void): SessionTelling => {
  /** By a clock that nobody can set. */
  const notBefore = Ref(0)
  const fault = Ref(None<string>())
  const place = Ref(None<Place>())
  const upTo = (epoch: string): Option<number> =>
    place
      .get()
      .filter((p) => p.epoch === epoch)
      .map(({ at }) => at)
  /** With no wait it is tried again after the next samples. */
  const failed = (why: string, waitMs = 0): boolean => {
    notBefore.set(performance.now() + waitMs)
    if (!fault.getAndSet(Option(why)).contains(why)) warn(`the sessions were not told: ${why}`)
    return false
  }
  /** True when the hub went on, so that there may be more for it at once. */
  const heard = (
    from: Option<number>,
    sent: Option<number>,
    ours: SessionsToTell,
    { epoch, upTo: said }: NonNullable<HistoryAnswer["sessions"]>,
  ): boolean => {
    // A word about another epoch is as good as none. One that is further than what was sent can't be right, and to go on after it
    // would leave rows out.
    const at =
      epoch !== ours.epoch
        ? 0
        : sent.fold(
            () => (said > ours.last() ? 0 : said),
            (last) => Math.min(said, last),
          )
    place.set(Option({ epoch: ours.epoch, at }))
    if (from.contains(at)) return failed("the hub kept none of them", againMs)
    fault.set(None())
    // One that went back took none of the rows, and is told from there after the next samples.
    return from.fold(
      () => true,
      (f) => at > f,
    )
  }
  const talk: SessionTelling["tell"] = async (config, history, ours, stop) => {
    const isCut = (): boolean => stop.aborted
    const from = upTo(ours.epoch)
    // The first only asks how far the hub is.
    const rows = from.fold<ReadonlyArray<SessionRow>>(
      () => [],
      (f) => fitting(ours.after(f, MOST_SESSION_ROWS)),
    )
    if (isCut() || (from.isSome() && rows.length === 0)) return
    const said = await ask({
      ...{ hub: config.hub, path: "v1/history", credential: Option(config.credential) },
      ...{
        body: bodyOf(history, { epoch: ours.epoch, after: from.getOrElse(() => 0), rows }),
        stop,
        limitMs: LIMIT_MS,
      },
    })
    if (isCut()) return
    const goesOn = said
      .flatMap((v) => historyAnswerIn(v).mapLeft((e) => new Error(`the hub's answer is no good: ${e.message}`)))
      .fold(
        // One that refused it will do so again. One that could not be reached, or that broke, may be there soon.
        (e) => failed(e.message, statusOf(e).exists((s) => s < 500) ? againMs : 0),
        ({ epoch, sessions }) =>
          epoch !== history
            ? failed("the hub's answer is about another history", againMs)
            : Option(sessions).fold(
                () => failed("the hub doesn't take the sessions", againMs),
                (kept) => heard(from, Option(rows.at(-1)?.seq), ours, kept),
              ),
      )
    if (goesOn) await talk(config, history, ours, stop)
  }
  return {
    upTo,
    tell: (...asked) => talk(...asked).catch((e: unknown) => void failed(because(e as Error).message, againMs)),
    isDue: () => performance.now() >= notBefore.get(),
    forget: () => {
      notBefore.set(0)
      fault.set(None())
      place.set(None())
    },
    fault: () => fault.get(),
  }
}
