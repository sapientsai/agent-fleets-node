/**
 * Gets a new version of this program and puts it in its folder. It switches nothing: that is for the launcher. The hash is part of
 * what a person approved, so it doesn't matter who hands the file over.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"

import { Either, Left, None, Option, Ref, Right, Try, type Wire } from "functype"

import type { UpdateArgs } from "./contract"
import { because, jsonIn, makeOwnDir, type Places, versionsDir } from "./files"
import { putVersion } from "./install"
import { PLAIN_PATH } from "./job"
import { PROGRAM } from "./launcher"
import { isNodeFor } from "./version"

const REGISTRY = "https://registry.npmjs.org"
export const REGISTRY_ENV = "FLEET_NODE_REGISTRY"
/** The same as a hub takes when it offers a version. */
const MOST_BYTES = 20_000_000
export const FETCH_MS = 60_000
const UNPACK_MS = 60_000

export type Staging = {
  readonly places: Places
  readonly args: UpdateArgs
  /** The number of the launcher that will start it. */
  readonly launcher: number
  readonly stop: AbortSignal
  readonly fetchMs: number
}

const urlOf = (version: string): Either<Error, URL> =>
  Try(
    () =>
      new URL(`${(process.env[REGISTRY_ENV] ?? REGISTRY).replace(/\/+$/, "")}/fleet-node/-/fleet-node-${version}.tgz`),
  )
    .toEither(() => new Error(`${REGISTRY_ENV} is no address`))
    .flatMap((url) =>
      url.protocol === "https:" || url.protocol === "http:"
        ? Right<Error, URL>(url)
        : Left<Error, URL>(new Error(`${REGISTRY_ENV} is no address`)),
    )
const TOO_BIG = "the file is over 20 MB"
/** Counts what comes, and breaks off as soon as it is too much. */
const upToMost = (): TransformStream<Uint8Array, Uint8Array> => {
  const length = Ref(0)
  return new TransformStream({
    transform: (part, out) => {
      length.set(length.get() + part.length)
      if (length.get() > MOST_BYTES) out.error(new Error(TOO_BIG))
      else out.enqueue(part)
    },
  })
}
const get = async (url: URL, signal: AbortSignal): Promise<Either<Error, Buffer>> => {
  const { status, body } = await fetch(url, { signal, redirect: "manual" })
  if (status !== 200 || body === null) {
    await body?.cancel()
    return Left(new Error(`the registry answered ${status}`))
  }
  return Right(Buffer.from(await new Response(body.pipeThrough(upToMost())).arrayBuffer()))
}
const whyNoFile = (e: unknown): Error => {
  if (e instanceof Error && e.message === TOO_BIG) return e
  return new Error(
    e instanceof Error && e.name === "TimeoutError"
      ? "the registry did not send the file in time"
      : "the registry could not be reached",
  )
}
const download = async ({ args, stop, fetchMs }: Staging): Promise<Either<Error, Buffer>> =>
  urlOf(args.version).foldAsync<Either<Error, Buffer>>(
    (e) => Promise.resolve(Left(e)),
    async (url) =>
      (await Either.fromPromise(get(url, AbortSignal.any([stop, AbortSignal.timeout(fetchMs)])), whyNoFile)).flatMap(
        (bytes) => bytes,
      ),
  )

const isWhole = (bytes: Buffer, integrity: string): boolean =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}` === integrity
/** With the system's own `tar`. npm puts everything in one folder, and that one is left out. */
const unpack = (bytes: Buffer, to: string): Either<Error, void> =>
  Try(() => {
    makeOwnDir(to)
    return spawnSync("tar", ["-xzf", "-", "-C", to, "--strip-components=1"], {
      ...{ input: bytes, stdio: ["pipe", "ignore", "ignore"], timeout: UNPACK_MS, killSignal: "SIGKILL" },
      env: { PATH: process.env.PATH ?? PLAIN_PATH },
    })
  })
    .toEither(because)
    .flatMap(({ status }): Either<Error, void> => (status === 0 ? Right(undefined) : Left(new Error("it failed"))))
    .mapLeft(() => new Error("the file can't be unpacked"))

type Package = Wire<{
  readonly name?: unknown
  readonly version?: unknown
  readonly engines?: { readonly node?: unknown } | null
  readonly fleetNode?: { readonly launcher?: unknown } | null
}>
/** What is wrong with the package in a folder, if anything. */
const faultOf = (dir: string, { args, launcher }: Staging): Option<string> =>
  Try(() => readFileSync(join(dir, "package.json"), "utf8"))
    .toEither(because)
    .flatMap(jsonIn)
    .fold(
      () => Option("its package.json can't be read"),
      (v) => {
        const { name, version, engines, fleetNode } = (v ?? {}) as Package
        const needed = fleetNode?.launcher
        if (name !== "fleet-node" || version !== args.version)
          return Option(`the file is not fleet-node ${args.version}`)
        if (!isNodeFor(engines?.node, process.versions.node))
          return Option(`it can't run on Node ${process.versions.node}`)
        if (!Number.isSafeInteger(needed)) return Option("it doesn't say which launcher it needs")
        if (Number(needed) > launcher)
          return Option(
            `it needs launcher ${Number(needed)}, and this one is ${launcher}: run fleet-node install by hand`,
          )
        const isThere = Try(() => lstatSync(join(dir, ...PROGRAM)).isFile()).getOrElse(() => false)
        return isThere ? None() : Option("it has no program")
      },
    )
/** Its plain files. A link or a pipe is no part of what npm packs. */
const filesIn = (dir: string): Either<Error, ReadonlyArray<string>> =>
  Try(() =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((f) => !f.isDirectory())
      .map((f) => [join(f.parentPath, f.name).slice(dir.length + 1), f.isFile()] as const),
  )
    .toEither(because)
    .flatMap((found) =>
      found.every(([, isFile]) => isFile)
        ? Right(found.map(([path]) => path))
        : Left(new Error("the file holds something that is no plain file")),
    )

/** Right when the version is whole in its folder. It leaves nothing else behind. */
export const stage = async (o: Staging): Promise<Either<Error, void>> => {
  const { places, args, stop } = o
  const got = await download(o)
  return got.flatMap((bytes) => {
    if (stop.aborted) return Left(new Error("it was stopped"))
    if (!isWhole(bytes, args.integrity)) return Left(new Error("the file is not the one that was approved"))
    const dir = join(versionsDir(places), `.unpack.${process.pid}.tmp`)
    try {
      rmSync(dir, { recursive: true, force: true })
      return unpack(bytes, dir)
        .flatMap(() =>
          faultOf(dir, o).fold<Either<Error, void>>(
            () => Right(undefined),
            (why) => Left(new Error(why)),
          ),
        )
        .flatMap(() => filesIn(dir))
        .flatMap((files) => putVersion(places, args.version, dir, files))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
/** Takes away every other version, and what a crash left there. */
export const keepOnly = (places: Places, versions: ReadonlyArray<string>): void =>
  Try(() => readdirSync(versionsDir(places)))
    .toOption()
    .forEach((names) =>
      names
        .filter((name) => !versions.includes(name))
        .forEach((name) => void Try(() => rmSync(join(versionsDir(places), name), { recursive: true, force: true }))),
    )
