/** Which of two versions comes first, and whether a Node will do. For versions that the contract takes. */
import { List, Option } from "functype"

const isNumber = (part: string): boolean => /^\d+$/.test(part)
const byPart = (a: string, b: string): number => {
  if (isNumber(a) && isNumber(b)) return Number(a) - Number(b)
  if (isNumber(a) !== isNumber(b)) return isNumber(a) ? -1 : 1
  if (a === b) return 0
  return a < b ? -1 : 1
}
/** By the first part that differs. When none does, the one with more parts comes later. */
const byParts = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): number =>
  List(a.slice(0, b.length).map((part, i) => byPart(part, b[i]!)))
    .find((n) => n !== 0)
    .getOrElse(() => a.length - b.length)
const partsOf = (version: string): readonly [core: ReadonlyArray<string>, pre: ReadonlyArray<string>] => {
  const [core, ...pre] = version.split("-")
  return [core!.split("."), pre.length === 0 ? [] : pre.join("-").split(".")]
}
/** Below 0 when `a` comes before `b`, as semver has it: `1.2.3-next.0` comes before `1.2.3`. */
export const compareVersions = (a: string, b: string): number => {
  const [[coreA, preA], [coreB, preB]] = [partsOf(a), partsOf(b)]
  const core = byParts(coreA, coreB)
  if (core !== 0) return core
  return preA.length === 0 || preB.length === 0 ? preB.length - preA.length : byParts(preA, preB)
}
/** Whether this Node is in the range of `engines.node`. Only `>=1.2.3` is known, and any other range is a no. */
export const isNodeFor = (range: unknown, node: string): boolean =>
  Option(/^>=(\d+\.\d+\.\d+)$/.exec(String(range))?.[1]).exists((least) => compareVersions(node, least) >= 0)
