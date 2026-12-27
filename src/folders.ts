/** Whether the node's own folders can be trusted. Whoever can change them can change what this node may do, or what it has done. */
import { lstatSync, type Stats } from "node:fs"

import { codeOf } from "fleet-collector"
import { List, None, Option, Try } from "functype"

import { claimsDir } from "./audit"
import { isAnothers, OTHERS_WRITE, type Places, versionsDir } from "./files"

const faultOf = (dir: string, s: Stats): Option<string> => {
  if (s.isSymbolicLink()) return Option("it is a link. Put a real folder there")
  if (!s.isDirectory()) return Option("it is not a folder. Move it away")
  if (isAnothers(s)) return Option(`user ${s.uid} owns it, and not you. Take it back, or move it away`)
  return Option((s.mode & OTHERS_WRITE) === 0 ? undefined : `others can write to it. Run: chmod go-w ${dir}`)
}
/** What is wrong with this folder itself, and not with what it links to. */
export const oneFolderFault = (dir: string): Option<string> =>
  Try(() => lstatSync(dir))
    .fold(
      (e) => (codeOf(e) === "ENOENT" ? None<string>() : Option(`it can't be looked at (${codeOf(e)})`)),
      (s) => faultOf(dir, s),
    )
    .map((why) => `${dir} can't be trusted: ${why}`)
/**
 * The first thing wrong with them, and what to do about it. One that is not there yet is no fault: the node makes it. The folder of
 * the history is not among them, since nothing goes by what is in it.
 */
export const folderFault = (places: Places): Option<string> =>
  List([places.config, places.state, claimsDir(places), places.code, versionsDir(places)])
    .flatMap((dir) => oneFolderFault(dir).toList())
    .headOption()
