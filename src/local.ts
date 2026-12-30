/**
 * `local.json`: what this machine does of its own accord. Its owner writes it, and this program never does. It is apart from
 * `policy.json`, because 0.1.0 refuses that whole file for a key that it doesn't know, and an update can be rolled back to it.
 */
import { join } from "node:path"

import { type Either, Left, Right } from "functype"

import { jsonIn, type Places, readOwnIfThere } from "./files"
import { isFullPath } from "./find"

export type Local = {
  readonly history: boolean
  readonly tools: boolean
  readonly inventory: boolean
  /** Folders in which tools are looked for as well. Only those that are right. */
  readonly toolDirs: ReadonlyArray<string>
  /** What is wrong with the others, each by its place. They turn nothing else off. */
  readonly toolDirFaults: ReadonlyArray<string>
  /** The rules, each still to be checked. */
  readonly heal: ReadonlyArray<unknown>
  /** Keys in the file that this version doesn't know: a newer one may, or the name is a mistake. */
  readonly unknown: ReadonlyArray<string>
}
const NO_FILE: Local = {
  history: true,
  tools: true,
  inventory: true,
  toolDirs: [],
  toolDirFaults: [],
  heal: [],
  unknown: [],
}
const KEYS = ["localVersion", "history", "tools", "inventory", "toolDirs", "heal"]
const MOST_TOOL_DIRS = 8
const PLAIN = /^[A-Za-z][A-Za-z0-9-]{0,62}$/

type Dirs = Pick<Local, "toolDirs" | "toolDirFaults">
const dirsIn = (v: unknown): Dirs => {
  if (!Array.isArray(v) || v.length > MOST_TOOL_DIRS)
    return { toolDirs: [], toolDirFaults: [`toolDirs: it is not a list of at most ${MOST_TOOL_DIRS} folders`] }
  const given: ReadonlyArray<unknown> = v
  return {
    toolDirs: given.filter(isFullPath),
    toolDirFaults: given.flatMap((d, i) => (isFullPath(d) ? [] : [`toolDirs[${i}]: it is not a full path`])),
  }
}
export const localIn = (v: unknown): Either<Error, Local> => {
  if (typeof v !== "object" || v === null || !("localVersion" in v) || v.localVersion !== 1)
    return Left(new Error("it is not a version 1 file"))
  const {
    history = true,
    tools = true,
    inventory = true,
    toolDirs = [],
    heal = [],
  } = v as Readonly<Record<string, unknown>>
  if (typeof history !== "boolean" || typeof tools !== "boolean" || typeof inventory !== "boolean")
    return Left(new Error("history, tools and inventory must be true or false"))
  if (!Array.isArray(heal)) return Left(new Error("heal must be a list"))
  const unknown = Object.keys(v)
    .filter((k) => !KEYS.includes(k))
    // One that is no plain name could move a cursor, so it is not told.
    .map((k) => (PLAIN.test(k) ? k : "one that is no plain name"))
  return Right({ history, tools, inventory, ...dirsIn(toolDirs), heal, unknown })
}
export const localPath = (places: Places): string => join(places.config, "local.json")
export const loadLocal = (places: Places): Either<Error, Local> =>
  readOwnIfThere(localPath(places), false)
    .flatMap((read) =>
      read.fold<Either<Error, Local>>(
        () => Right(NO_FILE),
        (text) => jsonIn(text).flatMap(localIn),
      ),
    )
    .mapLeft((e) => new Error(`local.json can't be used: ${e.message}`))
