/** Finds the tool servers in a `config.toml`: their names, and whether each has a command or an address. Nothing else of it is read. */
import { List, None, Option, Ref, Try } from "functype"

export type Server = { readonly name: string; readonly hasCommand: boolean; readonly hasAddress: boolean }

/**
 * Long texts, short ones and comments, so that a sign in one of these is not taken for a sign of the file. A text that doesn't end is one
 * too, up to the end of its line. Without that, each sign in it would be tried as a new start, which takes minutes for a large file.
 */
const PIECE =
  /"""[^"\\]*(?:(?:\\[\s\S]|"(?!""))[^"\\]*)*(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:[^"\\\r\n]|\\[^\r\n])*"?|'[^'\r\n]*'?|#[^\r\n]*/g
const isLong = (piece: string): boolean => piece.startsWith(`"""`) || piece.startsWith("'''")
const HEADER = /^[ \t]*\[(.*)\][ \t]*$/
const KEY = `[A-Za-z0-9_-]+|"(?:[^"\\\\]|\\\\.)*"|'[^']*'`
const OF_SERVER = new RegExp(`^[ \\t]*(${KEY})[ \\t]*\\.[ \\t]*(${KEY})[ \\t]*$`)
const SETTING = new RegExp(`^[ \\t]*(${KEY})[ \\t]*=`)

const TEXT = /"(?:[^"\\]|\\.)*"?|'[^']*'?/g
/** How many lists more begin in a line than end there. */
const listsIn = (line: string): number => {
  const plain = line.replace(TEXT, "")
  return plain.split("[").length - plain.split("]").length
}
/** None for one with an escape that JSON doesn't have. */
const nameIn = (key: string): Option<string> => {
  if (key.startsWith("'")) return Option(key.slice(1, -1))
  return key.startsWith(`"`) ? Try(() => String(JSON.parse(key))).toOption() : Option(key)
}
const serverIn = (header: string): Option<string> =>
  Option(OF_SERVER.exec(header)).flatMap((m) =>
    nameIn(String(m[1]))
      .filter((of) => of === "mcp_servers")
      .flatMap(() => nameIn(String(m[2]))),
  )

export const serversIn = (text: string): ReadonlyArray<Server> => {
  const section = Ref(None<string>())
  /** In how many lists the next line is. What is in one looks like a header when it is a list itself. */
  const lists = Ref(0)
  const lines = text
    .replace(PIECE, (piece) => (piece.startsWith("#") ? "" : isLong(piece) ? `""` : piece))
    .split(/\r?\n/)
    .flatMap((line) => {
      const isInList = lists.get() > 0
      lists.set(Math.max(0, lists.get() + listsIn(line)))
      if (isInList) return []
      const header = HEADER.exec(line)
      if (header !== null) section.set(serverIn(String(header[1])))
      const key = header === null ? Option(SETTING.exec(line)).flatMap((m) => nameIn(String(m[1]))) : None<string>()
      return section
        .get()
        .map((name) => ({ name, hasCommand: key.contains("command"), hasAddress: key.contains("url") }))
        .toArray()
    })
  return Array.from(List(lines).groupBy((l) => l.name)).map(([name, of]) => ({
    name,
    hasCommand: of.exists((l) => l.hasCommand),
    hasAddress: of.exists((l) => l.hasAddress),
  }))
}
