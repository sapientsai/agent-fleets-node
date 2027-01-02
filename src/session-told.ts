/**
 * What the hub may be told of the sessions, when the machine's owner turned `tellSessions` on. It touches nothing. This is the one place
 * where a row for the hub is made, and it names each key that goes in. So the folder, the branch and the clone stay here, and a fact
 * that is added to the index later is not told until somebody adds it here too.
 */
import { isAbsolute, resolve } from "node:path"

import { type Either, Map, type Option, Set } from "functype"

import { type SessionRow, sessionRowIn } from "./contract"
import { nearestIn } from "./find"
import type { Project } from "./local"
import type { Session } from "./session-db"
import { type ModelTokens, together } from "./session-lines"

/** A row with no number yet. */
export type Unnumbered = Omit<SessionRow, "seq">
/** Why some have no row. */
export type LeftOut = {
  /** No line of theirs has a time of its own, and no helper of theirs has one. */
  readonly noTime: number
  /** Another file has the same id, and was active later. */
  readonly sameId: number
  /** They have no id, or something in them that the contract doesn't take. */
  readonly odd: number
}
export type Tellable = { readonly rows: ReadonlyArray<Unnumbered>; readonly leftOut: LeftOut }

/** Such as `/srv/models/a.gguf`. A program can call a model on the machine itself so, and a folder is never told. */
const PATH = /^[/.]|:\//
/** Those whose name is a path go together under none. */
const toldTokens = (all: ReadonlyArray<ModelTokens>): ReadonlyArray<ModelTokens> => {
  const named = all.map((t) => (t.model !== null && PATH.test(t.model) ? { ...t, model: null } : t))
  return together([named], all.length)
}
/** The name that the owner gave the nearest folder above, or the folder itself. */
const projectOf = (folder: string, names: Map<string, string>): Option<string> =>
  nearestIn(Set(names.keys()), resolve(folder)).flatMap((dir) => names.get(dir))
const rowOf = (s: Session, names: Map<string, string>): Either<Error, Unnumbered> => {
  const project =
    s.folder !== null && isAbsolute(s.folder)
      ? projectOf(s.folder, names).fold(
          () => ({}),
          (name) => ({ project: name }),
        )
      : {}
  const row = {
    ...{ agent: s.agent, id: s.id, startedAt: s.startedAt, lastAt: s.lastAt, last: s.last, startedBy: s.startedBy },
    ...{ asked: s.asked, replies: s.replies, helpers: s.helpers },
    tokens: toldTokens(s.tokens).map(({ model, input, output, cacheRead, cacheWrite5m, cacheWrite1h, cacheWrite }) => ({
      ...{ model, input, output, cacheRead, cacheWrite5m, cacheWrite1h, cacheWrite },
    })),
    ...project,
    ...(s.timesFrom === undefined ? {} : { timesFrom: s.timesFrom }),
  }
  // Any number will do for the check.
  return sessionRowIn({ seq: 1, ...row }).map(({ seq: _, ...checked }) => checked)
}
/** They come with the last active first, and that is the order of the rows too. */
export const tellable = (sessions: ReadonlyArray<Session>, projects: ReadonlyArray<Project>): Tellable => {
  const names = Map(projects.map(({ name, path }) => [path, name] as const))
  const timed = sessions.filter((s) => s.lastAt !== null)
  const made = timed.flatMap((s) =>
    rowOf(s, names).fold<ReadonlyArray<Unnumbered>>(
      () => [],
      (row) => [row],
    ),
  )
  const byId = Map(made.toReversed().map((row) => [`${row.agent}/${row.id}`, row] as const))
  const rows = made.filter((row) => byId.get(`${row.agent}/${row.id}`).contains(row))
  return {
    rows,
    leftOut: {
      ...{ noTime: sessions.length - timed.length, sameId: made.length - rows.length, odd: timed.length - made.length },
    },
  }
}
