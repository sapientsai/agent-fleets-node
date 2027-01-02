# Changelog

## 0.9.0, 2027-01-02

- Fixed: a session with no time of its own now has the first and the last time of its helpers, in `fleet-node sessions` and in the row for the hub. Before, it had none and was not told, so the tokens of its helpers were missing at the hub. Such a row has `"timesFrom": "helpers"`, and what was asked, who did the last thing and who started it are not known in it. A session with its own times is as it was. One with neither still is not told. **After the update all sessions are read once more** where `sessionIndex` is on.
- Added: `SessionRow` in `fleet-node/contract` may have `timesFrom`, and `fleet-node/fixtures` has a request with it. A hub on 0.8.0 takes the row and drops the key. **Update the hub before the nodes**, or it keeps these rows without the key until they change.
- Changed: `docs/node.md` said that lines of `claude` with no version were counted in another session. That was wrong: they are of a file that was written anew, and what was spent before that may be in no file.

## 0.8.0, 2027-01-01

**The node can now tell the hub of each session of an agent program. It is off unless you turn it on** with `"tellSessions": true` in `local.json`, beside `sessionIndex`. Until then the hub is sent the same requests as before. What was told can't be taken back.

- Added: with `tellSessions` on, `POST v1/history` has one more key, `sessions`, in requests of their own. It has a row for each session that is new or changed: the agent program, the id, when it began and last did something, who did the last thing, who started it, how many requests, replies and helpers, and the tokens of each model. No folder, branch, title, price or word of anybody. `docs/node.md` shows all that is sent.
- Added: `projects` in `local.json` gives folders a name of your own. Only sessions in those folders are told with a name of a project, and it is the one that you wrote.
- Added: `fleet-node sessions --told` prints just the rows that the hub would get, also before you turn it on. `fleet-node status` says whether they are told, how many the hub has, how many wait, and which were left out.
- Added: the row of a session has `replies`, how many replies the agent gave. **So after the update all sessions are read once more** where `sessionIndex` is on.
- Added: a hub that takes the sessions answers with `"sessions": { "epoch", "upTo" }`. One that doesn't know them passes over the key. The node then tells it all the rest, and asks again in an hour.
- Added: `fleet-node/contract` has `sessionsIn`, `sessionRowIn`, `SessionsTold`, `SessionRow`, `SessionTokens`, `MOST_SESSION_ROWS` and `MOST_SESSION_BYTES`, and `fleet-node/fixtures` has requests and an answer with the key. Those without it are still good. In `HistoryBytes` each request now has `sessions` too, null where there are none.

## 0.7.0, 2027-01-01

- Added: with `sessionIndex` on, the node also reads the sessions of `antigravity`, the command line of Antigravity, and `fleet-node sessions` shows them among the others. The folder of a session comes from that program's own list, of which the node reads no title. All of it stays on the machine: the hub is not told how many there are either. `docs/node.md` says what can't be known of them, such as who started one. After the update all sessions are read again.
- Added: `fleet-node status` says first when `local.json` changed since the node started, since that counts only from the next start. After that it says what the running node does. Before, it could call a thing on that the running node had off.
- Fixed: the log beside `sessions.db` has a limit too, of 8 MB. Before, it could grow without end while another program held the database open.

## 0.6.0, 2027-01-01

**The node can now read the sessions of `claude` and `codex`, for numbers, ids and times. It is off unless you turn it on** with `"sessionIndex": true` in `local.json`. Until then it opens none, as before. **Nothing that is read from one leaves the machine:** the hub is sent the same requests.

- Added: with `sessionIndex` on, `sessions.db` has one row for each session: its id, folder, branch and git clone, when it began and when something last happened, how many requests a person typed, who did the last thing, who started it, and the tokens of each model. The tokens of helpers that have a file of their own count for the session that started them, and a reply that stands in more than one session counts once. Nothing that anybody said or typed is kept, and no title, tool input or output. `docs/node.md` has the whole list, and the limits. Turned off again, the file is taken away.
- Added: `fleet-node sessions [--json] [--limit <number>]` shows them, the last active first.
- Added: `fleet-node status` says whether the sessions are read, how many of the files were, how many of them are of helpers, and why not all.

## 0.5.1, 2027-01-01

- Changed: the counts are told again each hour though none changed, so a hub can show that the node still counts. That is one more request an hour at most, with the same numbers and a new `at`. The contract is as it was.

## 0.5.0, 2027-01-01

**After the update the node tells the hub how many of some things are on its machine, unless you turn it off.** 0.4.0 told the hub nothing of these. They are numbers only: how many git clones, and for each agent program, such as `claude`, how many rule files, skills, commands, subagents, plugins, tool servers and sessions it has, and how many of it run. **No name, path, hash, version, branch, address or time of any of them leaves the machine.** `"counts": false` in `local.json` turns it off. `docs/node.md` shows all that is sent.

- Added: `POST v1/history` has one more key, `counts`: when they were made, and one row for each kind and agent program. They are told after each start, and when a number is another. What the node doesn't look at has no row.
- Added: a hub that kept the counts answers `"counts": "kept"`. One that doesn't know them passes over the key. The node then tells it all the rest, and tries the counts again in an hour.
- Added: `fleet-node/contract` has `countsIn`, `Counts`, `CountRow`, `MOST_COUNTS` and `MOST_COUNT`, and `fleet-node/fixtures` has requests and answers with the key. Those without it are still good. In `HistoryBytes` each request now has `counts` too, null where there are none.
- Added: `fleet-node status` says why the hub is not told of the counts: they are turned off or can't be read, or the hub doesn't take them.

## 0.4.0, 2026-12-30

**After the update the node looks at your agent programs, such as `claude` and `codex`, unless you turn it off.** All of it stays on the machine: the hub is told none of it. `docs/node.md` says what is read.

1. **What they are set up with:** the names of their rule files, skills, commands, subagents, plugins and tool servers, with a hash or a version. It keeps nothing of what is in those files. `"agentSetup": false` in `local.json` turns it off.
2. **How many sessions they have,** in which projects, how large, and when the last one was active. It never opens a session. `"agentSessions": false` turns it off.
3. **Which of them run,** noted every 5 minutes: how many, since when, and on Linux in which folders. It keeps no word that they were started with. `"agentRunning": false` turns it off.

**And it tells the hub two things that 0.3.0 did not.**

1. **More tools, with their versions.** It looks for the agent programs `gemini`, `opencode` and `aider` too. And it finds tools in a user's own folders, such as `~/.local/bin`, which the short `PATH` of a service hid. `"tools": false` in `local.json` turns off all of the tools.
2. **When each thing on its machine changed:** the release of the system, the tools, and its own version, each with the date that the node noted. `"inventory": false` turns it off, together with keeping them, and `"tools": false` leaves out the tools.

- Added: `inventory.db` has what is here now beside the changes, with where each tool is and when it was last seen. 0.3.0 can still use the file. Where a tool is never leaves the machine.
- Added: `fleet-node inventory` tells where each tool is, and when each thing was last seen. With `--json` each has `detail` and `seenAt`.
- Added: `"toolDirs"` in `local.json` names up to 8 more folders to look for tools in. A folder that is not on the `PATH` is passed over when others can write to it. `docs/node.md` has the rules.
- Added: `fleet-node status` tells how many things are here now.
- Added: the node can keep a list of the git clones on its machine, each with its branch and whether its commits are at its remote. **It does nothing until you name folders** with `"repoDirs"` in `local.json`. It runs no `git`, and nothing of a clone is told to the hub. `docs/node.md` says what is read.
- Added: `fleet-node inventory --kind <kind>` gives only that kind, such as `tool`, `repo`, `agent-skill` or `agent-sessions`.
- Added: `fleet-node running` looks which agent programs run now: `claude`, `codex`, `gemini`, `opencode` and `aider`. It needs no service and asks no hub.
- Added: `fleet-node status` tells how many of these are here, and why the last look could not finish.
- Changed: when one look can't be written, `fleet-node status` goes on saying so until that look is written, also when another one was.
- Changed: a tool that is asked for its version is told not to fetch anything: mise, rustup and corepack would do that for one that isn't there yet.

- Added: `POST v1/history` has one more key, `changes`: the last 100 changes, and the newest of each thing that is not among those. A hub puts them in place of what it held. They are told after each start and after each change.
- Added: a hub that kept the changes answers `"changes": "kept"`. One that doesn't know them passes over the key and answers as before. The node then tells it all the rest, and tries the changes again in an hour, so a hub that is updated later needs no restart of the nodes.
- Added: `fleet-node/contract` has `changesIn`, `Change` and `MOST_CHANGES`, and `fleet-node/fixtures` has requests and an answer with the key. A request and an answer without it are still good.
- Added: `fleet-node status` says why the hub is not told of the changes: they can't be read, or the hub doesn't take them.

## 0.3.0, 2026-12-30

**After the update the node does two things by itself that 0.2.0 did not.** It keeps a dated history of what its machine has, on that machine. And it looks at its tools also when the hub is away. The hub is told no more than before. `docs/node.md` in the repository says how to turn it off.

- Added: the node keeps each change of what its machine has, with its date: the release of the system, 16 tools with their versions, and its own version. It is in the new `~/.local/share/fleet-node/inventory.db`, and the hub is told no more than before. `"inventory": false` in `local.json` turns it off.
- Added: `fleet-node inventory` tells what is here and since when, with no hub. `--changes` gives the changes, `--since <days>` only the last ones, and `--json` gives either as JSON.
- Added: `fleet-node status` tells how many changes are kept, and when the last was.
- Changed: the node looks at its tools also when the hub is away: a minute after it starts, and then every 6 hours. Before, it waited for a good request.

## 0.2.0, 2026-12-27

**After the update the node does three things by itself that 0.1.0 did not.** It keeps a history of how busy the machine is, tells the hub that history, and tells the hub the release of the system and which tools are there. `docs/node.md` in the repository says how to turn the history and the tools off. There is no switch for the release of the system.

- Added: one sample a minute of how busy the machine was, for 14 days, in `~/.local/share/fleet-node/history.db`. The hub is told of them with `POST v1/history`, beside the syncs. `"history": false` in the new `local.json` turns it off.
- Added: the hub is told the release of the system, and which of 16 tools are there with their versions. `"tools": false` in `local.json` turns the tools off.
- Added: the machine can mend itself. With `heal` in `local.json`, a job of `policy.json` is run as a check, and another as its fix when the check keeps failing. Without such a rule nothing is run.
- Added: `fleet-node status` tells of the history, of `local.json` and of the rules in it.
- Added: each sync tells which helper this version would install.
- Added: `fleet-node/contract` and `fleet-node/fixtures` have the messages of that history.
- Changed: the folder of a version that was given up is taken away. Before, it stayed until a later update worked.
- Changed: how an update ended is also looked at after each good sync, so the hub hears of it when the launcher's word was lost. Before, it heard at the next start.
- Changed: a job of another node that ends just as it is looked at is no longer told of as failed.
- Changed: the reading comes from `fleet-collector` 0.2.0.

## 0.1.0, 2026-12-27

- `fleet-node join`, `run`, `status` and `units`: a node that asks a hub for work, and does only what its own `policy.json` allows.
- `fleet-node install`: puts a version in a folder of its own, with a launcher that keeps it running and starts it again when it ends.
- `update-node`: an order that changes the program to one approved version, by its hash. A version that doesn't reach the hub within 5 minutes, or keeps ending, is taken back.
- With each sync the node tells its version, its system, its helper and what it can do.
- `fleet-node/contract`: what a hub and a node say to each other, for a program that is a hub.
- `fleet-node/fixtures`: made-up messages, with the exact bytes that a passkey signs.
