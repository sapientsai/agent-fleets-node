/** A registry on this machine, with made-up packages in it. No test ever asks the real one. */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, symlinkSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, join } from "node:path"

import { afterAll } from "vitest"

import { put, tempHome } from "./fixture"

export type Packed = { readonly bytes: Buffer; readonly integrity: string }
export const integrityOf = (bytes: Buffer): string => `sha512-${createHash("sha512").update(bytes).digest("base64")}`
export const packageOf = (version: string, more: object = {}): object => ({
  ...{ name: "fleet-node", version, type: "module", engines: { node: ">=24.15.0" }, fleetNode: { launcher: 1 } },
  ...more,
})
/** As npm packs it: everything in one folder of the name `package`. */
export const pack = (files: Readonly<Record<string, string>>, link?: string): Packed => {
  const dir = tempHome()
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, "package", path)), { recursive: true })
    put(join(dir, "package", path), text)
  }
  if (link !== undefined) symlinkSync("/etc/hostname", join(dir, "package", link))
  const made = spawnSync("tar", ["-czf", "p.tgz", "package"], { cwd: dir })
  if (made.status !== 0) throw new Error(String(made.stderr))
  const bytes = readFileSync(join(dir, "p.tgz"))
  return { bytes, integrity: integrityOf(bytes) }
}
/** A version that comes after this one, by so many minor versions. So a release of this package changes no test. */
export const laterThan = (version: string, by = 1): string => {
  const [major, minor] = version.split(".")
  return `${major}.${Number(minor) + by}.0`
}
/** A version whose program is this text. */
export const versionOf = (version: string, cli: string, more: object = {}): Packed =>
  pack({ "package.json": JSON.stringify(packageOf(version, more)), LICENSE: "made up", "dist/cli.js": cli })

export type Registry = {
  readonly url: string
  readonly asked: Array<string>
  readonly files: Record<string, Buffer>
  answer: ((req: IncomingMessage, res: ServerResponse) => void) | null
}
const undo: Array<() => void> = []
afterAll(() => undo.splice(0).forEach((f) => f()))
export const registry = async (packed: Readonly<Record<string, Packed>> = {}): Promise<Registry> => {
  const path = (version: string) => `/fleet-node/-/fleet-node-${version}.tgz`
  const files = Object.fromEntries(Object.entries(packed).map(([v, p]) => [path(v), p.bytes]))
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    it.asked.push(url)
    if (it.answer !== null) return it.answer(req, res)
    const file = it.files[url]
    res.writeHead(file === undefined ? 404 : 200)
    return res.end(file ?? "")
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  undo.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const it: Registry = {
    ...{ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked: [], files, answer: null },
  }
  return it
}
