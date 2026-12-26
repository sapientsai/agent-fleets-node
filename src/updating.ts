/** `os-update.json`: says that a system update runs, so that a node that starts meanwhile gives it no company. */
import { rmSync } from "node:fs"
import { join } from "node:path"

import { type Either, None, Option, Try } from "functype"

import { idIn } from "./contract"
import { jsonIn, type Places, readOwn, replaceOwn } from "./files"

/** None where the file does not say. An update may still run then. */
export type Update = { readonly id: Option<string>; readonly pid: Option<number> }
export const updatePath = (places: Places): string => join(places.state, "os-update.json")
export const noteUpdate = (places: Places, id: string, pid: Option<number>): Either<Error, void> =>
  replaceOwn(updatePath(places), { updateVersion: 1, id, pid: pid.orNull() })
export const updateNoted = (places: Places): Option<Update> =>
  readOwn(updatePath(places), false).fold(
    (e) => (e.message === "it is not there" ? None<Update>() : Option<Update>({ id: None(), pid: None() })),
    (text) => {
      const v = jsonIn(text).fold<unknown>(
        () => null,
        (read) => read,
      )
      const { pid } = (v ?? {}) as { readonly pid?: unknown }
      return Option<Update>({ id: idIn(v), pid: Option(Number.isSafeInteger(pid) ? Number(pid) : undefined) })
    },
  )
export const forgetUpdate = (places: Places): void => void Try(() => rmSync(updatePath(places), { force: true }))
