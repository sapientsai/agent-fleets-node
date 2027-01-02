/**
 * Where the sessions of Antigravity's command line were begun, and which of them help another. Their own files don't say it, and the
 * program's list of them does, in `conversation_summaries.db`. That list also has a title and the first words of each. These are never
 * selected, and nothing else of it is.
 */
import type { Stats } from "node:fs"
import { lstat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { type Either, Left, List, Map, Option, Right, Try } from "functype"

import { isAbsent } from "./clone"
import { numberIn, readUrl } from "./database"
import { because } from "./files"
import { isShownPath } from "./find"
import { idIn } from "./session-lines"

export const ANTIGRAVITY = "antigravity"
/** In the home folder. */
export const ANTIGRAVITY_DIR = ".gemini/antigravity-cli"
const LIST = "conversation_summaries.db"
/** About 8,000 sessions, by the files that were seen. It is read in one go, and nothing else runs meanwhile. */
export const MOST_LIST_BYTES = 64 * 1024 * 1024

export type Origin = { readonly folder: Option<string>; readonly parent: Option<string> }
export type Origins = Map<string, Origin>

const READ = `
  SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries
  WHERE conversation_id IN (SELECT value FROM json_each(?))
`
/** A view can hold a query that never ends, and nothing else would run meanwhile. One that a module makes has no page of its own. */
const IS_PLAIN = `
  SELECT count(*) AS n FROM sqlite_schema WHERE name = 'conversation_summaries' AND type = 'table' AND rootpage > 0
`
/** It throws for any address but one of a file on this machine. */
const pathIn = (address: unknown): Option<string> =>
  Try(() => fileURLToPath(String(address)))
    .toOption()
    .filter(isShownPath)
    // With no slash at its end, or the clone that it is in would not be found.
    .map((path) => resolve(path))
/** The first address in the list that is a folder on this machine. */
const folderIn = (addresses: unknown): Option<string> =>
  Try(() => JSON.parse(String(addresses)) as unknown)
    .toOption()
    .flatMap((all) =>
      List(Array.isArray(all) ? (all as ReadonlyArray<unknown>) : [])
        .flatMap((a) => pathIn(a).toArray())
        .headOption(),
    )
const originIn = (row: Readonly<Record<string, unknown>>): Origin => ({
  folder: folderIn(row.workspace_uris),
  parent: idIn(row.parent_conversation_id).filter((parent) => parent !== row.conversation_id),
})

const faultOf = (s: Stats, uid: number): Option<string> =>
  Option(
    !s.isFile()
      ? "it is not a file"
      : s.uid !== uid
        ? "another user owns it"
        : s.size > MOST_LIST_BYTES
          ? "it is too large"
          : undefined,
  )
/** The program can have it open. Only `immutable` keeps SQLite from making files beside it, and then the newest rows can be missed. */
const readAt = (path: string, ids: ReadonlyArray<string>): Either<Error, Origins> => {
  const url = pathToFileURL(path)
  url.searchParams.set("immutable", "1")
  return readUrl(url, (db) =>
    numberIn(db, IS_PLAIN) === 1
      ? Right<Error, Origins>(
          Map(
            db
              .prepare(READ)
              .all(JSON.stringify(ids))
              .map((row) => [String(row.conversation_id), originIn(row)] as const),
          ),
        )
      : Left<Error, Origins>(new Error("it has no plain table of sessions")),
  ).flatMap((read) => read)
}
/** Of these sessions. One that is not in the list yet is not in the answer, and with no list none is. */
export const originsOf = async (
  home: string,
  ids: ReadonlyArray<string>,
  uid: number,
): Promise<Either<Error, Origins>> => {
  const path = join(home, ANTIGRAVITY_DIR, LIST)
  return (await Try.fromPromise(lstat(path)))
    .fold<Either<Error, Origins>>(
      (e) => (isAbsent(e) ? Right(Map<string, Origin>([])) : Left(because(e))),
      (s) =>
        faultOf(s, uid).fold(
          () => readAt(path, ids),
          (why) => Left(new Error(why)),
        ),
    )
    .mapLeft((e) => new Error(`${ANTIGRAVITY_DIR}/${LIST}: ${e.message}`))
}
