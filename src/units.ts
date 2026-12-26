/**
 * `fleet-node units`: the text of a systemd unit or a launchd agent that keeps `fleet-node run` going. Pure: it runs nothing and
 * writes nothing. Saving the text and starting it are its owner's own steps.
 */
import { dirname } from "node:path"

import { Either, Left, Option, Right } from "functype"

export type UnitKind = "launchd" | "systemd"
export const SYSTEMD_UNIT = "fleet-node.service"
export const LAUNCHD_LABEL = "io.github.sapientsai.fleet-node"

export type UnitPaths = {
  /** This Node and this program, by their full paths. A service has no `PATH` to find them with. */
  readonly node: string
  readonly script: string
  /** The node's state folder, where launchd puts what it prints. */
  readonly state: string
}

/** Neither kind of file can hold all of these as they are. So they are refused, and not told, since they could move a cursor. */
const plain = (what: string, text: string): Either<Error, string> =>
  /[\p{Cc}"\\]/u.test(text)
    ? Left(new Error(`${what} has a quote, a backslash or a control character in it, and a unit can't hold that`))
    : Right(text)
/** systemd runs no program that has a single quote in its path. launchd does. */
const runnable = (kind: UnitKind, node: string): Either<Error, string> => {
  if (kind === "systemd" && node.includes("'"))
    return Left(new Error("the path of Node has a single quote in it, and systemd can't run that"))
  // It would end one folder of PATH and start another, which could be anywhere.
  if (dirname(node).includes(":"))
    return Left(new Error("the path of Node has a colon in it, and PATH can't hold that"))
  return plain("the path of Node", node)
}

const USUAL = "/usr/local/bin:/usr/bin:/bin"
/** Fixed, so that what a job finds does not hang on the shell of whoever printed the unit. */
const pathFor = (kind: UnitKind, node: string): string =>
  [dirname(node), ...(kind === "launchd" ? ["/opt/homebrew/bin"] : []), USUAL].join(":")

/** systemd takes `$$` for a dollar in an argument, but not in the path of the program or a variable, which it uses as they are. */
const quoted = (text: string): string => `"${text.replaceAll("%", "%%")}"`
const quotedArg = (text: string): string => quoted(text).replaceAll("$", () => "$$")

const systemdText = ({ node, script }: UnitPaths): string =>
  `# Made by \`fleet-node units\`. Make it again rather than edit it.
[Unit]
Description=fleet-node: ask the hub for work

[Service]
Environment=${quoted(`PATH=${pathFor("systemd", node)}`)}
ExecStart=${quoted(node)} ${quotedArg(script)} run
Restart=always
RestartSec=10
# The node ends its own job, so it alone is told to stop.
KillMode=mixed
TimeoutStopSec=15

[Install]
WantedBy=default.target`

const xml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

const launchdText = ({ node, script, state }: UnitPaths): string =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Made by "fleet-node units". Make it again rather than edit it. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(script)}</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(pathFor("launchd", node))}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(`${state}/run.log`)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(`${state}/run.log`)}</string>
</dict>
</plist>`

/** The text of the file, or why there can't be one. */
export const unitText = (kind: UnitKind, paths: UnitPaths): Either<Error, string> =>
  Either.sequence([
    runnable(kind, paths.node),
    plain("the path of this program", paths.script),
    ...(kind === "launchd" ? [plain("the path of the state folder", paths.state)] : []),
  ]).map(() => (kind === "systemd" ? systemdText(paths) : launchdText(paths)))

const AGENT = `~/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`
const STEPS: Readonly<Record<UnitKind, ReadonlyArray<string>>> = {
  systemd: [
    `save it as ~/.config/systemd/user/${SYSTEMD_UNIT}, then run: systemctl --user daemon-reload && systemctl --user enable --now ${SYSTEMD_UNIT}`,
    "to keep it running with nobody logged in, run: loginctl enable-linger",
  ],
  launchd: [
    `save it as ${AGENT}, then run: launchctl bootstrap gui/$(id -u) ${AGENT}`,
    "it runs only while you are logged in, so a Mac with no screen needs automatic login",
  ],
}
const SYSTEM: Readonly<Record<UnitKind, readonly [platform: string, name: string]>> = {
  systemd: ["linux", "Linux"],
  launchd: ["darwin", "macOS"],
}
/** What to do with the text, and what could stop it from working later. */
export const unitHints = (kind: UnitKind, script: string, platform: string): ReadonlyArray<string> => {
  const [needed, name] = SYSTEM[kind]
  return [
    ...STEPS[kind],
    "it names this Node and this program by their full paths, so make it again after you update or move either",
    ...Option(/[/](?:_npx|dlx)[/]/.exec(script))
      .map(
        () => "this program runs from a cache that can be emptied at any time; install it first, and make this again",
      )
      .toArray(),
    ...(platform === needed
      ? []
      : [`this file is for ${name}, and this machine is not; make it on the machine that will run it`]),
  ]
}
