/**
 * Counts the sessions that the agent programs have here. A session's file holds a whole conversation, so none is opened here: all of
 * this comes from the names of folders and files, and from their `lstat`. Only `src/session-index.ts` opens them, and only when the
 * owner turned that on. It finds them with this look, so that the two can't differ in which files they take.
 */
import type { Dirent, Stats } from "node:fs"
import { lstat, stat } from "node:fs/promises"
import { join } from "node:path"

import type { Option } from "functype"
import { List, Ref, Try } from "functype"

import { ANTIGRAVITY, ANTIGRAVITY_DIR } from "./antigravity"
import { isAbsent, type LookAt } from "./clone"
import { because } from "./files"
import { shown } from "./find"
import { entriesOf, folderFault, inTurn, type Looking, ownUid, watch } from "./look"
import { idIn } from "./session-lines"

export type SessionLimits = { readonly folders: number; readonly files: number; readonly ms: number }
export const SESSION_LIMITS: SessionLimits = { folders: 2000, files: 50_000, ms: 10_000 }
/** The programs whose sessions it finds. Those of the last one are not counted, and only the index looks for them. */
export const SESSION_AGENTS: ReadonlyArray<string> = ["claude", "codex", ANTIGRAVITY]
/** Year, month and day. */
const MOST_DEPTH = 3
/** How far down the helpers of a session can be in their folder. */
const HELPER_DEPTH = 3

type Tally = { readonly count: number; readonly bytes: number; readonly firstAt: number; readonly lastAt: number }
const NONE: Tally = { count: 0, bytes: 0, firstAt: Infinity, lastAt: 0 }
export type Sessions = Tally & { readonly name: string }
/** One look, also one that could not finish. */
export type SessionLook = {
  readonly at: number
  readonly found: ReadonlyArray<Sessions>
  readonly why: Option<string>
  /** The agent programs whose folders were read whole. Only of these can it be said what is not there any more. */
  readonly whole: ReadonlyArray<string>
}

/** A file that was counted, and which program's it is. */
export type SessionFile = {
  readonly agent: string
  readonly path: string
  readonly stats: Stats
  /** Only for a helper that `claude` started: the path of the session that it helps. Such a file is never counted. */
  readonly helps?: string
  /** Only for `antigravity`, whose files don't say it: the id of the session. */
  readonly id?: string
}

export const lookAtSessions = (
  at: number,
  home: string,
  mayGoOn: () => boolean,
  stop: AbortSignal,
  {
    limits = SESSION_LIMITS,
    uid = ownUid(),
    lookAt = lstat,
    follow = stat,
    saw = () => undefined,
    sawHelper,
    sawOther,
  }: {
    readonly limits?: SessionLimits
    readonly uid?: number
    readonly lookAt?: LookAt
    /** Only for the folder that holds all of them, which may be a link. */
    readonly follow?: LookAt
    /** Called for each file that counts. */
    readonly saw?: (file: SessionFile) => void
    /** Called for each file of a helper. These are looked for only when this is given, and the count is the same. */
    readonly sawHelper?: (file: SessionFile) => void
    /** Called for each session of `antigravity`. They are looked for only when this is given, and never counted. */
    readonly sawOther?: (file: SessionFile) => void
  } = {},
): Looking<SessionLook> => {
  const { goesOn: isOn, say, why, isLate, until } = watch(limits.ms, mayGoOn, stop)
  const found = Ref(List<Sessions>([]))
  const whole = Ref(List<string>([]))
  const isWhole = Ref(true)
  const isFull = Ref(false)
  const folders = Ref(0)
  const files = Ref(0)
  const goesOn = (): boolean => isOn() && !isFull.get()
  const fail = (text: string): void => {
    isWhole.set(false)
    say(text)
  }
  const fault = (path: string, text: string): void => fail(`${shown(path.slice(home.length + 1))}: ${text}`)
  const isOver = (counted: Ref<number>, most: number, what: string): boolean => {
    counted.set(counted.get() + 1)
    if (counted.get() <= most) return false
    isFull.set(true)
    fail(`there are over ${most} ${what}`)
    return true
  }
  /** False when it could not go through all of it. One that went away meanwhile is just not there. */
  const each = async (dir: string, use: (entry: Dirent) => Promise<boolean>): Promise<boolean> => {
    const isGood = Ref(true)
    const go = async (): Promise<void> => {
      for await (const entry of entriesOf(dir, goesOn)) if (!(await use(entry))) isGood.set(false)
    }
    return (await Try.fromPromise(go())).fold(
      (e) => {
        if (isAbsent(e)) return true
        fault(dir, because(e).message)
        return false
      },
      () => isGood.get() && goesOn(),
    )
  }
  /** Gives a file of this user on. */
  const add = async (path: string, use: (stats: Stats) => void): Promise<boolean> => {
    if (isOver(files, limits.files, "session files")) return false
    return (await Try.fromPromise(lookAt(path))).fold(
      (e) => {
        if (isAbsent(e)) return true
        fault(path, because(e).message)
        return false
      },
      (s) => {
        if (s.uid === uid && s.isFile()) use(s)
        return true
      },
    )
  }
  const counted = (tally: Ref<Tally>, s: Stats): void => {
    const { count, bytes, firstAt, lastAt } = tally.get()
    const changedAt = Math.floor(s.mtimeMs)
    tally.set({
      ...{ count: count + 1, bytes: bytes + s.size },
      ...{ firstAt: Math.min(firstAt, changedAt), lastAt: Math.max(lastAt, changedAt) },
    })
  }
  /** Whether this user owns a folder further down. */
  const isMine = async (dir: string): Promise<boolean> =>
    (await Try.fromPromise(lookAt(dir))).fold(
      (e) => {
        if (!isAbsent(e)) fault(dir, because(e).message)
        return false
      },
      (s) => s.uid === uid && s.isDirectory(),
    )
  /** The session files in a folder, and in those below it, down to so many. A link is neither a file nor a folder here. */
  const filesIn = (
    dir: string,
    isSession: (file: string) => boolean,
    down: number,
    use: (path: string, stats: Stats) => void,
  ): Promise<boolean> =>
    each(dir, async (entry) => {
      const path = join(dir, entry.name)
      if (entry.isFile() && isSession(entry.name)) return add(path, (s) => use(path, s))
      if (down === 0 || !entry.isDirectory()) return true
      return !(await isMine(path)) || filesIn(path, isSession, down - 1, use)
    })
  /** A count that is not whole would be a wrong one, so it is not kept. */
  const count = async (
    name: string,
    dir: string,
    isSession: (file: string) => boolean,
    down: number,
  ): Promise<void> => {
    const tally = Ref(NONE)
    const agent = name.slice(0, name.indexOf("/"))
    const isGood = await filesIn(dir, isSession, down, (path, stats) => {
      counted(tally, stats)
      saw({ agent, path, stats })
    })
    if (isGood && !isLate() && tally.get().count > 0) found.set(found.get().add({ name, ...tally.get() }))
  }
  /** The folder that holds them all, when it is there and this user's. */
  const inTop = async (dir: string, use: () => Promise<unknown>): Promise<void> =>
    (await Try.fromPromise(follow(dir))).foldAsync(
      (e) => Promise.resolve(isAbsent(e) ? undefined : fault(dir, because(e).message)),
      async (s) => {
        if (s.isDirectory() && s.uid !== uid) return fault(dir, "another user owns it")
        if (s.isDirectory()) await use()
      },
    )
  /** Each session of `claude` can have a folder of its name, with the files of its helpers in `subagents`. */
  const helpersIn = (project: string, use: (file: SessionFile) => void): Promise<boolean> =>
    each(project, async (entry) => {
      const session = join(project, entry.name)
      const dir = join(session, "subagents")
      if (!entry.isDirectory() || !(await isMine(session)) || !(await isMine(dir))) return true
      return filesIn(
        dir,
        (file) => /^agent-.*\.jsonl$/s.test(file),
        HELPER_DEPTH,
        (path, stats) => use({ agent: "claude", path, stats, helps: `${session}.jsonl` }),
      )
    })
  const ofClaude = (dir: string): Promise<void> =>
    inTop(dir, () =>
      each(dir, async (entry) => {
        if (!entry.isDirectory()) return true
        if (isOver(folders, limits.folders, "project folders")) return false
        const path = join(dir, entry.name)
        if (!(await isMine(path))) return true
        await count(`claude/${entry.name}`, path, (file) => file.endsWith(".jsonl"), 0)
        if (sawHelper !== undefined) await helpersIn(path, sawHelper)
        return true
      }),
    )
  const ofCodex = (dir: string): Promise<void> =>
    inTop(dir, () => count("codex/sessions", dir, (file) => /^rollout-.*\.jsonl$/s.test(file), MOST_DEPTH))
  /** Each has a folder of its name, and its one file is always in the same place there. None of these folders may be a link. */
  const ofAntigravity = async (use: (file: SessionFile) => void): Promise<void> => {
    const top = join(home, ANTIGRAVITY_DIR)
    const dir = join(top, "brain")
    if (!(await isMine(top)) || !(await isMine(dir))) return
    await each(dir, async (entry) => {
      const id = idIn(entry.name).orUndefined()
      const session = join(dir, entry.name)
      const inner = join(session, ".system_generated")
      const logs = join(inner, "logs")
      if (id === undefined || !entry.isDirectory()) return true
      if (!(await isMine(session)) || !(await isMine(inner)) || !(await isMine(logs))) return true
      const path = join(logs, "transcript.jsonl")
      return add(path, (stats) => use({ agent: ANTIGRAVITY, path, stats, id }))
    })
  }
  const run = async (agent: string, name: string, look: () => Promise<void>): Promise<void> => {
    if (!goesOn()) return
    isWhole.set(true)
    await (
      await folderFault(join(home, name), uid, follow)
    ).foldAsync(look, (text) => Promise.resolve(fail(`${name}: ${text}`)))
    if (isWhole.get() && goesOn()) whole.set(whole.get().add(agent))
  }
  const looks = [
    { agent: "claude", name: ".claude", look: () => ofClaude(join(home, ".claude", "projects")) },
    { agent: "codex", name: ".codex", look: () => ofCodex(join(home, ".codex", "sessions")) },
    // The last, so that no limit that it reaches takes anything from the others.
    ...(sawOther === undefined ? [] : [{ agent: ANTIGRAVITY, name: ".gemini", look: () => ofAntigravity(sawOther) }]),
  ]
  return until(
    inTurn(looks, ({ agent, name, look }) => run(agent, name, look)),
    () => ({ at, found: found.get().toArray(), why: why(), whole: whole.get().toArray() }),
  )
}
