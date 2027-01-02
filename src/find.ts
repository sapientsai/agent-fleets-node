/**
 * Finds a tool on this machine. A node that runs as a service has a short `PATH`, so the folders where a user's own programs are get
 * looked in too. Only for the tools that are asked for their version: a job or a command gets the `PATH` that it always got.
 */
import { accessSync, constants, realpathSync, type Stats, statSync } from "node:fs"
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path"

import { List, None, Option, type Set, Try } from "functype"

import { because } from "./files"
import { PLAIN_PATH } from "./job"

/** In the home of the node's user, in this order. A shim comes last, since it stands for a program that can be somewhere else. */
const HOME_DIRS = [
  ...[".local/bin", "bin", ".cargo/bin", ".bun/bin", ".deno/bin", ".opencode/bin", ".npm-global/bin"],
  // pnpm keeps them in `bin` since version 11, and right in the folder before that.
  ...[".local/share/pnpm/bin", ".local/share/pnpm", "Library/pnpm/bin", "Library/pnpm", ".local/share/mise/shims"],
]
export const SYSTEM_DIRS: ReadonlyArray<string> = ["/opt/homebrew/bin", "/snap/bin"]
const EVERYBODY_WRITES = 0o002
const GROUP_WRITES = 0o020
const ROOT = 0
/** The group of those who can become root on macOS. Homebrew lets it write in its folder. */
const MAC_ADMIN = 80

/** Who asks, and on which system. */
export type Asker = { readonly uid: number; readonly platform: NodeJS.Platform }
const asker = (): Asker => ({ uid: Option(process.getuid?.()).getOrElse(() => ROOT), platform: process.platform })
type Rights = Pick<Stats, "uid" | "gid" | "mode">
/** Who can write there could make the node run anything. Root and this user can do that already. */
const ownerFault = ({ uid, mode }: Rights, me: Asker): Option<string> =>
  Option(
    uid !== me.uid && uid !== ROOT
      ? "another user owns it"
      : (mode & EVERYBODY_WRITES) !== 0
        ? "everybody can write to it"
        : undefined,
  )
/**
 * Not the check of the node's own folders, which would pass over `/snap/bin` for its owner, and `~/.local/bin` for the group that can
 * write to it on many systems. A user's private group is told by its number only.
 */
export const rightsFault = (s: Rights, me: Asker = asker()): Option<string> =>
  ownerFault(s, me).orElse(() => {
    const isSafe = s.gid === me.uid || s.gid === ROOT || (me.platform === "darwin" && s.gid === MAC_ADMIN)
    return (s.mode & GROUP_WRITES) !== 0 && !isSafe ? Option("a group of others can write to it") : None<string>()
  })
/** Why no tool is looked for in it, if that is so. A link is followed, and the real folder counts. */
export const toolDirFault = (dir: string): Option<string> =>
  Try(() => statSync(dir)).fold(
    (e) => Option(because(e).message),
    (s) => (s.isDirectory() ? rightsFault(s) : Option("it is not a folder")),
  )
/** With no sign in it that a terminal would act on. */
export const shown = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, "?")
/** One that a terminal can show. */
export const isShownPath = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 1024 && isAbsolute(v) && !/[\p{Cc}\p{Cf}]/u.test(v)
/** The folder itself when it is one of these, or else the nearest one above it that is. */
export const nearestIn = (these: Set<string>, folder: string): Option<string> =>
  these.has(folder) ? Option(folder) : dirname(folder) === folder ? None() : nearestIn(these, dirname(folder))
/** One that `PATH` can hold, too. */
export const isFullPath = (v: unknown): v is string => isShownPath(v) && !v.includes(delimiter)

/**
 * A folder of `PATH` is taken as it is, and so is what is in it: the service runs Node and every job from there already, so to check it
 * would guard nothing, and could lose a tool.
 */
export type ToolDir = { readonly dir: string; readonly isOfPath: boolean }
/** Where a tool is looked for, the first first: the folders of `PATH`, those of a user, those of the system, and the owner's. */
export const toolDirs = (
  home: string,
  more: ReadonlyArray<string>,
  system: ReadonlyArray<string> = SYSTEM_DIRS,
): ReadonlyArray<ToolDir> => {
  // A tool is asked in `/`, so that is where a folder that is no full path starts.
  const ofPath = List((process.env.PATH ?? PLAIN_PATH).split(delimiter)).map((d) => resolve("/", d))
  const added = List(HOME_DIRS)
    .map((d) => join(home, d))
    .concat(List(system))
    .concat(List(more))
    .filter((d) => isFullPath(d) && toolDirFault(d).isNone())
  const all = ofPath
    .map((dir) => ({ dir, isOfPath: true }))
    .concat(added.map((dir) => ({ dir, isOfPath: false })))
    .map((d) => ({ ...d, real: Try(() => realpathSync(d.dir)).getOrElse(() => d.dir) }))
    .toArray()
  // Two names for one folder are one, and `PATH` comes first.
  return all
    .filter(({ real }, i) => all.findIndex((d) => d.real === real) === i)
    .map(({ dir, isOfPath }) => ({ dir, isOfPath }))
}
/** The first of that name which this user may run, by its full path. What it links to is what counts, as with a folder. */
export const findTool = (name: string, dirs: ReadonlyArray<ToolDir>): Option<string> =>
  Option(
    dirs
      .map(({ dir, isOfPath }) => ({ path: join(dir, name), isOfPath }))
      .find(({ path, isOfPath }) =>
        Try(() => {
          accessSync(path, constants.X_OK)
          const s = statSync(path)
          return s.isFile() && (isOfPath || ownerFault(s, asker()).isNone())
        }).getOrElse(() => false),
      )?.path,
  )
