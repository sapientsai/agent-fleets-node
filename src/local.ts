/**
 * `local.json`: what this machine does of its own accord. Its owner writes it, and this program never does. It is apart from
 * `policy.json`, because 0.1.0 refuses that whole file for a key that it doesn't know, and an update can be rolled back to it.
 */
import { createHash } from "node:crypto"
import { join, resolve } from "node:path"

import { type Either, Left, Option, Right } from "functype"

import { JOB } from "./contract"
import { jsonIn, type Places, readOwnIfThere } from "./files"
import { isFullPath, isShownPath } from "./find"

/** A project whose name may be told to the hub: the name that the owner wrote, for all that is in this folder. */
export type Project = { readonly name: string; readonly path: string }
export type Local = {
  readonly history: boolean
  readonly tools: boolean
  readonly inventory: boolean
  /** Whether it is looked at what the agent programs are set up with. */
  readonly agentSetup: boolean
  /** Whether their sessions are counted. */
  readonly agentSessions: boolean
  /** Whether they are also read, for numbers and ids that stay on this machine. It needs `inventory` and `agentSessions` too. */
  readonly sessionIndex: boolean
  /** Whether the hub is told what was read, a row for each session. It needs `sessionIndex`. */
  readonly tellSessions: boolean
  /** Those that the hub may be told by name, and what is wrong with the others. */
  readonly projects: ReadonlyArray<Project>
  readonly projectFaults: ReadonlyArray<string>
  /** Whether it is noted which of them run now. */
  readonly agentRunning: boolean
  /** Whether the hub is told how many of these there are. Never which. */
  readonly counts: boolean
  /** Folders in which tools are looked for as well. Only those that are right. */
  readonly toolDirs: ReadonlyArray<string>
  /** What is wrong with the others, each by its place. They turn nothing else off. */
  readonly toolDirFaults: ReadonlyArray<string>
  /** Folders in which git clones are looked for, and what is wrong with the others. With none, nothing is looked for. */
  readonly repoDirs: ReadonlyArray<string>
  readonly repoDirFaults: ReadonlyArray<string>
  /** The rules, each still to be checked. */
  readonly heal: ReadonlyArray<unknown>
  /** Keys in the file that this version doesn't know: a newer one may, or the name is a mistake. */
  readonly unknown: ReadonlyArray<string>
}
/** What `counts` is when nobody says. */
const COUNTS_UNLESS_SAID = true
const NO_FILE: Local = {
  history: true,
  tools: true,
  inventory: true,
  agentSetup: true,
  agentSessions: true,
  sessionIndex: false,
  tellSessions: false,
  projects: [],
  projectFaults: [],
  agentRunning: true,
  counts: COUNTS_UNLESS_SAID,
  toolDirs: [],
  toolDirFaults: [],
  repoDirs: [],
  repoDirFaults: [],
  heal: [],
  unknown: [],
}
const KEYS = [
  "localVersion",
  "history",
  "tools",
  "inventory",
  "agentSetup",
  "agentSessions",
  "sessionIndex",
  "tellSessions",
  "projects",
  "agentRunning",
  "counts",
  "toolDirs",
  "repoDirs",
  "heal",
]
const MOST_DIRS = 8
const MOST_PROJECTS = 32
const PLAIN = /^[A-Za-z][A-Za-z0-9-]{0,62}$/

type Dirs = { readonly good: ReadonlyArray<string>; readonly faults: ReadonlyArray<string> }
const dirsIn = (key: string, v: unknown, isGood: (d: unknown) => d is string): Dirs => {
  if (!Array.isArray(v) || v.length > MOST_DIRS)
    return { good: [], faults: [`${key}: it is not a list of at most ${MOST_DIRS} folders`] }
  const given: ReadonlyArray<unknown> = v
  return {
    good: given.filter(isGood),
    faults: given.flatMap((d, i) => (isGood(d) ? [] : [`${key}[${i}]: it is not a full path`])),
  }
}
const toolDirsIn = (v: unknown): Pick<Local, "toolDirs" | "toolDirFaults"> => {
  const { good, faults } = dirsIn("toolDirs", v, isFullPath)
  return { toolDirs: good, toolDirFaults: faults }
}
const repoDirsIn = (v: unknown): Pick<Local, "repoDirs" | "repoDirFaults"> => {
  const { good, faults } = dirsIn("repoDirs", v, isShownPath)
  // Written in one way, so that what is in it can be told by its path.
  return { repoDirs: good.map((d) => resolve(d)), repoDirFaults: faults }
}
/** What is wrong with one, if anything. What is in it is not told. */
const projectFault = (v: unknown): Option<string> => {
  if (typeof v !== "object" || v === null || !("name" in v) || !("path" in v))
    return Option("it needs a name and a path")
  if (typeof v.name !== "string" || !JOB.test(v.name))
    return Option("its name must be 1 to 63 small letters, digits and dashes")
  return Option(isShownPath(v.path) ? undefined : "its path is not a full path")
}
const projectsIn = (v: unknown): Pick<Local, "projects" | "projectFaults"> => {
  if (!Array.isArray(v) || v.length > MOST_PROJECTS)
    return { projects: [], projectFaults: [`projects: it is not a list of at most ${MOST_PROJECTS} projects`] }
  const given: ReadonlyArray<unknown> = v
  return given.reduce<Pick<Local, "projects" | "projectFaults">>(
    ({ projects, projectFaults }, one, i) => {
      const bad = (why: string) => ({ projects, projectFaults: projectFaults.concat(`projects[${i}]: ${why}`) })
      return projectFault(one).fold(() => {
        const { name, path } = one as Project
        const project = { name, path: resolve(path) }
        return projects.some((p) => p.path === project.path)
          ? bad("another one has the same path")
          : { projects: projects.concat(project), projectFaults }
      }, bad)
    },
    { projects: [], projectFaults: [] },
  )
}
export const localIn = (v: unknown): Either<Error, Local> => {
  if (typeof v !== "object" || v === null || !("localVersion" in v) || v.localVersion !== 1)
    return Left(new Error("it is not a version 1 file"))
  const {
    history = true,
    tools = true,
    inventory = true,
    agentSetup = true,
    agentSessions = true,
    sessionIndex = false,
    tellSessions = false,
    projects = [],
    agentRunning = true,
    counts = COUNTS_UNLESS_SAID,
    toolDirs = [],
    repoDirs = [],
    heal = [],
  } = v as Readonly<Record<string, unknown>>
  if (typeof history !== "boolean" || typeof tools !== "boolean" || typeof inventory !== "boolean")
    return Left(new Error("history, tools and inventory must be true or false"))
  if (typeof agentSetup !== "boolean") return Left(new Error("agentSetup must be true or false"))
  if (typeof agentSessions !== "boolean") return Left(new Error("agentSessions must be true or false"))
  if (typeof sessionIndex !== "boolean") return Left(new Error("sessionIndex must be true or false"))
  if (typeof tellSessions !== "boolean") return Left(new Error("tellSessions must be true or false"))
  if (typeof agentRunning !== "boolean") return Left(new Error("agentRunning must be true or false"))
  if (typeof counts !== "boolean") return Left(new Error("counts must be true or false"))
  if (!Array.isArray(heal)) return Left(new Error("heal must be a list"))
  const unknown = Object.keys(v)
    .filter((k) => !KEYS.includes(k))
    // One that is no plain name could move a cursor, so it is not told.
    .map((k) => (PLAIN.test(k) ? k : "one that is no plain name"))
  return Right({
    ...{ history, tools, inventory, agentSetup, agentSessions, sessionIndex, tellSessions, agentRunning },
    ...{ counts, heal, unknown },
    ...projectsIn(projects),
    ...toolDirsIn(toolDirs),
    ...repoDirsIn(repoDirs),
  })
}
/** The sessions are read only among those that are counted. */
export const isIndexed = (l: Pick<Local, "inventory" | "agentSessions" | "sessionIndex">): boolean =>
  l.sessionIndex && l.inventory && l.agentSessions
/** And the hub is told only what is read. */
export const tellsSessions = (
  l: Pick<Local, "inventory" | "agentSessions" | "sessionIndex" | "tellSessions">,
): boolean => l.tellSessions && isIndexed(l)
export const localPath = (places: Places): string => join(places.config, "local.json")
/** What of it is on, for `fleet-node status`, which must tell what the running node goes by and not what the file says since. */
export type Switches = Pick<
  Local,
  "inventory" | "agentSetup" | "agentSessions" | "sessionIndex" | "tellSessions" | "agentRunning"
> & {
  readonly clones: boolean
}
export const switchesOf = ({
  inventory,
  agentSetup,
  agentSessions,
  sessionIndex,
  tellSessions,
  agentRunning,
  repoDirs,
}: Local): Switches => ({
  ...{ inventory, agentSetup, agentSessions, sessionIndex, tellSessions, agentRunning, clones: repoDirs.length > 0 },
})
/** The file as it is now. The mark is another one for each other text, and has nothing of the text in it. */
export type LocalRead = { readonly mark: string; readonly local: Either<Error, Local> }
export const readLocal = (places: Places): LocalRead => {
  const read = readOwnIfThere(localPath(places), false)
  const mark = read.fold(
    () => "not read",
    (there) =>
      there.fold(
        () => "no file",
        (text) => createHash("sha256").update(text).digest("hex"),
      ),
  )
  const local = read
    .flatMap((there) =>
      there.fold<Either<Error, Local>>(
        () => Right(NO_FILE),
        (text) => jsonIn(text).flatMap(localIn),
      ),
    )
    .mapLeft((e) => new Error(`local.json can't be used: ${e.message}`))
  return { mark, local }
}
export const loadLocal = (places: Places): Either<Error, Local> => readLocal(places).local
