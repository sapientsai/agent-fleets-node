/** The file that keeps the node running. Every path here is made up. */
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { placesIn } from "../src/files"
import { unitHints, type UnitKind, unitText } from "../src/units"
import { call, fakeHub, joined, NODE, places, put, tempHome } from "./fixture"

const PLAIN = { node: "/opt/node/bin/node", launcher: "/opt/app/launcher.mjs", state: "/srv/ada/state" }
const text = (kind: UnitKind, more: Partial<typeof PLAIN> = {}): string =>
  unitText(kind, { ...PLAIN, ...more }).orThrow()
const why = (kind: UnitKind, more: Partial<typeof PLAIN>): string =>
  unitText(kind, { ...PLAIN, ...more }).fold(
    (e) => e.message,
    () => "it was printed",
  )

describe("the text", () => {
  it("is this for systemd", () => {
    expect(text("systemd")).toBe(`# Made by \`fleet-node units\`. Make it again rather than edit it.
[Unit]
Description=fleet-node: ask the hub for work

[Service]
Environment="PATH=/opt/node/bin:/usr/local/bin:/usr/bin:/bin"
ExecStart="/opt/node/bin/node" "/opt/app/launcher.mjs"
Restart=always
RestartSec=10
# The launcher tells the node to stop, and the node ends its own job. So the launcher alone is told.
KillMode=mixed
TimeoutStopSec=15

[Install]
WantedBy=default.target`)
  })
  it("is this for launchd", () => {
    expect(text("launchd")).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Made by "fleet-node units". Make it again rather than edit it. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.github.sapientsai.fleet-node</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/node/bin/node</string>
    <string>/opt/app/launcher.mjs</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/node/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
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
  <string>/srv/ada/state/run.log</string>
  <key>StandardErrorPath</key>
  <string>/srv/ada/state/run.log</string>
</dict>
</plist>`)
  })
  it("holds a space, a percent sign and a dollar as each kind wants them", () => {
    const odd = { node: "/a b/50%/$x/node", launcher: "/c d/60%/$y/cli.js", state: "/e & <f>" }
    const unit = text("systemd", odd)
    // A dollar is doubled in an argument only.
    expect(unit).toContain('\nExecStart="/a b/50%%/$x/node" "/c d/60%%/$$y/cli.js"\n')
    expect(unit).toContain('\nEnvironment="PATH=/a b/50%%/$x:/usr/local/bin:/usr/bin:/bin"\n')
    const agent = text("launchd", odd)
    expect(agent).toContain("<string>/a b/50%/$x/node</string>\n    <string>/c d/60%/$y/cli.js</string>")
    expect(agent).toContain("<string>/e &amp; &lt;f&gt;/run.log</string>")
  })
  it.each<readonly [string, string]>([
    ["a quote", '"'],
    ["a backslash", "\\"],
    ["a line break", "\n"],
    ["an escape", "\u001b"],
    ["a control character of the upper set", "\u0085"],
  ])("can't be made with %s in a path, and never repeats it", (_, bad) => {
    for (const kind of ["systemd", "launchd"] as const)
      for (const key of ["node", "launcher"] as const) {
        const said = why(kind, { [key]: `/a${bad}b/x` })
        expect(said).toMatch(/has a quote, a backslash or a control character/)
        expect(said).not.toContain(bad)
      }
    expect(why("launchd", { state: `/a${bad}b` })).toMatch(/the state folder/)
  })
  it("can't be made with a colon in the folder of Node, nor for systemd with a single quote in its path", () => {
    for (const kind of ["systemd", "launchd"] as const) {
      expect(why(kind, { node: "/a:b/node" })).toMatch(/colon/)
      expect(why(kind, { launcher: "/a:b/cli.js" })).toBe("it was printed")
      expect(why(kind, { launcher: "/a'b/cli.js" })).toBe("it was printed")
    }
    expect(why("systemd", { node: "/a'b/node" })).toMatch(/single quote/)
    expect(why("launchd", { node: "/a'b/node" })).toBe("it was printed")
  })
  it.runIf(process.platform === "darwin")("is read by macOS as it was meant (needs plutil, so macOS only)", () => {
    const paths = { node: "/a b/50%/$x/node", launcher: "/c'd/&<e>/cli.js", state: "/f g" }
    const file = join(tempHome(), "a.plist")
    put(file, `${text("launchd", paths)}\n`)
    const read = spawnSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" })
    expect(JSON.parse(read.stdout)).toEqual({
      Label: "io.github.sapientsai.fleet-node",
      ProgramArguments: [paths.node, paths.launcher],
      EnvironmentVariables: { PATH: "/a b/50%/$x:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" },
      ...{ RunAtLoad: true, KeepAlive: true, ThrottleInterval: 10, ProcessType: "Background" },
      ...{ StandardOutPath: "/f g/run.log", StandardErrorPath: "/f g/run.log" },
    })
  })
  it.runIf(spawnSync("systemd-analyze", ["--version"]).status === 0)(
    "is taken by systemd, which finds the program (needs systemd-analyze, so Linux only)",
    () => {
      const home = tempHome()
      const dir = join(home, "a b", "50%h", "$x")
      mkdirSync(dir, { recursive: true })
      const node = join(dir, "node")
      put(node, "#!/bin/sh\n")
      chmodSync(node, 0o755)
      const verify = (path: string) => {
        const file = join(home, "fleet-node.service")
        put(file, `${text("systemd", { node: path })}\n`)
        return spawnSync("systemd-analyze", ["verify", "--user", "--man=no", file], { encoding: "utf8" })
      }
      expect(verify(node)).toMatchObject({ status: 0, stderr: "" })
      expect(verify(join(dir, "other")).stderr).toMatch(/not executable|No such file/)
    },
  )
})

describe("the hints", () => {
  const hints = (kind: UnitKind, node: string, platform: string) => unitHints(kind, node, platform).join("\n")
  it("say where to save it and how to start it", () => {
    const linux = hints("systemd", PLAIN.node, "linux")
    expect(linux).toContain("~/.config/systemd/user/fleet-node.service")
    expect(linux).toContain("systemctl --user daemon-reload && systemctl --user enable --now fleet-node.service")
    expect(linux).toContain("loginctl enable-linger")
    const mac = hints("launchd", PLAIN.node, "darwin")
    expect(mac).toContain(
      "launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/io.github.sapientsai.fleet-node.plist",
    )
    expect(mac).toContain("automatic login")
    expect(linux + mac).not.toMatch(/belongs to one version|this machine is not/)
  })
  it("warn of a Node that an update takes away", () => {
    const passing = [
      "/opt/homebrew/Cellar/node/24.20.0/bin/node",
      "/srv/ada/.nvm/versions/node/v24.20.0/bin/node",
      "/srv/ada/.local/share/fnm/node-versions/v24.20.0/installation/bin/node",
      "/run/user/1000/fnm_multishells/12_34/bin/node",
      "/srv/ada/.volta/tools/image/node/24.20.0/bin/node",
    ]
    const staying = [
      "/usr/bin/node",
      "/opt/homebrew/bin/node",
      "/opt/homebrew/opt/node@24/bin/node",
      "/opt/node24/bin/node",
    ]
    const warned = (node: string) => hints("systemd", node, "linux").includes("belongs to one version")
    expect([passing.filter((n) => !warned(n)), staying.filter(warned)]).toEqual([[], []])
  })
  it("warn of the wrong kind of machine", () => {
    expect(hints("launchd", PLAIN.node, "linux")).toContain("this file is for macOS")
    expect(hints("systemd", PLAIN.node, "darwin")).toContain("this file is for Linux")
  })
})

describe("fleet-node units", () => {
  it("prints the file on stdout and the rest on stderr, and writes nothing", async () => {
    const home = tempHome()
    const cwd = readdirSync(".")
    for (const [flag, kind] of [
      ["--systemd", "systemd"],
      ["--launchd", "launchd"],
    ] as const) {
      const run = spawnSync(NODE, ["--import", "tsx", "src/cli.ts", "units", flag], {
        ...{ encoding: "utf8", env: { ...process.env, HOME: home } },
      })
      const [state, launcher] = [placesIn(home).state, join(placesIn(home).code, "launcher.mjs")]
      expect(run).toMatchObject({ status: 0, stdout: `${text(kind, { node: NODE, launcher, state })}\n` })
      expect(run.stderr).toMatch(/run this first: fleet-node install[^]*join first/)
    }
    expect(readdirSync(home)).toEqual([])
    expect(readdirSync(".")).toEqual(cwd)
  }, 20_000)
  it("takes the Node that it is given, by its full path only", async () => {
    const p = places()
    const given = await call(p, "units", "--systemd", "--node", "/opt/other/node")
    expect([given.code, given.out]).toEqual([0, expect.stringContaining('\nExecStart="/opt/other/node" "')])
    expect(given.err).toContain("there is no Node at that path")
    expect((await call(p, "units", "--systemd", "--node", NODE)).err).not.toContain("there is no Node")
    expect(await call(p, "units", "--systemd", "--node", "bin/node")).toMatchObject({ code: 2, out: "" })
  })
  it("says to join first only when this machine has not", async () => {
    const [hub, p] = [await fakeHub(), places()]
    expect((await call(p, "units", "--systemd")).err).toContain("join first")
    joined(p, hub.url)
    const after = await call(p, "units", "--systemd")
    expect([after.code, after.err.includes("join first"), hub.seen]).toEqual([0, false, []])
  })
  it.each([
    ["neither kind", ["units"]],
    ["both kinds", ["units", "--systemd", "--launchd"]],
    ["a name", ["units", "--systemd", "--host", "box-a"]],
    ["a word more", ["units", "--systemd", "now"]],
    ["a Node for the helper", ["units", "--helper", "--node", "/usr/bin/node"]],
    ["a Node for another command", ["install", "--node", "/usr/bin/node"]],
    ["a word of another command", ["units", "--systemd", "--set-current"]],
    ["a kind for another command", ["run", "--systemd"]],
    ["a kind for a join", ["join", "https://hub.example", "7a".repeat(32), "--launchd"]],
  ])("gives 2 for %s, and prints nothing", async (_, argv) => {
    expect(await call(places(), ...argv)).toMatchObject({ code: 2, out: "" })
  })
})
