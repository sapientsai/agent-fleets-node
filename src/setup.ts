/**
 * Looks at what an agent program is set up with: its rule files, skills, commands, subagents, plugins and tool servers. Only names and
 * hashes come out of here, because what is in these files is its owner's, and some of it is secret. No message repeats any of it.
 */
import { createHash } from "node:crypto"
import { constants, type Stats } from "node:fs"
import { type FileHandle, lstat, opendir, stat } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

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
type Looking = {
  /** None when something else began meanwhile, or the node stops. Then it is done again later, from the start. */
  readonly look: Promise<Option<SetupLook>>
  /** Once nothing of it goes on. A disk that doesn't answer can hold that up for ever, and the look not. */
  readonly over: Promise<void>
}
type Json = Readonly<Record<string, unknown>>
const recordIn = (v: unknown): Json => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {})
const textIn = (v: unknown): Option<string> => Option(typeof v === "string" ? v : undefined)
const inTurn = <T>(all: ReadonlyArray<T>, use: (one: T) => Promise<void>): Promise<void> =>
  all.reduce<Promise<void>>(async (before, one) => {
    await before
    await use(one)
  }, Promise.resolve())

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
    uid = Option(process.getuid?.()).getOrElse(() => -1),
    lookAt = stat,
  }: { readonly limits?: SetupLimits; readonly uid?: number; readonly lookAt?: LookAt } = {},
): Looking => {
  const found = Ref(List<Thing>([]))
  const whole = Ref(List<Part>([]))
  const whyNot = Ref(None<string>())
  const isLate = Ref(false)
  const isPutOff = Ref(false)
  const goesOn = (): boolean => {
    if (stop.aborted || !mayGoOn()) isPutOff.set(true)
    return !isPutOff.get() && !isLate.get()
  }
  const say = (why: string): void => void whyNot.set(whyNot.get().orElse(() => Option(why)))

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

  const takeHash = async (t: Taking, path: string, name: string): Promise<void> => {
    if (!t.goesOn()) return
    ;(await hashAt(path)).fold(
      (e) => t.fault(path, e),
      (read) => read.forEach(({ hash }) => t.keep(name, hash)),
    )
  }
  /** What a folder of this user has, by name. None at all when there is no such folder. */
  const namesIn = async (t: Taking, dir: string): Promise<ReadonlyArray<string>> => {
    const listed = async (): Promise<ReadonlyArray<string>> => {
      const s = await lookAt(dir)
      if (!s.isDirectory()) return []
      if (s.uid !== uid) {
        t.fault(dir, new Error("another user owns it"))
        return []
      }
      return Array.fromAsync(namesOf(dir, t.goesOn))
    }
    return (await Try.fromPromise(listed())).fold<ReadonlyArray<string>>(
      (e) => {
        if (!isAbsent(e)) t.fault(dir, because(e))
        return []
      },
      (names) => names.toSorted(),
    )
  }
  const takeTexts = async (t: Taking, dir: string, nameOf: (file: string) => string): Promise<void> =>
    inTurn(
      (await namesIn(t, dir)).filter((file) => file.endsWith(".md")),
      (file) => takeHash(t, join(dir, file), nameOf(file)),
    )
  /** You call a command and a subagent by its name with no ending. */
  const bare = (file: string): string => file.slice(0, -".md".length)
  const takeSkills = async (t: Taking, dir: string): Promise<void> =>
    inTurn(await namesIn(t, dir), async (name) => {
      if (!t.goesOn()) return
      const path = join(dir, name)
      await (
        await mineAt(path)
      ).foldAsync(
        (e) => Promise.resolve(t.fault(path, e)),
        (there) =>
          there.exists((s) => s.isDirectory()) ? takeHash(t, join(path, "SKILL.md"), name) : Promise.resolve(),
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
        await takeTexts(t, join(claude, "rules"), (file) => `rules/${file}`)
      },
    },
    { agent: "claude", kind: AGENT_SKILL, take: (t) => takeSkills(t, join(claude, "skills")) },
    { agent: "claude", kind: AGENT_COMMAND, take: (t) => takeTexts(t, join(claude, "commands"), bare) },
    { agent: "claude", kind: AGENT_SUBAGENT, take: (t) => takeTexts(t, join(claude, "agents"), bare) },
    { agent: "claude", kind: AGENT_PLUGIN, take: (t) => takePlugins(t, claude) },
    {
      ...{ agent: "claude", kind: AGENT_SERVER },
      take: async (t) => {
        await takeServers(t, join(home, ".claude.json"))
        await takeServers(t, join(claude, "settings.json"))
      },
    },
    { agent: "codex", kind: AGENT_RULE, take: (t) => takeHash(t, join(codex, "AGENTS.md"), "AGENTS.md") },
    { agent: "codex", kind: AGENT_SKILL, take: (t) => takeSkills(t, join(codex, "skills")) },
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
      if (!isLate.get()) say(why)
    }
    const dir = join(home, `.${agent}`)
    const t: Taking = {
      goesOn: () => goesOn() && !isFull.get(),
      fault: (path, e) => fail(`${shown(path.slice(home.length + 1))}: ${e.message}`),
      keep: (name, value = None(), detail = {}) => {
        // The first of a name counts, when two files have it.
        if (isFull.get() || isLate.get() || names.get().has(name) || name === "" || name.length > MOST_NAME) return
        if (names.get().size >= limits.entries) {
          isFull.set(true)
          return fail(`there are over ${limits.entries} of the kind ${kind} for ${agent}`)
        }
        names.set(names.get().add(name))
        found.set(found.get().add({ kind, name: `${agent}/${name}`, value, detail }))
      },
    }
    // Not `lookAt`, which follows a link: the folder itself must not be one.
    const fault = (await Try.fromPromise(Promise.all([lstat(dir), lookAt(dir)]))).fold(
      (e) => (isAbsent(e) ? None<string>() : Option(because(e).message)),
      ([own, s]) =>
        Option(
          own.isSymbolicLink()
            ? "it is a link"
            : !s.isDirectory()
              ? "it is not a folder"
              : s.uid !== uid
                ? "another user owns it"
                : undefined,
        ),
    )
    await fault.foldAsync(
      () => take(t),
      (why) => Promise.resolve(fail(`.${agent}: ${why}`)),
    )
    if (goesOn() && isWhole.get()) whole.set(whole.get().add({ agent, kind }))
  }
  const over = inTurn(jobsOf(join(home, ".claude"), join(home, ".codex")), run)
  const take = async (): Promise<Option<SetupLook>> => {
    const done = new AbortController()
    const late = wait(limits.ms, undefined, { signal: AbortSignal.any([stop, done.signal]) }).then(
      () => {
        say(`it took over ${limits.ms / 1000} seconds`)
        isLate.set(true)
      },
      () => undefined,
    )
    await Promise.race([over, late])
    done.abort()
    if (isPutOff.get() || stop.aborted) return None()
    return Option({ at, found: found.get().toArray(), why: whyNot.get(), whole: whole.get().toArray() })
  }
  return { look: take(), over }
}
/** One buffer at a time, so that a folder with very many files holds nothing up. */
async function* namesOf(dir: string, goesOn: () => boolean): AsyncGenerator<string, void, void> {
  for await (const entry of await opendir(dir, { bufferSize: 128 })) {
    if (!goesOn()) return
    yield entry.name
  }
}
