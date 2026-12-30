/**
 * Looks at what an agent program is set up with: its rule files, skills, commands, subagents, plugins and tool servers. Only names and
 * hashes come out of here, because what is in these files is its owner's, and some of it is secret. No message repeats any of it.
 */
import { createHash } from "node:crypto"
import { constants, type Dirent, type Stats } from "node:fs"
import { type FileHandle, stat } from "node:fs/promises"
import { join, relative } from "node:path"

import { type Either, Left, List, None, Option, Ref, Right, Set, Try } from "functype"

import { isAbsent, type LookAt, type Read, readWith } from "./clone"
import {
  AGENT_COMMAND,
  AGENT_PLUGIN,
  AGENT_RULE,
  AGENT_SERVER,
  AGENT_SKILL,
  AGENT_SUBAGENT,
  type Detail,
} from "./facts"
import { because, jsonIn } from "./files"
import { shown } from "./find"
import { entriesOf, folderFault, inTurn, type Looking, ownUid, watch } from "./look"
import { serversIn } from "./toml"

export type SetupLimits = {
  readonly entries: number
  readonly hashBytes: number
  readonly jsonBytes: number
  readonly tomlBytes: number
  readonly ms: number
}
const MB = 1024 * 1024
export const SETUP_LIMITS: SetupLimits = { entries: 500, hashBytes: MB, jsonBytes: 8 * MB, tomlBytes: MB, ms: 5000 }
const MOST_NAME = 256
const MOST_DEPTH = 4
const MOST_VERSION = 128
/** A link is followed here. Without O_NONBLOCK, opening a pipe would wait for ever. */
const FLAGS = constants.O_RDONLY | constants.O_NONBLOCK

export type Thing = {
  readonly kind: string
  readonly name: string
  readonly value: Option<string>
  readonly detail: Detail
}
/** All things of one kind that one agent program has. */
export type Part = { readonly agent: string; readonly kind: string }
/** One look, also one that could not finish. */
export type SetupLook = {
  readonly at: number
  readonly found: ReadonlyArray<Thing>
  /** Why a part could not be read whole. */
  readonly why: Option<string>
  /** Those that were read whole. Only of these can it be said what is not there any more. */
  readonly whole: ReadonlyArray<Part>
}
type Json = Readonly<Record<string, unknown>>
const recordIn = (v: unknown): Json => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {})
const textIn = (v: unknown): Option<string> => Option(typeof v === "string" ? v : undefined)
/** What a part does with what it reads. */
type Taking = {
  readonly keep: (name: string, value?: Option<string>, detail?: Detail) => void
  readonly fault: (path: string, e: Error) => void
  readonly goesOn: () => boolean
}
type Job = Part & { readonly take: (t: Taking) => Promise<void> }

const bytesOf = async (file: FileHandle, size: number): Promise<Buffer> => {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(size), 0, size, 0)
  return buffer.subarray(0, bytesRead)
}
const typeOf = (hasCommand: boolean, hasAddress: boolean): Detail =>
  hasCommand ? { type: "program" } : hasAddress ? { type: "address" } : {}

export const lookAtSetup = (
  at: number,
  home: string,
  mayGoOn: () => boolean,
  stop: AbortSignal,
  {
    limits = SETUP_LIMITS,
    uid = ownUid(),
    lookAt = stat,
  }: { readonly limits?: SetupLimits; readonly uid?: number; readonly lookAt?: LookAt } = {},
): Looking<SetupLook> => {
  const found = Ref(List<Thing>([]))
  const whole = Ref(List<Part>([]))
  const { goesOn, say, why: whyNot, isLate, until } = watch(limits.ms, mayGoOn, stop)

  /** What a path leads to, when that is this user's. What is another's is passed over, as if it were not there. */
  const mineAt = async (path: string): Promise<Read<Stats>> =>
    (await Try.fromPromise(lookAt(path))).fold<Read<Stats>>(
      (e) => (isAbsent(e) ? Right(None()) : Left(because(e))),
      (s) => Right(Option(s).filter((there) => there.uid === uid)),
    )
  const readMine = async <T>(
    path: string,
    use: (file: FileHandle, size: number) => Promise<Read<T>>,
  ): Promise<Read<T>> =>
    (await mineAt(path)).fold<Promise<Read<T>>>(
      (e) => Promise.resolve(Left(e)),
      (there) => (there.exists((s) => s.isFile()) ? readWith(path, use, FLAGS) : Promise.resolve(Right(None()))),
    )
  type Hash = { readonly hash: Option<string> }
  const hashAt = (path: string): Promise<Read<Hash>> =>
    readMine<Hash>(path, async (file, size) => {
      if (size > limits.hashBytes) return Right(Option({ hash: None() }))
      const hash = createHash("sha256")
        .update(await bytesOf(file, size))
        .digest("hex")
        .slice(0, 16)
      return Right(Option({ hash: Option(hash) }))
    })
  const textAt = (path: string, most: number): Promise<Read> =>
    readMine(path, async (file, size) =>
      size > most
        ? Left(new Error(`it is over ${most / MB} MB`))
        : Right(Option((await bytesOf(file, size)).toString("utf8"))),
    )
  /** An empty one when there is no such file. */
  const jsonAt = async (path: string): Promise<Either<Error, Json>> =>
    (await textAt(path, limits.jsonBytes)).flatMap((read) =>
      read.fold<Either<Error, Json>>(
        () => Right({}),
        (text) => jsonIn(text).map(recordIn),
      ),
    )

  /** True when there is such a file. */
  const takeHash = async (t: Taking, path: string, name: string, detail: Detail = {}): Promise<boolean> => {
    if (!t.goesOn()) return false
    return (await hashAt(path)).fold(
      (e) => {
        t.fault(path, e)
        return false
      },
      (read) => {
        read.forEach(({ hash }) => t.keep(name, hash, detail))
        return read.isSome()
      },
    )
  }
  /** What a folder of this user has, by name. None at all when there is no such folder. */
  const entriesIn = async (t: Taking, dir: string): Promise<ReadonlyArray<Dirent>> => {
    const listed = async (): Promise<ReadonlyArray<Dirent>> => {
      const s = await lookAt(dir)
      if (!s.isDirectory()) return []
      if (s.uid !== uid) {
        t.fault(dir, new Error("another user owns it"))
        return []
      }
      return Array.fromAsync(entriesOf(dir, t.goesOn))
    }
    return (await Try.fromPromise(listed())).fold<ReadonlyArray<Dirent>>(
      (e) => {
        if (!isAbsent(e)) t.fault(dir, because(e))
        return []
      },
      (entries) => entries.toSorted((a, b) => (a.name < b.name ? -1 : 1)),
    )
  }
  const takeTexts = async (t: Taking, dir: string, nameOf: (file: string) => string): Promise<void> =>
    inTurn(
      (await entriesIn(t, dir)).filter((entry) => entry.name.endsWith(".md")),
      ({ name }) => takeHash(t, join(dir, name), nameOf(name)),
    )
  /** Those in the folders below as well, each by its path from `top`. No folder twice, or a link to one above would go round. */
  const takeTextsBelow = async (t: Taking, top: string, nameOf: (file: string) => string): Promise<void> => {
    const seen = Ref(Set<string>([]))
    /** Whether it is a folder of this user that was not gone through yet. */
    const isNew = async (dir: string): Promise<boolean> =>
      (await mineAt(dir)).fold(
        (e) => {
          t.fault(dir, e)
          return false
        },
        (there) => {
          const id = there.filter((s) => s.isDirectory()).map((s) => `${s.dev}:${s.ino}`)
          const isIt = id.exists((d) => !seen.get().has(d))
          id.forEach((d) => void seen.set(seen.get().add(d)))
          return isIt
        },
      )
    const visit = async (dir: string, depth: number): Promise<void> => {
      if (!t.goesOn()) return
      const entries = await entriesIn(t, dir)
      await inTurn(entries, async ({ name }) => {
        if (name.endsWith(".md")) await takeHash(t, join(dir, name), nameOf(relative(top, join(dir, name))))
      })
      await inTurn(entries, async (entry) => {
        if (depth < MOST_DEPTH && (entry.isDirectory() || entry.isSymbolicLink()))
          await visitNew(join(dir, entry.name), depth + 1)
      })
    }
    const visitNew = async (dir: string, depth: number): Promise<void> => {
      if (t.goesOn() && (await isNew(dir))) await visit(dir, depth)
    }
    // The first is looked at in any case, since it is told when it is another user's.
    await isNew(top)
    await visit(top, 0)
  }
  /** You call a command and a subagent by its name with no ending. */
  const bare = (file: string): string => file.slice(0, -".md".length)
  const takeSkills = async (t: Taking, dir: string): Promise<void> =>
    inTurn(await entriesIn(t, dir), async ({ name }) => {
      if (!t.goesOn()) return
      const path = join(dir, name)
      await (
        await mineAt(path)
      ).foldAsync(
        (e) => Promise.resolve(t.fault(path, e)),
        async (there) => {
          if (there.exists((s) => s.isDirectory())) await takeHash(t, join(path, "SKILL.md"), name)
        },
      )
    })
  const takeJson = async (t: Taking, path: string, use: (v: Json) => void): Promise<void> => {
    if (!t.goesOn()) return
    ;(await jsonAt(path)).fold((e) => t.fault(path, e), use)
  }
  const takeServers = (t: Taking, path: string): Promise<void> =>
    takeJson(t, path, ({ mcpServers }) =>
      Object.entries(recordIn(mcpServers)).forEach(([name, given]) => {
        const { command, url } = recordIn(given)
        t.keep(name, None(), typeOf(typeof command === "string", typeof url === "string"))
      }),
    )
  const takePlugins = async (t: Taking, dir: string): Promise<void> => {
    // One that can't be read is told of with the tool servers, and costs no plugin.
    const settings = (await jsonAt(join(dir, "settings.json"))).getOrElse((): Json => ({}))
    const enabled = recordIn(settings.enabledPlugins)
    await takeJson(t, join(dir, "plugins", "installed_plugins.json"), ({ plugins }) =>
      Object.entries(recordIn(plugins)).forEach(([name, installed]) => {
        const { version } = recordIn(Array.isArray(installed) ? (installed as ReadonlyArray<unknown>)[0] : undefined)
        const isOn = Object.hasOwn(enabled, name) ? enabled[name] : undefined
        t.keep(
          name,
          textIn(version).filter((v) => v.length <= MOST_VERSION),
          typeof isOn === "boolean" ? { enabled: isOn } : {},
        )
      }),
    )
  }
  const takeTomlServers = async (t: Taking, path: string): Promise<void> => {
    if (!t.goesOn()) return
    ;(await textAt(path, limits.tomlBytes))
      .flatMap((read) =>
        Try(() => serversIn(read.getOrElse(() => ""))).toEither(() => new Error("it is too much to take in")),
      )
      .fold(
        (e) => t.fault(path, e),
        (servers) =>
          servers.forEach(({ name, hasCommand, hasAddress }) => t.keep(name, None(), typeOf(hasCommand, hasAddress))),
      )
  }

  const jobsOf = (claude: string, codex: string): ReadonlyArray<Job> => [
    {
      ...{ agent: "claude", kind: AGENT_RULE },
      take: async (t) => {
        await takeHash(t, join(claude, "CLAUDE.md"), "CLAUDE.md")
        // With its folder, or one named CLAUDE.md there would be taken for the other.
        await takeTextsBelow(t, join(claude, "rules"), (file) => `rules/${file}`)
      },
    },
    { agent: "claude", kind: AGENT_SKILL, take: (t) => takeSkills(t, join(claude, "skills")) },
    { agent: "claude", kind: AGENT_COMMAND, take: (t) => takeTexts(t, join(claude, "commands"), bare) },
    { agent: "claude", kind: AGENT_SUBAGENT, take: (t) => takeTextsBelow(t, join(claude, "agents"), bare) },
    { agent: "claude", kind: AGENT_PLUGIN, take: (t) => takePlugins(t, claude) },
    {
      ...{ agent: "claude", kind: AGENT_SERVER },
      take: async (t) => {
        await takeServers(t, join(home, ".claude.json"))
        await takeServers(t, join(claude, "settings.json"))
      },
    },
    {
      ...{ agent: "codex", kind: AGENT_RULE },
      take: async (t) => {
        const isOverridden = await takeHash(t, join(codex, "AGENTS.override.md"), "AGENTS.override.md")
        await takeHash(t, join(codex, "AGENTS.md"), "AGENTS.md", isOverridden ? { overridden: true } : {})
      },
    },
    {
      ...{ agent: "codex", kind: AGENT_SKILL },
      take: async (t) => {
        // The one folder that is not the program's own. What holds for that holds for this.
        const dir = join(home, ".agents")
        await (
          await folderFault(dir, uid, lookAt)
        ).foldAsync(
          () => takeSkills(t, join(dir, "skills")),
          (why) => Promise.resolve(t.fault(dir, new Error(why))),
        )
        await takeSkills(t, join(codex, "skills"))
      },
    },
    { agent: "codex", kind: AGENT_COMMAND, take: (t) => takeTexts(t, join(codex, "prompts"), bare) },
    { agent: "codex", kind: AGENT_SERVER, take: (t) => takeTomlServers(t, join(codex, "config.toml")) },
  ]
  const run = async ({ agent, kind, take }: Job): Promise<void> => {
    if (!goesOn()) return
    const names = Ref(Set<string>([]))
    const isWhole = Ref(true)
    const isFull = Ref(false)
    const fail = (why: string): void => {
      isWhole.set(false)
      // After the time is up this is told nowhere, and what is late says nothing new.
      if (!isLate()) say(why)
    }
    const dir = join(home, `.${agent}`)
    const t: Taking = {
      goesOn: () => goesOn() && !isFull.get(),
      fault: (path, e) => fail(`${shown(path.slice(home.length + 1))}: ${e.message}`),
      keep: (name, value = None(), detail = {}) => {
        // The first of a name counts, when two files have it.
        if (isFull.get() || isLate() || names.get().has(name) || name === "" || name.length > MOST_NAME) return
        if (names.get().size >= limits.entries) {
          isFull.set(true)
          return fail(`there are over ${limits.entries} of the kind ${kind} for ${agent}`)
        }
        names.set(names.get().add(name))
        found.set(found.get().add({ kind, name: `${agent}/${name}`, value, detail }))
      },
    }
    const fault = await folderFault(dir, uid, lookAt)
    await fault.foldAsync(
      () => take(t),
      (why) => Promise.resolve(fail(`.${agent}: ${why}`)),
    )
    if (goesOn() && isWhole.get()) whole.set(whole.get().add({ agent, kind }))
  }
  return until(inTurn(jobsOf(join(home, ".claude"), join(home, ".codex")), run), () => ({
    ...{ at, found: found.get().toArray(), why: whyNot(), whole: whole.get().toArray() },
  }))
}
