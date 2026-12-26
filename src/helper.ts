/**
 * What this node may do as root, as two files that an administrator installs by hand: a helper of three fixed verbs, and the lines
 * that let `sudo` run it. Pure: it makes text, and writes and installs nothing.
 */
import { type Either, Left, List, type Option, Right } from "functype"

import { MOST_TEXT_BYTES, RUN_COMMAND_MOST_MS } from "./contract"

export const HELPER = "/usr/local/libexec/fleet-node-helper"
export const SYSTEMD = "/run/systemd/system"
/** One fixed name, so that systemd never runs two updates at once, and a node that starts can ask after it. */
export const UPDATE_UNIT = "fleet-node-os-update"
export type Verb = "os-update" | "reboot" | "run-root"

/** Goes up with every change to the text below, so that the hub can tell an old helper. No update of the node replaces it. */
export const HELPER_VERSION = 1
const VERSION_LINE = "# fleet-node-helper version "
/** From the text of a helper. None when it has no such line. */
export const helperVersionIn = (text: string): Option<number> =>
  List(text.split("\n"))
    .find((l) => l.startsWith(VERSION_LINE))
    .map((l) => l.slice(VERSION_LINE.length))
    .filter((n) => /^[1-9]\d{0,5}$/.test(n))
    .map(Number)

export type HelperParts = {
  readonly path: string
  readonly log: string
  /** It is there while systemd runs the machine. */
  readonly systemd: string
  readonly limitSec: number
}
const REAL: HelperParts = {
  path: "/usr/sbin:/usr/bin:/sbin:/bin",
  log: "/var/log/fleet-node-os-update.log",
  systemd: SYSTEMD,
  limitSec: RUN_COMMAND_MOST_MS / 1000,
}
/** The parts are given only by tests. */
export const helperText = (parts: Partial<HelperParts> = {}): string => {
  const { path, log, systemd, limitSec } = { ...REAL, ...parts }
  return `#!/bin/sh
${VERSION_LINE}${HELPER_VERSION}
# Made by \`fleet-node units --helper\`. Make it again rather than edit it.
# It belongs to root, and sudo runs it for the node with one of three words and nothing else.
PATH=${path}
export PATH
umask 022
cd / || exit 1
[ $# -eq 1 ] || { echo "it takes one word" >&2; exit 64; }

case $1 in
os-update)
  command -v apt-get >/dev/null || { echo "there is no apt-get here" >&2; exit 69; }
  # Into a file: with a pipe to the node, a node that stops would break the update off.
  update="exec >${log} 2>&1 </dev/null
    export DEBIAN_FRONTEND=noninteractive
    apt-get update &&
      apt-get --yes -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade"
  # Not a child of the node's service, which systemd ends with all that is in it.
  if [ -d ${systemd} ] && command -v systemd-run >/dev/null; then
    systemd-run --quiet --collect --wait --unit=${UPDATE_UNIT} /bin/sh -c "$update"
  else
    setsid /bin/sh -c "$update" &
    wait $!
  fi
  code=$?
  tail -c ${MOST_TEXT_BYTES} ${log}
  exit $code
  ;;
reboot)
  exec shutdown -r +1 </dev/null >/dev/null 2>&1
  ;;
run-root)
  # One byte more than there may be, so that a longer text is refused and never cut. The x keeps the line ends.
  text=$(head -c ${MOST_TEXT_BYTES + 1}; printf x)
  text=\${text%x}
  [ "$(printf %s "$text" | wc -c)" -le ${MOST_TEXT_BYTES} ] || { echo "the text is too long" >&2; exit 65; }
  # Not as an argument, which everybody on the machine could read.
  FLEET_NODE_TEXT=$text
  export FLEET_NODE_TEXT
  run='text=$FLEET_NODE_TEXT; unset FLEET_NODE_TEXT; eval "$text"'
  # The node may not end what belongs to root, so it is ended here.
  if command -v timeout >/dev/null; then
    exec timeout -k 5 ${limitSec} /bin/sh -c "$run" </dev/null
  fi
  set -m
  /bin/sh -c "$run" </dev/null &
  program=$!
  (sleep ${limitSec}; kill -TERM -$program; sleep 5; kill -KILL -$program) </dev/null >/dev/null 2>&1 &
  watcher=$!
  wait $program
  code=$?
  kill -TERM -$watcher 2>/dev/null
  exit $code
  ;;
*)
  echo "it doesn't know that word" >&2
  exit 64
  ;;
esac`
}

/** Without the third verb unless it is asked for, so root needs two things: this line, and the word in policy.json. */
export const sudoersText = (user: string, isRoot: boolean): Either<Error, string> => {
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(user))
    return Left(new Error("the name of this user can't go in a sudoers file"))
  if (user === "root") return Left(new Error("the node must not run as root. Print this as the user that runs it"))
  const verbs: ReadonlyArray<Verb> = isRoot ? ["os-update", "reboot", "run-root"] : ["os-update", "reboot"]
  return Right(
    [
      `# Made by \`fleet-node units --sudoers${isRoot ? " --root" : ""}\`. Make it again rather than edit it.`,
      ...verbs.map((v) => `${user} ALL=(root) NOPASSWD: ${HELPER} ${v}`),
    ].join("\n"),
  )
}

const SUDOERS = "/etc/sudoers.d/fleet-node"
export const HELPER_HINTS: ReadonlyArray<string> = [
  "save it as fleet-node-helper and read it, since it will run as root",
  `then run: sudo install -d -o root -m 0755 /usr/local/libexec && sudo install -o root -m 0755 fleet-node-helper ${HELPER}`,
  "it can do nothing until sudo allows it: fleet-node units --sudoers",
  "make it again after you update fleet-node",
]
export const sudoersHints = (isRoot: boolean): ReadonlyArray<string> => [
  "save it as fleet-node.sudoers and check it: visudo -cf fleet-node.sudoers",
  `then run: sudo install -o root -m 0440 fleet-node.sudoers ${SUDOERS}`,
  "anything that runs as this user can then update or restart this machine, with no approval",
  ...(isRoot ? ["with the line for run-root, anything that runs as this user is as good as root"] : []),
]
