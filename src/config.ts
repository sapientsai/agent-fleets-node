/** `node.json`: which hub this node asks, under which name, and with which credential. */
import { join } from "node:path"

import { type Either, Left, Right, Try } from "functype"

import { joinAnswerIn, joinRequestIn } from "./contract"
import { jsonIn, type Places, readOwn, replaceOwn } from "./files"

export type NodeConfig = { readonly hub: string; readonly host: string; readonly credential: string }

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"]
/** Only over https, or to this machine itself, because the credential goes with every request. It ends in a slash. */
export const hubIn = (given: string): Either<Error, string> =>
  Try(() => new URL(given))
    .toEither(() => new Error("the hub's address must be a full URL, such as https://hub.example"))
    .flatMap((url) => {
      const isSafe = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.includes(url.hostname))
      if (!isSafe) return Left<Error, string>(new Error("the hub's address must start with https://"))
      if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
        return Left<Error, string>(new Error("the hub's address can't hold a user, a password, a query or a fragment"))
      return Right<Error, string>(url.href.replace(/\/*$/, "/"))
    })

export const configPath = (places: Places): string => join(places.config, "node.json")
type Fields = Readonly<Record<string, unknown>>
const KEYS = ["credential", "host", "hub", "nodeVersion"]
const configIn = (v: unknown): Either<Error, NodeConfig> => {
  const isWhole =
    typeof v === "object" && v !== null && Object.keys(v).toSorted().join() === KEYS.join() && "nodeVersion" in v
  if (!isWhole || v.nodeVersion !== 1) return Left(new Error("it is not a version 1 node.json"))
  const { hub, host, credential } = v as Fields
  // The contract knows what a name and a secret look like.
  return joinAnswerIn({ credential })
    .flatMap(() => joinRequestIn({ joinVersion: 1, token: credential, host }))
    .flatMap(() => hubIn(String(hub)))
    .map((url) => ({ hub: url, host: String(host), credential: String(credential) }))
}
export const loadConfig = (places: Places): Either<Error, NodeConfig> =>
  readOwn(configPath(places), true)
    .flatMap(jsonIn)
    .flatMap(configIn)
    .mapLeft((e) => new Error(`node.json can't be used: ${e.message}`))
export const saveConfig = (places: Places, { hub, host, credential }: NodeConfig): Either<Error, void> =>
  replaceOwn(configPath(places), { nodeVersion: 1, hub, host, credential })
