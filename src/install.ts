/**
 * `fleet-node install`: puts this version in its own folder, and beside it the launcher that keeps one of them running. It starts and
 * stops nothing.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { type Either, Left, List, Option, Right, Set, Try } from "functype"

import { PROGRAM_VERSION } from "./about"
import { because, createOwn, makeOwnDir, type Places, replaceOwn, replaceText, settleDir, versionsDir } from "./files"
import { LAUNCHER_VERSION, PROGRAM } from "./launcher"
import { loadPointer, pointerPath } from "./pointer"

export const launcherPath = (places: Places): string => join(places.code, "launcher.mjs")
/** The first line of the file. A launcher is told by it, and never run for that. */
const VERSION_LINE = "// fleet-node launcher "
const launcherThere = (places: Places): Option<number> =>
  Try(() => readFileSync(launcherPath(places), "utf8"))
    .toOption()
    .flatMap((text) => List(text.split("\n")).headOption())
    .filter((line) => line.startsWith(VERSION_LINE))
    .map((line) => line.slice(VERSION_LINE.length))
    .filter((n) => /^[1-9]\d{0,5}$/.test(n))
    .map(Number)

const failed = (what: string) => (e: Error) => new Error(`${what}: ${because(e).message}`)
/** The folder of the package that this program is in. */
const packageOf = (program: string): Either<Error, string> =>
  Try(() => {
    const dir = dirname(dirname(realpathSync(program)))
    const { name, version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      readonly name?: unknown
      readonly version?: unknown
    }
    return { dir, isThis: name === "fleet-node" && version === PROGRAM_VERSION }
  })
    .toEither(failed("the package of this program can't be read"))
    .flatMap(({ dir, isThis }) =>
      isThis && existsSync(join(dir, ...PROGRAM)) && existsSync(join(dir, "dist", "launch.js"))
        ? Right(dir)
        : Left(new Error("this program is not in a whole fleet-node package, so there is nothing to install")),
    )

/**
 * Puts these files of a package in the folder of its version, and on the disk. A folder of that name that is there is replaced, which
 * mends a broken one. The files are read first, since this program may be the one in that folder.
 */
export const putVersion = (
  places: Places,
  version: string,
  from: string,
  files: ReadonlyArray<string>,
): Either<Error, void> =>
  Try(() => {
    const versions = versionsDir(places)
    const [to, draft] = [join(versions, version), join(versions, `.${version}.${process.pid}.tmp`)]
    const texts = files.map((f) => [f, readFileSync(join(from, f))] as const)
    const folders = Set(files.map((f) => dirname(join(draft, f))).concat(draft)).toArray()
    try {
      rmSync(draft, { recursive: true, force: true })
      folders.forEach(makeOwnDir)
      texts.forEach(([f, bytes]) => writeFileSync(join(draft, f), bytes, { mode: 0o600, flag: "wx", flush: true }))
      folders.forEach(settleDir)
      rmSync(to, { recursive: true, force: true })
      renameSync(draft, to)
      settleDir(versions)
    } finally {
      rmSync(draft, { recursive: true, force: true })
    }
  }).toEither(failed(`${version} can't be put in its folder`))
/** Only what it needs to run, and its license. */
const putThis = (places: Places, from: string): Either<Error, void> =>
  Try(() => readdirSync(join(from, "dist")).map((f) => join("dist", f)))
    .toEither(failed("the package of this program can't be read"))
    .flatMap((dist) =>
      putVersion(places, PROGRAM_VERSION, from, List.of("package.json", "LICENSE").toArray().concat(dist)),
    )

/** Whether it was written. One of the same number or a newer one stays. */
const putLauncher = (places: Places, from: string): Either<Error, boolean> =>
  launcherThere(places).exists((n) => n >= LAUNCHER_VERSION)
    ? Right(false)
    : Try(() => readFileSync(join(from, "dist", "launch.js"), "utf8"))
        .toEither(because)
        .flatMap((text) => replaceText(launcherPath(places), `${VERSION_LINE}${LAUNCHER_VERSION}\n${text}`))
        .mapLeft((e) => new Error(`the launcher can't be written: ${e.message}`))
        .map(() => true)

/** This version from now on, whatever the file said. The one that ran is kept in mind, and how the last update ended. */
const setCurrent = (places: Places): Either<Error, void> => {
  const was = loadPointer(places).toOption()
  const last = was.flatMap((p) => p.last).map((l) => ({ ...l, why: l.why.orNull() }))
  const previous = was.flatMap((p) => (p.current === PROGRAM_VERSION ? p.previous : Option(p.current)))
  return replaceOwn(pointerPath(places), {
    ...{ updateVersion: 1, current: PROGRAM_VERSION, previous: previous.orNull(), pending: null, trial: null },
    last: last.orNull(),
  }).mapLeft((e) => new Error(`update.json can't be written: ${e.message}`))
}
/** Names this version in a first `update.json`. One that is there stays, and gives the version that it names. */
const currentAfter = (places: Places): Either<Error, string> =>
  createOwn(pointerPath(places), {
    ...{ updateVersion: 1, current: PROGRAM_VERSION, previous: null, pending: null, trial: null, last: null },
  })
    .mapLeft((e) => new Error(`update.json can't be written: ${e.message}`))
    .flatMap((isNew): Either<Error, string> =>
      isNew
        ? Right(PROGRAM_VERSION)
        : loadPointer(places)
            .map((p) => p.current)
            .mapLeft((e) => new Error(`${e.message}. To name this version there: fleet-node install --set-current`)),
    )

/** What was done and what is left to do, in lines. */
export const install = (places: Places, program: string, isCurrent: boolean): Either<Error, ReadonlyArray<string>> => {
  const hadOne = existsSync(launcherPath(places))
  return packageOf(program).flatMap((from) =>
    putThis(places, from)
      .flatMap(() => putLauncher(places, from))
      .flatMap((isNew) =>
        (isCurrent ? setCurrent(places).map(() => PROGRAM_VERSION) : currentAfter(places)).map((current) => [
          `installed ${PROGRAM_VERSION} in ${versionsDir(places)}`,
          current === PROGRAM_VERSION
            ? `${current} is the version that runs`
            : `${current} is still the version that runs. To change that, stop the service, run this again with --set-current, and start it`,
          ...(isNew && hadOne ? [`the launcher was an old one: restart the service, so that the new one runs`] : []),
          ...(hadOne ? [] : ["to keep it running: fleet-node units --systemd or --launchd"]),
        ]),
      ),
  )
}
