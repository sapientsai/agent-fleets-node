/** One request to the hub. It is the only thing here that leaves the machine. */
import { codeOf } from "fleet-collector"
import { Either, Left, Option, Right } from "functype"

import { MOST_BODY_BYTES } from "./contract"
import { jsonIn } from "./files"

export const LIMIT_MS = 15_000

type Reader = ReadableStreamDefaultReader<Uint8Array>
const restOf = async (from: Reader, before: Buffer): Promise<Either<Error, string>> => {
  const { done, value } = await from.read()
  if (done) return Right(before.toString("utf8"))
  if (before.length + value.length > MOST_BODY_BYTES) {
    await from.cancel()
    return Left(new Error("the hub's answer is too long"))
  }
  return restOf(from, Buffer.concat([before, value]))
}
/** Why nothing came, without the address. */
const whyNothing = (e: unknown): Error => {
  if (e instanceof Error && e.name === "TimeoutError") return new Error("the hub did not answer in time")
  const cause = e instanceof Error && e.cause instanceof Error ? e.cause : e
  return new Error(`the hub could not be reached (${cause instanceof Error ? codeOf(cause) : "no reason was given"})`)
}
export type Asked = {
  readonly hub: string
  readonly path: "v1/join" | "v1/sync" | "v1/history"
  /** Already JSON. */
  readonly body: string
  readonly credential: Option<string>
  readonly stop?: AbortSignal
  readonly limitMs?: number
}
/** What the hub answered with in place of a 200. */
class Refusal extends Error {
  readonly status: number
  constructor(status: number) {
    super(status === 401 ? "the hub refused this node (401)" : `the hub answered ${status}`)
    this.status = status
  }
}
/** None when no answer came, or one that was a 200. */
export const statusOf = (e: Error): Option<number> => Option(e instanceof Refusal ? e.status : undefined)
const answerOf = async (request: Request): Promise<Either<Error, unknown>> => {
  const { status, body } = await fetch(request)
  if (status !== 200) {
    await body?.cancel()
    return Left(new Refusal(status))
  }
  const text = body === null ? Right<Error, string>("") : await restOf(body.getReader(), Buffer.alloc(0))
  return text.flatMap((t) => jsonIn(t).mapLeft(() => new Error("the hub's answer is not JSON")))
}
/** What a 200 said. It is parsed and not yet checked. */
export const ask = async ({ hub, path, body, credential, stop, limitMs }: Asked): Promise<Either<Error, unknown>> => {
  const limit = AbortSignal.timeout(limitMs ?? LIMIT_MS)
  const request = new Request(new URL(path, hub), {
    ...{ method: "POST", body },
    signal: AbortSignal.any([limit, ...Option(stop).toArray()]),
    headers: {
      "content-type": "application/json",
      ...credential.map((c) => ({ authorization: `Bearer ${c}` })).orUndefined(),
    },
    // Followed, it would take the credential, or the token, to wherever it was sent.
    redirect: "manual",
  })
  return (await Either.fromPromise(answerOf(request), whyNothing)).flatMap((answer) => answer)
}
