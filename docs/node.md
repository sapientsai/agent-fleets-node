# The node: `fleet-node`

A small program for each machine. Every 10 seconds it asks a hub whether there is something to do, and sends along how busy the
machine is. The hub is a program of your own that speaks `fleet-node/contract`: see [the README](../README.md).

- **Nothing calls the machine.** The node opens no port and needs no SSH key. Every exchange is a request that it makes itself.
- **At first it allows nothing.** What a hub may ask is in a file on the machine, and no order can change that file.
- **Whoever owns the hub can do all that this file allows.** So allow only what you would let that hub's owner do.
- **Five actions need a person's approval as well:** a system update, a restart, a command as you or as root, and an update of `fleet-node`
  itself. All five are off until you turn them on. Without them, no command ever comes from the hub: it can name a job, and the command is in the file.

## Join a hub

The hub makes a token for this one machine: 64 hex digits, good once. Then, on the machine:

```bash
fleet-node join https://hub.example <token> --host box-a
fleet-node run      # until ctrl-c
fleet-node status   # what it may do, and how its last request went
fleet-node inventory   # what this machine has, since when and where
fleet-node running     # which agent programs run now
```

- **`--host` is the name that the hub made the token for.** Left out, it is the machine's own name, in small letters.
- **The address starts with `https://`.** Only a hub on this same machine may use `http://`.
- **To join again,** use a new token. The policy that is there stays as it is, and a node that runs needs no restart.
- **Exit code:** 0 when it went well, 1 when this machine has not joined or could not, 2 for a wrong command. `inventory` gives 1 when there is nothing to read. `running` gives 0 also when none runs, and 1 when it could not look at all of them.
- **The token is on the command line,** so it can stay in your shell's history. By then it has been used.

## What it tells the hub

With each request the node sends its last reading of the hardware, the results that the hub doesn't have yet, and this of itself:

- its version, the version of Node, the system and the kind of processor,
- which helper is there, if any, which one this version would install, and whether an update of `fleet-node` is under way,
- which actions it can do. An update of `fleet-node` is one only when the launcher started it. What it **may** do is in `policy.json`, and the hub is not told that.

Once a minute at most, and only when there is something new, it also sends these with `POST v1/history`. `local.json` turns them off, but for the release of the system and the rules:

- how busy the machine was in each minute,
- the release of the system, and which tools are here with their versions,
- when each of those changed, and when the version of `fleet-node` did, as this machine noted it. 0.3.0 doesn't send this,
- how many git clones, rule files, skills, sessions and the like are here, and how many agent programs run. Never which. 0.4.0 doesn't send this,
- how each rule is doing by which the machine mends itself.

**Only if you turn on `tellSessions`** it also sends one row of numbers, an id and times for each session of an agent program. 0.7.0 can't do this. See below.

## Keep it running

First put the program where nothing else will move or empty it:

```bash
npx fleet-node@<version> install
```

- **It copies that version to `~/.local/lib/fleet-node/versions/`,** and beside it a **launcher**: a small program that starts the version that
  is named in `~/.local/state/fleet-node/update.json`. It starts and stops nothing.
- **The first version that you install is the one that runs.** A later `install` changes no more than the files, and says which version still runs.
- **To change to another version by hand,** also to a lower one: stop the service, run `npx fleet-node@<version> install --set-current`, and
  start the service. The same command mends an `update.json` that can't be used.
- **When it says that the launcher was an old one,** restart the service. Nothing that comes from the hub can replace the launcher.

Then `fleet-node units` prints one file, for systemd or for launchd, and says on stderr where to save it. It installs and starts nothing.

On Linux, once this machine has joined:

```bash
mkdir -p ~/.config/systemd/user
fleet-node units --systemd > ~/.config/systemd/user/fleet-node.service
systemctl --user daemon-reload && systemctl --user enable --now fleet-node.service
```

On macOS, once this machine has joined:

```bash
mkdir -p ~/Library/LaunchAgents
fleet-node units --launchd > ~/Library/LaunchAgents/io.github.sapientsai.fleet-node.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/io.github.sapientsai.fleet-node.plist
```

- **The file names Node by its full path.** A package manager that puts each version of Node in its own folder, as Homebrew does, takes that
  path away with an update. Name one that stays, such as `--node /opt/homebrew/bin/node`. An update of `fleet-node` changes nothing in the file.
- **On Linux with nobody logged in,** it runs only after `loginctl enable-linger`.
- **`PATH` is fixed in the file:** the folder of Node, then `/usr/local/bin`, `/usr/bin` and `/bin`. On macOS `/opt/homebrew/bin` comes
  after Node's. A job gets this `PATH`, and not the one of your shell.
- **The launcher starts it again when it ends,** also when it ends because this machine has not joined: after 1 second, then 2, then 4, up to 60.
  Once it was up for 60 seconds, that begins at 1 again. The system starts the launcher again after 10 seconds.
- **They end together.** The launcher passes a stop on, and waits until the program has ended its job. A program whose launcher is gone stops too.

### On macOS

- **It is an agent, so it runs only while you are logged in.** A Mac with no screen needs automatic login.
- **What it prints goes to `~/.local/state/fleet-node/run.log`.** Nothing cuts that file short, so it grows. It gets a line when
  something changes, and not one for each request.
- **To stop it,** run `launchctl bootout gui/$(id -u)/io.github.sapientsai.fleet-node`.
- **What the node syncs is on the drive.** For a sync on macOS, Node asks the drive to empty its own cache too. Only a disk that can't do
  that gets a weaker one.

## What it may do: `policy.json`

`~/.config/fleet-node/policy.json`. It is read again for each order, so a change counts at once.

```json
{
  "policyVersion": 1,
  "actions": { "refresh-reading": "allow", "run-job": "allow" },
  "jobs": {
    "nightly-tests": {
      "command": ["/usr/bin/make", "test"],
      "cwd": "/srv/widgets",
      "timeoutSec": 900
    }
  }
}
```

- **`refresh-reading`** takes a reading of the hardware now, and sends it at once.
- **`run-job`** runs one of the `jobs`, by its name.
- **Only the word `allow` allows.** Any other word, or none, denies that action. (Five more actions have a word of their own, below.) A key that isn't known, or a job that isn't
  right, denies everything, and `fleet-node status` says why.
- **An action that this version doesn't know is ignored,** and the rest still counts. `fleet-node status` names it, so look there when
  you may have misspelled one.
- **`command`** is the full path of a program and then its arguments, each as it is. There is no shell, so `*`, `$HOME` and `|` mean
  nothing special.
- **`cwd`** is a full path, and **`timeoutSec`** is 1 to 3600.
- **No other user may own or change the file,** or everything is denied. `chmod 600` puts that right.

## What it does of its own accord: `local.json`

`~/.config/fleet-node/local.json` is for what this machine does without being asked. It is not needed. You write it, and the node never does.

**A change in it counts from the next start of the node.** The node reads the file when it starts, and not again while it runs. When the file is another one since then, `fleet-node status` says so first. After that it says what the running node does, and what is wrong with the file as it is now.

**Without this file, 0.2.0 does three things by itself that 0.1.0 did not.** It keeps a history of how busy this machine is, on this machine. It tells the hub that history. And it tells the hub the release of the system, and which of a fixed list of tools are here with their versions. It mends nothing until you write a rule.

**From 0.3.0 the node also keeps an inventory,** on this machine. **After 0.3.0 it also tells the hub the changes in it,** each with its date, and it finds more tools: agent programs, and what is in a user's own folders. And it keeps, on this machine only, the names of what your agent programs are set up with, how many sessions they have, and which of them run. See below.

**After 0.4.0 it also tells the hub how many of those there are,** as numbers with no name: how many git clones, and for each agent program how many rule files, skills, commands, subagents, plugins, tool servers and sessions it has, and how many of it run. `{ "localVersion": 1, "counts": false }` turns that off. See below.

| To turn off                                            | Write                                                     |
| ------------------------------------------------------ | --------------------------------------------------------- |
| The history, both keeping it and telling it            | `{ "localVersion": 1, "history": false }`                 |
| Asking for the tools, and telling them                 | `{ "localVersion": 1, "tools": false }`                   |
| Both                                                   | `{ "localVersion": 1, "history": false, "tools": false }` |
| The inventory, both keeping it and telling its changes | `{ "localVersion": 1, "inventory": false }`               |
| Looking at what the agent programs are set up with     | `{ "localVersion": 1, "agentSetup": false }`              |
| Counting the sessions of the agent programs            | `{ "localVersion": 1, "agentSessions": false }`           |
| Noting which agent programs run                        | `{ "localVersion": 1, "agentRunning": false }`            |
| Telling the hub how many there are of these four       | `{ "localVersion": 1, "counts": false }`                  |

Reading the sessions, and telling the hub of each, are off until you turn them on with `sessionIndex` and `tellSessions`.

Then start the node again. The release of the system is still told, because there is no switch for it. The load that the hub was told before stays there, and `history.db` stays on this machine until you delete it.

- **`history`** is on when it is left out, or when there is no file. The node then keeps one sample a minute of how busy the machine was: the processor, the memory, the disk and the graphics card, each as a share from 0 to 100. The hub is told them once a minute, when there are new ones.
- **It is written every 5 minutes** and when the node stops, so that a flash card lasts. A crash loses at most those 5 minutes. The newest 14 days are kept.
- **`tools`** is on too when it is left out. After the first good request and every 6 hours, the node asks each of 19 tools for its version: `node`, `npm`, `pnpm`, `bun`, `deno`, `git`, `gh`, `docker`, `podman`, `ollama`, `claude`, `codex`, `gemini`, `opencode`, `aider`, `python3`, `uv`, `rustc` and `tailscale`. It runs `<tool> --version` in `/`, one at a time and never while a job or a command runs. Only the name and the version number leave the machine.
- **Asking a tool for its version can make that tool write in the home of the node's user.** `rustc` under rustup does, for one, and `gemini` can leave temporary files in `.gemini`. `"tools": false` turns the asking off.
- **It gets nothing from the network by being asked.** The node tells mise, rustup and corepack not to fetch a tool that isn't there yet.
- **A tool counts only when that ends with exit code 0.** A folder that pins another version may use another than the one that is told.
- **The hub is told the release of the system as well,** also with `"tools": false`.
- **`inventory`** is on too when it is left out. It is about the dated changes, both keeping them here and telling the hub. With `false` the hub is still told what is here now, as `tools` says, and it may hold the changes that it was told before. 0.2.0 doesn't know this key. It passes over it, and its `status` names it.
- **`toolDirs`** names at most 8 more folders to look for tools in, each by its full path. `~` is not one. One that isn't right is passed over, and `fleet-node status` names it. See below.
- **`repoDirs`** names at most 8 folders to look for git clones in, each by its full path. Without it, none is looked for. See below.
- **`agentSetup`** is on when it is left out. The node then keeps which rule files, skills, commands, plugins and tool servers the agent programs `claude` and `codex` have, by name and hash. The names and hashes stay on this machine. See below.
- **`agentSessions`** is on when it is left out. The node then keeps how many sessions each agent program has, in which projects, and when the last one was active. To count them it opens none. The hub is told no more than how many. See below.
- **`sessionIndex`** is **off** when it is left out. With `true` the node also reads the sessions, and keeps numbers, ids and times of each on this machine. It needs `inventory` and `agentSessions` on. By itself it tells the hub nothing. See below. 0.5.1 doesn't know this key. It passes over it, and its `status` names it.
- **`tellSessions`** is **off** when it is left out. With `true` the hub is told one row of numbers, an id and times for each of those sessions. It needs `sessionIndex` on. What was told can't be taken back. See below. 0.7.0 doesn't know this key and the next. It passes over them, and its `status` names them.
- **`projects`** names at most 32 folders, each with a name of your own, for `tellSessions`. Without it, the hub is told no name of any project. See below.
- **`agentRunning`** is on when it is left out. The node then notes every 5 minutes which agent programs run, how many of each, since when, and in which folders. It keeps no word of what they were started with. The hub is told no more than how many. See below.
- **`counts`** is on when it is left out. The hub is then told how many there are of what is only kept here: git clones, what the agent programs have, their sessions, and how many run. Never which. See below. 0.4.0 doesn't know this key. It passes over it, and its `status` names it.
- **`heal`** is the list of rules by which the machine mends itself. See below.
- **A key that isn't known is passed over,** and `fleet-node status` names it. A file that isn't right turns all of this off, and `status` says why.
- **No fault in it stops a sync, an order or an update.** A hub that doesn't know the history is asked again in an hour, and after any other fault the node waits a minute. A `history.db` that is broken is thrown away and made again. When it can't be used, no history is kept until the node starts again, and `status` says why.
- **A version of `fleet-node` that is still on trial keeps no history.** It starts once the version has proven itself.

### Where it looks for a tool

A service has a short `PATH`, and a user's own programs are mostly not on it. So the node looks in these folders, and the first program of that name counts:

1. the folders of its own `PATH`,
2. in the home of its user: `.local/bin`, `bin`, `.cargo/bin`, `.bun/bin`, `.deno/bin`, `.opencode/bin`, `.npm-global/bin`, `.local/share/pnpm/bin`, `.local/share/pnpm`, `Library/pnpm/bin`, `Library/pnpm` and `.local/share/mise/shims`,
3. `/opt/homebrew/bin` and `/snap/bin`,
4. those of `toolDirs`, such as `{ "localVersion": 1, "toolDirs": ["/srv/tools/bin"] }`.

The folders of the `PATH` are taken as they are, since the node runs its jobs from there already. Any other folder is passed over, unless all of these hold for the real folder that a link leads to:

- the node's user or root owns it,
- not everybody can write to it,
- when its group can write to it, that is the user's own private group, root's, or on macOS `admin`. The private group is told only by its number, which is then the same as the user's.

A program in such a folder must be owned by the node's user or root as well, and not everybody may write to it. If a tool is missing, look at these first.

**This is only for asking a tool for its version.** A job or a command gets the `PATH` that it always got.

### What this machine has, and since when

The node keeps an inventory of its own machine in `inventory.db`: what is here now, and each change of that with its date. You can read it on the machine, with no hub:

```bash
fleet-node inventory                        # what is here now, since when, when last seen, and where a tool is
fleet-node inventory --kind tool            # only that kind, such as os, program, tool, repo or agent-skill
fleet-node inventory --changes              # each change, the newest first
fleet-node inventory --changes --since 30   # only those of the last 30 days
```

With `--json`, each gives the same as JSON, with its times in milliseconds. The command writes nothing, and works while the node runs.

- **What is kept:** the release of the system, each tool of the list above with its version, and the version of `fleet-node`.
- **Where a tool is stays on this machine.** The hub is never told it, and it is not among the changes. With `--json` it is in `detail`, which also says `"agent": true` for an agent program: `claude`, `codex`, `gemini`, `opencode` and `aider`.
- **A change is written only when something changed.** That a tool is now in another folder is none. The first look writes all that it found. So the first date of a thing says when the node first saw it, and not when it was installed.
- **It needs no hub.** When no request was good in the first minute, the node looks all the same, and then every 6 hours. The hub is told at the next good request. The node notes its own version when it starts.
- **A tool went away when two looks in a row didn't find it.** One look can miss a tool, such as on a busy machine. The count starts anew with the node.
- **With `"tools": false`** nothing is written about tools, also not that one went away. Those that were seen before stay in the list as they were.
- **At most 10,000 changes are kept.** The oldest go first, but never the newest of a thing.
- **The hub is told the changes too,** with the dates that this machine noted, after each start and after each change. They go with the history, so a hub that is away hears of them later. Each time it gets the last 100, and the newest of each thing that is not among those, to put in place of what it held.
- **A hub that kept the changes answers `"changes": "kept"`,** beside `upTo`. After any other good answer the node doesn't count them as told: it tries them again in an hour, and `status` says that the hub doesn't take them. All the rest is told as before. So a hub that is updated later gets them within the hour or so, with no restart of the node.
- **What the hub is not told:** a change of a tool with `"tools": false`, also not one from before, and no change at all with `"inventory": false`. When the changes can't be read, the hub is told all the rest, and `status` says why.
- **A change that can't be written is tried again after the next look,** and `status` says why. The count that `status` gives can be one request behind.
- **It is apart from the history.** A fault in one of the two files costs nothing of the other. An `inventory.db` that is broken or over 64 MB is thrown away and made again, and the changes in it are lost.
- **A version on trial keeps no inventory,** as with the history. An older version leaves the file alone, so after a step back a later one goes on with it.

### How many there are, for the hub

Git clones, what the agent programs are set up with, their sessions and which of them run are kept on this machine by name. **The hub is told only how many there are.** It is on unless you turn it off with `{ "localVersion": 1, "counts": false }` in `local.json`. Then start the node again.

This is all of it, in the key `counts` of `POST v1/history`:

```json
{
  "at": 1798000000000,
  "rows": [
    { "kind": "agent-skill", "agent": "claude", "items": 12, "total": null },
    { "kind": "agent-sessions", "agent": "claude", "items": 3, "total": 41 },
    { "kind": "repo", "agent": null, "items": 7, "total": null }
  ]
}
```

- **`at`** is when the node made it, from the list that it keeps. When it last looked for these things can be earlier, and `fleet-node status` says so when a look failed. A row says of which kind it is, and of which agent program: `claude`, `codex`, `gemini`, `opencode` or `aider`. For `repo`, the git clones, that is null.
- **`items`** is how many things of that kind are here now. **`total`** is what they add up to where each is a number itself: for `agent-sessions` all sessions, where `items` is the number of folders that they are in, and for `agent-running` how many run. Else it is null. No number is over 1,000,000.
- **Nothing else of them is told:** no name, no path, no hash, no version, no branch, no address of a remote, and not when a session was active.
- **What is not here has no row,** and nor has what the node doesn't look at: git clones with no `repoDirs`, and the others with `agentSetup`, `agentSessions` or `agentRunning` off. With `"inventory": false` nothing is counted or told.
- **When:** after each start, and then when a number is another than the hub was last told, once a minute at most. **When none is, they are told again once the hub has had them for an hour,** made anew. So a hub can show that the node still counts. That is one more request an hour at most. After a start they are those of the last look before it, until the node has looked again.
- **A hub that kept them answers `"counts": "kept"`,** beside `upTo`. After any other good answer it is as with the changes: the node tells all the rest, tries the counts again in an hour, and `fleet-node status` says why they are not told. It also says so when they are turned off or can't be read.
- **Turning it off takes nothing back.** The hub may hold the counts that it was told before.

### Git clones

The node can also keep a list of the git clones on this machine: on which branch each is, and whether its commits are at its remote. **It is off until you name folders,** and then it is about what is in those only:

```json
{ "localVersion": 1, "repoDirs": ["/srv/work"] }
```

Start the node again after a change. `fleet-node inventory --kind repo` then shows each clone, and with `--json` all that is known of it.

**No path, no branch and no remote ever leaves this machine.** The hub is told how many clones there are, and no more, unless `"counts"` is `false`.

**No `git` is run, and no file of your work is opened.** The config of a clone can name programs that `git` would run, also for no more than `git status`, and here that would happen unattended in every clone. So the node can't say whether a clone has changes that are not committed.

- **What is read of a clone:** in its `.git`, the files `HEAD`, `config`, `packed-refs`, the refs of the branch, of its remote and of the stash, and the end of `logs/HEAD`. In a worktree, the `.git` file that says where these are. What can't be read, or is over 1 MB, is left out as `null`, and the clone is still in the list.
- **What is kept,** with the folder and the branch: `remote`, the address of `origin` or else of the first remote; `head`, the commit that is checked out; `upstream`; `movedAt`, when that commit last changed here; `stash`, whether there is one; and `worktree`, whether it is one.
- **A name and a password in the address of a remote are taken out** before it is kept, and so is what comes after a question mark. When it can't be told where a password ends, no address is kept.
- **`upstream`** is `"same"` when the commit of the branch is that of its remote, `"differs"` when it is ahead, behind or both, and `"none"` when the branch follows no remote branch, or that is not here. It goes by the last fetch. The node fetches nothing.
- **Where it looks:** in each folder that you name, and at most 4 folders down. It doesn't look inside a clone, in a folder whose name starts with a dot, or in `node_modules`, and it follows no link. A bare clone, with no `.git` in it, is not found.
- **You must own the folder that you name,** and it can't be a link. A clone of another user is passed over. `fleet-node status` names an entry that isn't right.
- **When:** a minute after the start, and then once an hour. It needs no hub. It doesn't run while a job or a command does, or while the version is on trial.
- **How much:** one look ends after 20,000 folders, 1,000 clones or 20 seconds. `fleet-node status` then says which it was, and how many clones are here.
- **Among the changes** are only that a clone came and that it went away, since a branch changes too often. It went away when two looks in a row didn't find it. A look that could not finish, or that could not read a folder that you named, doesn't count.
- **To take them out again,** take the folder out of `repoDirs` and start the node. At its next look the clones that were in it go from the list, and the changes keep that they were there. While an entry of `repoDirs` isn't right, they stay. `"inventory": false` turns off the look too, and leaves the file as it is.

### What the agent programs are set up with

The node keeps which rule files, skills, commands, subagents, plugins and tool servers two agent programs have, `claude` and `codex`, and when one of them changed. **It is on unless you turn it off** with `{ "localVersion": 1, "agentSetup": false }` in `local.json`. Then start the node again: these go from the list, and the changes of before stay in the file.

**Only names and hashes are kept, and none of them ever leaves this machine.** The hub is told how many there are of each kind, unless `"counts"` is `false`. What is in these files is read to work out the hash, and to find the names. It is not kept, and no message repeats it.

| Kind             | For `claude`                                                                             | For `codex`                                          | Its value   |
| ---------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------- | ----------- |
| `agent-rule`     | `.claude/CLAUDE.md`, and each `*.md` in `.claude/rules` and the folders in it            | `.codex/AGENTS.md`, and `.codex/AGENTS.override.md`  | the hash    |
| `agent-skill`    | each folder in `.claude/skills` with a `SKILL.md`                                        | the same in `.agents/skills`, and in `.codex/skills` | that file's |
| `agent-command`  | each `*.md` in `.claude/commands`                                                        | each `*.md` in `.codex/prompts`                      | the hash    |
| `agent-subagent` | each `*.md` in `.claude/agents` and the folders in it                                    |                                                      | the hash    |
| `agent-plugin`   | each plugin in `.claude/plugins/installed_plugins.json`                                  |                                                      | its version |
| `agent-server`   | each of `mcpServers` in `.claude.json`, at the top of it, and in `.claude/settings.json` | each `[mcp_servers.<name>]` in `.codex/config.toml`  | none        |

- **The name** begins with the program, such as `claude/CLAUDE.md`, `claude/rules/style.md`, or `codex/plan` for a skill. A command and a subagent have the name of their file without `.md`. One in a folder of `rules` or `agents` has that in its name, such as `claude/rules/web/style.md`. The node goes 4 folders down.
- **`AGENTS.override.md`** makes `codex` pass over `AGENTS.md`. Both are kept, and `AGENTS.md` then has `overridden` in `detail`.
- **`.agents/skills` is the one folder that is read outside `.claude` and `.codex`,** because `codex` has its user's skills there. When both folders have a skill of one name, the one in `.agents/skills` counts.
- **The hash** is the first 16 digits of the SHA-256 of the file. So you can see that two machines have the same file, and when it changed, but not what is in it. A file over 1 MB has none. Of a skill only `SKILL.md` counts, and not its other files.
- **Of a tool server only its name is kept, and whether it is a program or an address.** Its command, arguments, address, variables and headers can hold a secret, so none of them is kept, and no hash of them either.
- **A plugin** also has `enabled` in `detail` when `settings.json` says whether it is on. That it was turned on or off is not among the changes.
- **Only in the home of the node's user, and only in these places.** `CLAUDE_CONFIG_DIR` and `CODEX_HOME` are not followed. What a project has is not looked at, nor what a plugin brings. Nor are folders below the other ones named here.
- **You must own what is looked at.** A link to a file, a skill or a folder is followed when you own what it leads to. `.claude`, `.codex` and `.agents` themselves can't be links.
- **When:** after the look for git clones, a minute after the start and then once an hour. It needs no hub. It doesn't run while a job or a command does, or while the version is on trial.
- **How much:** at most 500 of a kind for each program, and 5 seconds in all. JSON over 8 MB is not read, nor a `config.toml` over 1 MB.
- **One that is not there any more is gone at the next look.** When its folder or file could not be read, or a limit was reached, nothing of that kind and program counts as gone. `fleet-node status` then says why, and how many of all these are here.

### How many sessions the agent programs have

The node keeps in which projects `claude` and `codex` have sessions, how many, and when the last one was active. **It is on unless you turn it off** with `{ "localVersion": 1, "agentSessions": false }` in `local.json`. Then start the node again: these go from the list, and the changes of before stay in the file.

**No session is opened unless you turn `sessionIndex` on, and then nothing that is read from one leaves this machine.** To count them, the node opens none. No name, size or time of one leaves this machine either. The hub is told how many there are, and in how many folders, unless `"counts"` is `false`. The file of a session holds a whole conversation. For the count, the node only asks the system for the names of folders and files, and for how large each file is and when it last changed.

- **For `claude`** each folder in `.claude/projects` is one thing, such as `claude/-srv-shop`. The program makes that name from the path of the project, and the node keeps it as it is. The files `*.jsonl` right in that folder are counted, and nothing below it, such as the work of subagents.
- **For `codex`** there is one thing for all projects, `codex/sessions`: the files `rollout-*.jsonl` in `.codex/sessions`, up to 3 folders down. To say which project one belongs to, it would have to be opened.
- **What is kept:** the kind `agent-sessions`, the number of sessions as its value, and in `detail` when the newest and the oldest file last changed (`lastAt`, `firstAt`) and the size of all of them (`bytes`). A folder with no session is not in the list.
- **Among the changes** is only that one came or went away. A number or a time that changes is not.
- **You must own what is counted.** `projects` and `sessions` may be links to a folder of yours. `.claude` and `.codex` can't be, and a link further down is passed over.
- **When:** after the look at what the agent programs are set up with, once an hour. It needs no hub. It doesn't run while a job or a command does, or while the version is on trial.
- **How much:** at most 2,000 folders of projects, 50,000 files and 10 seconds. When a limit is reached or a folder can't be read, nothing of that program counts as gone, and `fleet-node status` says why. It also says how many sessions are here in all.

`fleet-node inventory --kind agent-sessions` shows them, the last active first.

### What is in the sessions, in numbers

**This is off. Nothing is read until you turn it on** with `{ "localVersion": 1, "sessionIndex": true }` in `local.json`, and start the node again. Then the node opens the sessions that it counts, those of `claude` and `codex`, and the files of their helpers. It also opens those of `antigravity`, the command line of Antigravity, which it doesn't count for the hub. It keeps one row for each in `sessions.db`. **Nothing of it leaves this machine by this key:** the hub is sent the same requests as without it. Only `tellSessions` changes that, and the next part says how. Turned off again, the node takes `sessions.db` away when it starts.

**What is kept of a session:**

- which agent program it is of, and its own id there (`id`)
- the folder and the branch that it named last (`folder`, `branch`), and the git clone that the folder is in, when the node found that one (`clone`)
- when it began and when something last happened (`startedAt`, `lastAt`), from the times in its lines
- whether these two are the times of its helpers (`timesFrom`, which is then `helpers`, and else not there). More on that below
- how many requests a person typed (`asked`). A command such as `/clear` is none, and nor is what another program or agent sent
- who did the last thing (`last`): `person` or `program` asked for something, `said` is the agent that spoke, `call` is a tool that was asked for and gave nothing back yet, `result` is a tool that did, and `stopped` is a person who cut the agent off
- whether a person or a program started it (`startedBy`), as far as the agent program says. A person at a prompt and another program that types at one look the same
- the tokens of each model (`tokens`): `input`, `output`, `cacheRead`, and what was written to the cache for 5 minutes, for 1 hour, or with no word of how long (`cacheWrite5m`, `cacheWrite1h`, `cacheWrite`). No prices
- how many replies the agent gave (`replies`), those of its helpers with them. It is null where the program gives a reply no id, as older versions of `codex` may not. For `claude` a reply is one answer of the model, and there can be many to one request
- how many helpers with a file of their own it had (`helpers`)
- how many of its lines were passed over: too long, or no JSON (`tooLong`, `broken`).

**What is never kept or shown:** what anybody said or typed, what went into a tool or came out of it, what is in a file, a title, or a summary. To tell who a text is from, the node looks at its first words, and then lets go of them. The file's own name and place are kept only as a hash.

- **The tokens of a helper count for the session that it helps,** each under its own model. A helper is an agent that the agent started, and but for the number of replies it changes nothing else of that session: not what was asked, who did the last thing, or the times, as long as the session has times of its own. For `claude` these are the files `agent-*.jsonl` in the folder `subagents` of the session, up to 3 folders further down. For `codex` they are among the session files, and their first line says whom they help. So `codex` has fewer sessions here than in the count of files that the hub is told, and that count is as it was. A helper whose session isn't here is counted in `fleet-node status`, and added to nobody.
- **A reply counts once on this machine,** however many lines and files it is on. A session that goes on from another can begin with all that was said there. `claude` and `codex` give each reply an id, and a copy has the same one. So the tokens count in the file that was made first, as the file system says. When that one goes away, they count in the next. After files were put back from a backup the first can be another one, but a reply still counts once.
- **How it knows a reply again:** `sessions.db` has 6 bytes of a hash of each id, about 23 bytes with all that goes with it. It keeps 600,000 of them, or 14 MB. When there are more, those of the files that changed longest ago are let go, and `status` says of how many files. Their tokens stay. But if one of these is copied after that, the copy counts again.
- **Where `codex` names no reply,** as older versions may not, its sums are taken, and a copy counts again.
- **Lines of `claude` with no version are passed over.** They were seen where a session's file had been written anew, all in one go. Each has the time of that writing, and none has tokens or a model. What the session spent before that may be in no file any more. So its tokens here are the least that it spent, also when it went on after that with lines that count.
- **A session with no time of its own** has those of its helpers: it began with the first thing that one of them did, and `lastAt` is the last. `timesFrom` is `helpers` then. The session itself can have begun before that and gone on after it. An `asked` of 0 and a null in `last` and `startedBy` mean "not known" in such a row, and not "none". Once the session has a time of its own, only that counts. Without such a helper it has no times. The one cause seen for this is a file that was written anew and did not go on.
- **That a person stopped `codex`** is known by its line `turn_aborted`. This was seen with `codex` 0.179.0, run with a made-up model and stopped by a signal. It was not seen in the session of a person.
- **For `antigravity`** one file of each session is read, `.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`. None of these folders may be a link.
  - **The folder** is not in that file. The node takes it from the program's own list, `conversation_summaries.db`, and reads three columns there: the id of the session, the address of its folder, and the id of the session that it helps. The title and the first words are in that list too, and are never read. Nothing is written beside it. So the newest sessions can be missing there for a while. A session has no folder until the list has it, and each look tries again. A list over 64 MB is not read, which is about 8,000 sessions, and nor is one that is no plain table.
  - **Who started it** is not known (`startedBy` is null): a person and a program look the same in the file. So `asked` counts what a program asked as well.
  - **`stopped`** is a reply that was cut off. That can have been a person or a limit of time. A tool that was cancelled is a `result`, since the agent can go on after it.
  - **A session that ended in an error** can look as if it waits, because the error is not in the file.
  - **The tokens** are as the file has them: `output` has in it what the agent thought, and nothing says how much was written to the cache.
  - **Helpers** are the sessions that the list names another one for. This is not proven on a real file, since none was seen. If a helper begins with a copy of what its session said, those tokens count twice.
  - **The sessions of the Antigravity app and of its editor are not read,** and nor are those of Gemini's own command line.
- **You must own the file,** and it can't be a link. When another file is put in its place just before it is opened, it isn't read.
- **When:** every 5 minutes, and only what is new. It doesn't run while a job or a command does, or while the version is on trial. When there is more to read, the next look comes a minute later, with the newest first. So the first fill of 2 GB takes about 20 minutes, with a second or two of work in each.
- **How much:** a look reads at most 128 MB and 10 seconds. A line over 8 MB is passed over. At most 10,000 sessions and 20,000 files of helpers are kept, the newest, and 8 models of each: what more there are stand together under `null`. The tokens of a helper that isn't kept are missing. When `sessions.db` reaches 48 MB, nothing more is written. Its log, `sessions.db-wal`, is cut back when it is over 8 MB. When another program holds the database open, so that it can't be, nothing is written until that lets go, and `status` says so.
- **A line counts once it has ended.** A file that was written anew is read again from its start. So is a copy, once the file that its replies came from is found.
- **After an update that reads the lines in another way, all is read again.** `sessions.db` is emptied at the start, and fills as at first. So for some minutes `fleet-node sessions` shows only some of them.

`fleet-node sessions` shows them, the last active first. It shows 20, and more with `--limit <number>`. `--json` has all that is kept. `fleet-node status` says whether this is on, how many of the files were read, how many are of helpers, and why not all were read.

### Telling the hub of each session

**This is off. With `"tellSessions": true` the hub is told of each session that the node read: which agent program it is of, its id, when it began and last did something, who did the last thing, who started it, how many requests, replies and helpers there were, and the tokens of each model. What was told can't be taken back:** the hub may keep it after you turn this off, and after the session is gone from this machine.

```json
{
  "localVersion": 1,
  "sessionIndex": true,
  "tellSessions": true,
  "projects": [{ "name": "shop", "path": "/srv/shop" }]
}
```

Start the node again after a change. **See first what would leave:** with only `sessionIndex` on, `fleet-node sessions --told` prints just the rows that the hub would get. It asks no hub. It goes by `local.json` as it is now, so it also shows what a new entry in `projects` would do.

This is all of it, in the key `sessions` of `POST v1/history`:

```json
{
  "epoch": "3b9d1f62-84a7-4c05-b2de-6f10c9a8e743",
  "after": 40,
  "rows": [
    {
      "seq": 41,
      "agent": "claude",
      "id": "0f0f0f0f-0000-4000-8000-00000000000c",
      "startedAt": 1798000000000,
      "lastAt": 1798000360000,
      "last": "said",
      "startedBy": "person",
      "asked": 3,
      "replies": 12,
      "helpers": 1,
      "tokens": [
        {
          "model": "model-a",
          "input": 120,
          "output": 4500,
          "cacheRead": 90000,
          "cacheWrite5m": 0,
          "cacheWrite1h": 800,
          "cacheWrite": 0
        }
      ],
      "project": "shop"
    }
  ]
}
```

- **`timesFrom`** is there only in the row of a session with no time of its own, and is then `"helpers"`: `startedAt` and `lastAt` are those of its helpers. See above for what is not known in such a row. A hub that doesn't know the key yet keeps the row without it, and is not told again when it does. So bring the hub up to date first.
- **Never told:** a folder, a branch, a git clone, a title, a price, or a word that anybody said or typed. A model on your own machine can have the path of its file as its name. Its tokens are then told under `null`. A path that doesn't begin at the top or with a dot, such as `models/a.gguf`, looks like the name of a maker and a model, and is told as it is.
- **A name of a project is told only if you wrote it in `projects`.** It is the word that you wrote there, and nothing that the node read. A session whose folder is that path, or is below it, has the name. When more than one fits, the longest path counts. All other sessions have no key `project` at all.
- **An entry of `projects`** has a `name` of 1 to 63 small letters, digits and dashes, and the full `path` of a folder. `~` is not one. Two paths may have the same name. One that isn't right names nothing, and `fleet-node status` says why.
- **When you take a project off the list,** its sessions are told again without the name. The hub may still keep what it was told before.
- **`seq`** is a number that a row gets when something in it changed, one higher each time. **`epoch`** is a made-up name for this `sessions.db`. The hub answers with the epoch and the highest `seq` that it has, as `"sessions": { "epoch": "…", "upTo": 41 }`, and the node goes on after that. So each row is told once, and again only when it changed. The hub puts it in the place of the one before.
- **`after`** is the number that the node goes on after: what it takes the hub to have, and 0 when it only asks. **A hub that holds less of that epoch takes none of the rows,** and answers with what it holds. The node then tells it all after that. So a hub that was put back from a copy gets back what it lost, once a session here changes or the node starts again.
- **When `sessions.db` itself was put back from a copy,** some rows can stay untold until they change again, because neither side can see it.
- **All is told anew** to another hub, and when `sessions.db` was made anew. Turning `sessionIndex` off takes that file away, so it does that too. Turning only `tellSessions` off and on does not.
- **Not told:** a session with no time of its own and no helper that has one, and one with something that can't be told, such as an id with other signs than letters, digits, dashes and underscores. When two files have the same id, only the one that was active last is told. `fleet-node status` says how many were left out, and why.
- **A session that goes away here** is not taken back from the hub.
- **When:** after a look at the sessions, once a minute at most, in requests of their own. The samples and all the rest go first. What isn't done when the next ones are due is cut off, and goes on after them.
- **How much:** at most 100 rows and 128 KB in one request.
- **A hub that doesn't take them** is asked again in an hour, and `fleet-node status` says so. It gets all the rest as before.

`fleet-node status` says whether the hub is told, how many it has, how many wait, and how many projects have a name.

### Which agent programs run now

```bash
fleet-node running          # looks now: how many of each, since when, and in which folders
fleet-node running --json
```

It knows `claude`, `codex`, `gemini`, `opencode` and `aider`, and shows only those of the user who asks. It needs no service and asks no hub. The node itself notes the same every 5 minutes. **It is on unless you turn it off** with `{ "localVersion": 1, "agentRunning": false }` in `local.json`. Then start the node again, and these go from the list. The command looks all the same.

**No word that a program was started with is kept, shown or logged, and no folder or time ever leaves this machine.** The hub is told how many run of each, unless `"counts"` is `false`. Such a word can be a secret, like a key. Of each process only this is taken: which agent it is, its number, when it started, and its working folder.

- **On Linux** it reads `/proc` and runs nothing. Of a command line it reads the first 4 kB at most, looks whether the first part or the script after `node`, `python`, `bash` and the like has the name of an agent, and drops the rest.
- **On macOS** it runs `/bin/ps`, which gives the name of a program and not its script. So one that `node` or `python` runs is missed there, unless it gives itself its own name. The working folder is not known there.
- **On another system** it is not known, and the command says so.
- **What is kept:** the kind `agent-running`, one thing for each agent that runs, with how many as its value. In `detail` are the oldest start (`oldestAt`), at most 20 folders (`folders`), and how many more there are (`moreFolders`). When none of an agent runs any more, it goes from the list. It is never among the changes.
- **An agent that started itself again as a second process counts once,** as `codex` from npm can do. The first of the two is what counts. One that another agent started through a shell counts by itself.
- **What the node started is left out,** such as an agent that it asks for its version. The command can't tell, so it may show such a one for a moment.
- **When:** a minute after the start and then every 5 minutes, with no hub too. On Linux also while a job runs, on macOS not. Not while the version is on trial.
- **How much:** at most 20,000 processes, and 2 seconds on Linux or 5 on macOS. A look that could not finish changes nothing in the list, and `fleet-node status` says why. It also says how many ran at the last look.

### Rules by which it mends itself

A rule runs a check every so often. When the check has failed so many times in a row, the rule runs a fix.

```json
{
  "localVersion": 1,
  "heal": [
    {
      "name": "web",
      "check": "web-up",
      "fix": "web-restart",
      "everyMinutes": 5,
      "failures": 3,
      "cooldownMinutes": 30,
      "mostPerDay": 3
    }
  ]
}
```

- **`check` and `fix` are names of `jobs` in `policy.json`,** and run as those do, as the node's own user. The words under `actions` don't matter here: they are about what a hub may ask. A hub can't make, change or start a rule, and it never sees what one runs.
- **A check passes when it ends with exit code 0.** Its `timeoutSec` may be at most 60, because an order waits while it runs.
- **`everyMinutes`** is 1 to 1440, and **`failures`** 1 to 10. After a fix the failures are counted from 0 again. The first check comes a minute after the node starts, or later when something else runs.
- **`cooldownMinutes`** is 5 to 10080, and is the least time from one fix to the next. **`mostPerDay`** is 1 to 10, and counts the last 24 hours. After that many the rule gives up until one of them is a day old. Its checks go on.
- **Both limits are counted from the audit log,** so starting the node again or throwing `history.db` away gives a rule no more fixes.
- **A fix is written in the audit log before it runs,** and what came of it after. The first failed check of a streak and a rule that gives up are written too. With no audit line, no fix runs.
- **One thing runs at a time.** No check starts while an order runs, and an order that comes during a check or a fix waits.
- **It goes on without the hub.** The hub is told the name of each rule, how it is doing, and how many fixes ran and when.
- **There can be 8 rules.** When one isn't right, or two have one name, none of them counts. A rule whose job is missing is off until the job is there. `fleet-node status` says why, in both cases.
- **The file is read when the node starts,** so start it again after a change to a rule. `policy.json` is read for each check.

## The five actions that a person approves

An order for one of these is good only with the mark of an approval, which the hub adds after a passkey was tapped for it. In
`policy.json` their word is `approve`, and not `allow`. With `allow` on one of them, the whole file is no good.

```json
"actions": { "os-update": "approve", "reboot": "approve", "run-command": "approve", "run-command-root": "deny", "update-node": "approve" }
```

| Action             | What it does                                                  | What it needs             |
| ------------------ | ------------------------------------------------------------- | ------------------------- |
| `run-command`      | Runs a text in `/bin/sh` as your user, for 10 minutes at most | Only the policy           |
| `os-update`        | `apt-get update` and `apt-get upgrade`. It never restarts     | The helper, and two lines |
| `reboot`           | Restarts the machine, one minute later                        | The helper, and two lines |
| `run-command-root` | Runs a text in `/bin/sh` as root, for 10 minutes at most      | The helper, and a third   |
| `update-node`      | Changes `fleet-node` to one newer version, by its exact hash  | The launcher              |

### What the tap protects, and what it doesn't

- **It stops a stolen shell, a script or an agent on the hub** from giving such an order with no person there. It does not stop somebody
  who fully owns the hub: they can change the hub's program, and this node trusts the mark that it adds.
- **It guards orders from the hub, and not this machine's own user.** Once the two sudoers lines are there, anything that runs as the
  node's user can update or restart this machine with no tap.
- **With the third line, anything that runs as that user is as good as root.**

### The helper and `sudo`

The node never runs as root. It asks `sudo` to run one small script, with one of three fixed words. Read both files before you install them.

```bash
fleet-node units --helper > fleet-node-helper
sudo install -d -o root -m 0755 /usr/local/libexec
sudo install -o root -m 0755 fleet-node-helper /usr/local/libexec/fleet-node-helper

fleet-node units --sudoers > fleet-node.sudoers      # with --root for the third line
visudo -cf fleet-node.sudoers && sudo install -o root -m 0440 fleet-node.sudoers /etc/sudoers.d/fleet-node
```

For the user `ada`, the lines are:

```text
ada ALL=(root) NOPASSWD: /usr/local/libexec/fleet-node-helper os-update
ada ALL=(root) NOPASSWD: /usr/local/libexec/fleet-node-helper reboot
ada ALL=(root) NOPASSWD: /usr/local/libexec/fleet-node-helper run-root
```

- **Root has two locks:** the word in `policy.json`, and the third line, which is printed only for `--root`. To keep root shut, leave both
  as they are.
- **If this user may already run anything with `sudo` and no password, the second lock is open,** and the policy is the only one left. See
  what `sudo -n -l` prints.
- **The lines rely on `sudo` clearing the environment,** as it does unless somebody turned `env_reset` off. With that off, they open more
  than their verbs, since `apt-get` for one reads settings from its environment.
- **The helper and its folder must be root's,** closed to writes by others, and no links. If not, the order is refused: "the helper can't be
  trusted". The folders above are not checked.
- **When `sudo` has no such line,** the order is refused: "sudo does not allow it". A line that asks for a password can pass that check. The
  order then fails, and nothing has run.
- **Make the helper again after you update `fleet-node`,** when its number went up. The number is in its second line, and the node tells
  it to the hub. Nothing that comes from the hub can replace the helper.

### What to know of each

- **A command's text is in the audit log,** with the passkey that approved it, and so is the end of what it printed. Don't put a secret in
  it. The text of `run-command` can be read by everybody on the machine while it runs, as with any `sh -c`. A root command's can't.
- **The node can't end a root command,** so the helper does that after 10 minutes. When the node stops, the command goes on.
- **An update is never broken off,** since that can leave the packages half done. After 60 minutes the hub is told "still running after
  60 minutes", and the update goes on. It also goes on when the node stops. Its log is `/var/log/fleet-node-os-update.log`, written
  anew each time.
- **While an update runs, only `refresh-reading` is done,** also by a node that was started again meanwhile. That one then tells the hub that how
  the update ended is not known.
- **An update keeps a config file that you changed.** It needs `apt-get`. Elsewhere, macOS too, it is refused as unsupported.
- **After `reboot` nothing but `refresh-reading` starts for 5 minutes.** To call a restart off, run `sudo shutdown -c`, or on macOS
  `sudo killall shutdown`.
- **When the machine goes down before the result is written,** the hub shows the order as sent until the node is back. Then it shows it as
  failed: "the node stopped while it ran, and the machine may have restarted". It is never run again.

## An update of `fleet-node`

It needs the launcher, so first [keep it running](#keep-it-running). What a person approves is one exact version and the SHA-512 of its file.

1. The node gets the file from npm, 20 MB and 60 seconds at most, and checks the hash. It follows no redirect. A file that is not the one that was approved is never unpacked.
2. It unpacks that beside the version that runs, and checks that it is `fleet-node`, that version, and fits this Node and this launcher.
3. It tells the hub that the new version waits, and ends. The launcher starts the new one, **on trial**.
4. **The new version stays when the hub has taken a sync from it within 5 minutes and it takes orders.** The hub then hears that the order is done.
5. **If not, the one before runs again,** and the hub hears why: "rolled back: no good sync came within 5 minutes".

- **It also goes back at once** when the new version ends three times, can't be started, or when the launcher itself was started again during the
  trial, as after a power cut.
- **A hub that is away for all of the 5 minutes makes a good version go back too.** That is the safe side. Order it again.
- **A version that was given up is not tried again** without a new approval.
- **It is refused** for the version that runs or an older one, while another such update is under way, and when no launcher started the node.
  To go to an older version, [do it by hand](#keep-it-running).
- **An update waits until a job has ended.** While it gets the file, only `refresh-reading` is done.
- **The version before is kept,** and older ones are taken away once the new one has proven itself. One that was given up is taken away too.
- **It never changes the launcher, the helper or the sudoers lines.** When a version needs a newer launcher, the order fails and says so. Then run
  `npx fleet-node@<version> install` by hand, and restart the service.
- **To get the file from elsewhere,** set `FLEET_NODE_REGISTRY` to the address of another registry in the service's environment. The hash still
  has to be right.

## What happens to an order

1. An order that the node knows already is skipped. The hub sends each one until it has a result, so this is not an error.
2. The node checks that it is for this machine, that its time has come and not passed, and that the policy allows it. The first
   check that fails is the reason that the hub gets.
3. The node claims it, and writes it in the audit log. Only then does it run.
4. The result goes into the log too, and to the hub with the next request. It is kept until the hub has it.

- **One job, command, update or restart runs at a time.** Another one waits at the hub, and gets all its checks when its turn comes. So it can expire while it waits.
- **A job gets only `PATH` and `HOME`** from the environment, and no input.
- **The hub gets the last 2,000 bytes** of what a job printed. Don't let a job print a secret.
- **At its time limit** the job and all that it started get a SIGTERM, and 5 seconds later a SIGKILL. Stopping the node does the same.
  A program that leaves the job's process group is not reached.
- **An order never runs twice.** After a crash, one that had started is told as failed, and the job may have gone on by itself.

## Its files

| File                                       | What it is                                                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `~/.config/fleet-node/node.json`           | The hub, this machine's name, and the credential. For its owner alone                                 |
| `~/.config/fleet-node/policy.json`         | What a hub may ask                                                                                    |
| `~/.config/fleet-node/local.json`          | What this machine does of its own accord                                                              |
| `~/.local/share/fleet-node/history.db`     | How busy this machine was. SQLite puts two more files beside it. Stop the node before you delete them |
| `~/.local/share/fleet-node/inventory.db`   | What this machine has, and when that changed. SQLite does the same here                               |
| `~/.local/share/fleet-node/sessions.db`    | Numbers, ids and times of the sessions. There only with `sessionIndex` on                             |
| `~/.local/state/fleet-node/audit.jsonl`    | Each order that was taken or refused, each fix of a rule, and what came of it                         |
| `~/.local/state/fleet-node/claims/`        | One small file for each order of the last 48 hours, so only one node runs it                          |
| `~/.local/state/fleet-node/outbox.json`    | Results that the hub does not have yet                                                                |
| `~/.local/state/fleet-node/status.json`    | How the last request went                                                                             |
| `~/.local/state/fleet-node/os-update.json` | There while a system update runs                                                                      |
| `~/.local/state/fleet-node/update.json`    | Which version of `fleet-node` runs, and which one is on its way                                       |
| `~/.local/lib/fleet-node/launcher.mjs`     | The launcher, which the system starts                                                                 |
| `~/.local/lib/fleet-node/versions/`        | A folder for each version of the program                                                              |
| `~/.local/state/fleet-node/run.log`        | On macOS, what the node printed when launchd runs it                                                  |

- **The launcher checks what it starts.** The folder of the program, `versions/`, the version's own folder and its `dist/cli.js` must be yours, be no
  links, and be closed to writes by others, and so must `update.json`. If not, it says why and starts nothing.
- **Nobody else may be able to change these folders.** `~/.config/fleet-node`, `~/.local/state/fleet-node` and its `claims/`, and
  `~/.local/lib/fleet-node` and its `versions/` must be real folders and not links, be yours, and be closed to writes by others. If not, `run` and `join` stop before they read, write or
  send anything, and say what to do. A running node doesn't check again until it is started again. `~/.local/share/fleet-node` is held to
  the same, but a fault there only turns the history, the inventory and the index of the sessions off.
- **The folders above them are not checked,** such as your home folder. Whoever can change those can swap these.
- **With no audit line, nothing runs.** When the log can't be written, or has a line in the middle that can't be read, the node takes
  no orders until it is started again. It still sends its readings. `fleet-node status` says why.
- **What a newer version wrote is no fault.** Lines of a kind that isn't known, and keys that aren't known in `node.json` and `update.json`,
  are passed over. So an older version can go on after a step back.
- **Don't delete the log to put that right** while orders may still wait at the hub: the log is what says which ones ran. An order lives
  24 hours at most.
- **When the hub refuses the node (401),** it was revoked or joined again from elsewhere. The node keeps trying and runs nothing.

## What it doesn't do yet

It runs on Linux and macOS only, as your own user. It can't update macOS.

It has no rules yet by which a machine mends itself, though `fleet-node/contract` can already tell of them.
