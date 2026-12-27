/** Makes one sample a minute of the readings that are taken anyway, and hands them to the store a few at a time. */
import { randomUUID } from "node:crypto"

import type { HostReading } from "fleet-collector"
import { List, None, Option, Ref, type Wire } from "functype"

import type { Sample } from "./contract"
import type { Places } from "./files"
import { type Measured, openStore, type Store } from "./store"

const MINUTE_MS = 60_000
/** A flash card wears out with each write, so there are 288 a day. A crash loses at most this much. */
export const WRITE_EVERY_MS = 5 * MINUTE_MS

type Bytes = Wire<number | null | undefined>
const oneDecimal = (percent: number): number => Math.round(Math.min(100, Math.max(0, percent)) * 10) / 10
/** None when either of the two is not known. */
const shareOf = (used: Bytes, total: Bytes): Option<number> =>
  Option(total)
    .filter((t) => t > 0)
    .flatMap((t) => Option(used).map((u) => oneDecimal((u / t) * 100)))
const highest = (all: ReadonlyArray<Option<number>>): Option<number> => {
  const known = List(all).flatMap((n) => n.toList())
  return Option(known.isEmpty ? undefined : Math.max(...known.toArray()))
}
export const sampleOf = ({ at, cpu, ram, disk, gpu }: HostReading): Measured => {
  const cards = gpu?.devices ?? []
  return {
    at,
    cpu: Option(cpu?.busyPercent).map(oneDecimal).orNull(),
    ram: shareOf(ram?.usedBytes, ram?.totalBytes).orNull(),
    disk: shareOf(disk?.usedBytes, disk?.totalBytes).orNull(),
    gpu: highest(cards.map((c) => Option(c.busyPercent).map(oneDecimal))).orNull(),
    vram: highest(cards.map((c) => shareOf(c.memoryUsedBytes, c.memoryTotalBytes))).orNull(),
  }
}

export type HistoryState = { readonly kept: number; readonly off: Option<string> }
export type History = {
  readonly take: (reading: HostReading) => void
  readonly state: () => HistoryState
  /** Which history it is. The hub knows its samples by this and their `seq`. */
  readonly epoch: string
  /** What is on the disk after this one, the oldest first. None once it is off. */
  readonly after: (seq: number, most: number) => ReadonlyArray<Sample>
  /** Writes what waits, also the minute that is not over. */
  readonly close: () => void
}
/** History that is off, and why. It still has an epoch, because what the machine has is told with it. */
export const noHistory = (why: string): History => ({
  ...{ take: () => undefined, state: () => ({ kept: 0, off: Option(why) }), close: () => undefined },
  ...{ epoch: randomUUID(), after: () => [] },
})
const minuteOf = ({ at }: { readonly at: number }): number => Math.floor(at / MINUTE_MS)

const historyIn = (store: Store, everyMs: number, warn: (text: string) => void): History => {
  const off = Ref(None<string>())
  const kept = Ref(store.kept())
  const last = Ref(store.newestAt.map((at) => minuteOf({ at })))
  /** The newest of the minute that is not over. */
  const current = Ref(None<Measured>())
  const waiting = Ref(List<Measured>([]))
  const wroteAt = Ref(performance.now())
  const turnOff = (why: string): void => {
    off.set(Option(why))
    store.close()
    warn(`no history is kept until the next start: ${why}`)
  }
  const write = (): void => {
    const samples = waiting.get()
    wroteAt.set(performance.now())
    if (samples.isEmpty || off.get().isSome()) return
    waiting.set(List([]))
    store.add(samples.toArray()).fold(
      (e) => turnOff(`history.db can't be written: ${e.message}`),
      () => kept.set(store.kept()),
    )
  }
  const endMinute = (): void => {
    current.get().forEach((s) => {
      waiting.set(waiting.get().add(s))
      last.set(Option(minuteOf(s)))
    })
    current.set(None())
  }
  return {
    take: (reading) => {
      if (off.get().isSome()) return
      const sample = sampleOf(reading)
      if (!current.get().exists((s) => minuteOf(s) === minuteOf(sample))) endMinute()
      // The minute of a run that ended was written with it.
      if (!last.get().contains(minuteOf(sample))) current.set(Option(sample))
      if (performance.now() - wroteAt.get() >= everyMs) write()
    },
    state: () => ({ kept: kept.get(), off: off.get() }),
    epoch: store.epoch,
    after: (seq, most) => {
      if (off.get().isSome()) return []
      return store.after(seq, most).fold(
        (e) => {
          turnOff(`history.db can't be read: ${e.message}`)
          return []
        },
        (samples) => samples,
      )
    },
    close: () => {
      endMinute()
      write()
      if (off.get().isNone()) store.close()
    },
  }
}
/** What it is that keeps the history off is said once, here or when a write fails. */
export const openHistory = (places: Places, everyMs: number, warn: (text: string) => void): History =>
  openStore(places, warn).fold(
    (e) => {
      warn(`no history is kept until the next start: ${e.message}`)
      return noHistory(e.message)
    },
    (store) => historyIn(store, everyMs, warn),
  )
