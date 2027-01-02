# AGENTS.md

This file guides coding agents, and people, who work in this repository.

## What this is

`fleet-node` is a program for each machine. It asks a hub for work, and does only what the machine's own `policy.json` allows. The repository is `agent-fleets-node`, and on npm it is `fleet-node`. README.md is for a new reader, and `docs/node.md` describes all that it does.

- `src/cli.ts` starts the program, and `src/command.ts` is its commands: `join`, `run`, `status`, `inventory`, `running`, `sessions`, `install` and `units`.
- `src/contract.ts` is what a hub and a node say to each other, as pure functions. It is published as `fleet-node/contract`.
- `src/fixtures.ts` is made-up messages as plain data. It is published as `fleet-node/fixtures`.
- `src/node.ts` is the node itself: it syncs, and takes and settles orders. `src/hub.ts` makes the requests.
- `src/policy.ts` says what is allowed. `src/audit.ts` and `src/outbox.ts` keep what was done, and what the hub doesn't know yet.
- `src/database.ts` opens a SQLite file. `src/store.ts` is `history.db`, with the samples that `src/history.ts` makes. `src/facts.ts` is `inventory.db`, with what is here now and each change, which `src/inventory.ts` works out from what `src/tools.ts` looked up. `src/find.ts` says where a tool is looked for, and which folders are passed over. `src/clones.ts` looks for git clones, and `src/clone.ts` reads one with no `git`. `src/setup.ts` looks at what the agent programs are set up with, and `src/toml.ts` finds the tool servers in a `config.toml`. Both give names and hashes only: nothing of what is in a file, also not in a message. `src/sessions.ts` counts the sessions of the agent programs and opens none: only names of files and their `lstat`. Only with `sessionIndex` on does `src/session-index.ts` open them, and read on from where it was. `src/session-lines.ts` takes numbers, ids and times from a line: nothing that anybody said may leave that file. `src/session-db.ts` is `sessions.db`. The hub is told of it only with `tellSessions` on, and then only what `src/session-told.ts` makes: that is the one place where a row for the hub is made, each key by name, and a folder, a branch or a word of anybody may never be one. `src/session-telling.ts` tells those rows, after all the rest. `src/antigravity.ts` reads from the list of that program where a session was begun and whom it helps, and must never select a title. Its sessions are for the index only, and not in the count. `src/session-db.ts` adds the tokens of helpers to their session, and holds a short hash of each reply, so that a copied one counts once. Raise `READER` there when a line is read in another way. `test/measure-sessions.ts` says how fast all that is. `src/running.ts` looks which agent programs run, in `/proc` or with `/bin/ps`. A command line can hold a secret, so nothing of one leaves the function that compares it. What it finds is never a change. `src/look.ts` has what those three looks share. What the hub may be told is the list `TOLD` in `src/inventory.ts`: a new kind is kept here unless it is added there. Of the other kinds in `countedIn` it is told only how many there are, by kind and agent.
- `src/job.ts` runs a job or a command. `src/root.ts` asks `sudo` for the helper, whose text is in `src/helper.ts`.
- `src/about.ts` is what the node tells of itself with each sync. `src/pointer.ts` reads `update.json`, and asks for a switch there.
- `src/stage.ts` gets a new version, checks it and puts it in its folder. `src/version.ts` says which of two versions comes first.
- `src/launcher.ts` keeps one version of the program running, and tries out a new one, and `src/launch.ts` starts it. `src/install.ts` puts both on the machine.
- `src/files.ts` and `src/folders.ts` say which files can be trusted. `src/units.ts` is the text of the systemd and launchd files.

## Checks

```bash
pnpm install
pnpm run ci          # the one check: format, lint, types, tests and build. Changes nothing
pnpm validate        # the same, but fixes format and lint first
```

To run a part of the tests, call Vitest itself, because `pnpm test` always runs them all:

```bash
pnpm exec vitest run test/policy.spec.ts   # one file
pnpm exec vitest run -t "the fixtures"     # by name
```

Type `pnpm run ci`. A bare `pnpm ci` is pnpm's own clean install, not this script.

It must pass on Node 24 and 26, on Linux and macOS. `.github/workflows/node.js.yml` runs all but Node 26 on macOS.

## Rules that keep the node safe to run

- **It opens no port.** Every exchange starts here.
- **What a hub sends is not trusted.** A message is checked with `src/contract.ts` and is taken whole or refused whole. A refusal never repeats what is in it.
- **The machine decides.** An order is run only when `policy.json` allows it, and no order can change that file.
- **No line in the audit log, no work.** The line is on the disk before anything starts. An order never runs twice.
- **What the machine does of its own accord never stops a sync, an order or an update.** It turns itself off, and says so once. None of it starts while the version is on trial. Its settings are in `local.json`, and never in `policy.json`: 0.1.0 refuses that whole file for a key that it doesn't know. A rule of `heal` runs only jobs of `policy.json`, and its limits are counted from the audit log.
- **A token or a credential is never printed or logged.**
- **It never runs as root.** Only the helper does, with one of its fixed words, and an administrator installs it by hand.

## The package

- **No package is needed to run it.** `functype`, `functype-log` and `fleet-collector` are built in, so they are under `devDependencies`, with exact versions. The build fails on any other package, and a test runs the built files where no other package is.
- **The types are not built in.** They ask for `functype`, which is an optional peer dependency. With a copy of its types in here, TypeScript runs out of memory in a program that uses both.
- **It runs nothing when it is installed.** Never add an install script.
- **The contract and the fixtures touch nothing:** no files, no programs, no network.

## The launcher

It is the one part that no update replaces, so an old one must go on working with every later version.

- **It asks for nothing but Node,** and imports no other file of `src`. Keep it small.
- **What the two agree on never changes:** the launcher runs `versions/<version>/dist/cli.js run` with a message channel, and gives its number in `FLEET_NODE_LAUNCHER`. The program stops itself when the channel closes.
- **So do the words of an update:** the keys of `update.json`, `healthy` from a program on trial once it works, and `settled` from the launcher once
  `last` says how the update ended. The program writes only `pending`, and then ends. All the rest is the launcher's.
- **A new version is kept only when `isHealthy` in `src/node.ts` says so.** Whatever else a working version must show goes in there.
- **Raise `LAUNCHER_VERSION` when it does something else.** A test holds the hash of its source. `install` replaces only a launcher with a lower number.
- **`fleetNode.launcher` in `package.json`** is the lowest number that this version of the program can work with.

## Changing the contract

Hubs and nodes of different versions talk to each other. Change `src/contract.ts`, the fixtures and `docs/node.md` together. The bytes that `batchBytes` gives can't change without a new `batchVersion`, because a passkey signs them. The bytes in the fixtures are written out, never worked out.

## Changing what the node writes

An update can be rolled back, and then an older version reads what a newer one wrote.

- **A version on trial writes only what 0.1.0 can read.** It may write a newer form once it is confirmed, and not before.
- **A release may read a new form. Only the next release may write it,** so that one step back by hand is safe too.
- **Readers let be what they don't know:** events in `audit.jsonl`, keys in `node.json` and `update.json`, and actions in `policy.json`. What is broken is still a fault.
- `test/formats.spec.ts` holds each file as 0.1.0 writes it, also by a version on trial. When it fails, you changed a form: follow the rules above, and don't just change the test.
- **Changing the text of the helper raises `HELPER_VERSION`.** A test holds its hash.

## Code

- **Lint is part of the check, and one warning fails it.** `oxlint.config.ts` uses `ts-builds/oxlint-functype`. It covers all of the code: never exempt a file or a folder, and never add a disable comment.
- **functype:** use `Option` for a value that may be absent, `Either` for an answer that may be refused, and `Try` around what may throw. Return a `Left`; don't throw.
- **A shape that goes into a file or a message keeps its nulls,** with its type in `Wire<…>`. Code that decides something from a missing value uses `Option`.
- **`type`, not `interface`.** No `any`. All data is `readonly`.
- **The answer goes to stdout. Everything else goes through `log` in `src/log.ts`,** which writes to stderr. Pass it one string.
- **Comments say why, in plain words and short sentences.** So do the docs and the messages.

## Tests

- They are in `test/*.spec.ts`, and use Vitest. Each has 60 seconds, set in `vitest.config.ts`. One that must be faster measures that itself.
- **What a test expects to be ended is there for 180 seconds by itself,** and so is its own time limit. The job `HOLDS` is one. Anything shorter would
  end in time without help, and the test would pass when nobody ends it.
- **Every name, path and output in a test is made up,** such as `box-a` or `hub.example`.
- Tests write only in a folder from `tempHome()` in `test/fixture.ts`, and give a program that they start a home folder of its own.
- **An update is tested with a registry on this machine,** from `test/registry.ts`. `test/switch.spec.ts` runs whole ones, with the program as it is
  built. `test/quick-launch.ts` is the launcher with shorter times.
- **No test calls the real `sudo`, helper, `systemctl`, `launchctl` or npm.** `fakeRoot()` stands in for the first three.
- A test that needs one system says so with `it.runIf`, and passes on the others.
- Break the code on purpose once, and see the new test fail.

## Versions of the tools

- **Node:** `.nvmrc` holds an exact version, which the publish workflow uses. Pin the patch, never a bare major: npm comes with Node, and some versions of npm can't publish without a token. `engines` is the oldest that users may have.
- **pnpm:** the exact version is in `packageManager`. Change it with `pnpm self-update <version>`, run `pnpm install`, and commit `package.json` and `pnpm-lock.yaml` together.
- **`pnpm/action-setup` is pinned exactly.** Give it no `version:`, because it reads `packageManager`.
- **pnpm's settings** are in `pnpm-workspace.yaml`. An unknown key there fails the install.

## Publishing

CI publishes when a version tag is pushed. Do it only when the owner asks for a release.

```bash
npm version patch   # or minor. It changes package.json, commits, and makes the tag
git push --follow-tags
```

`publish.yml` checks that the tag is the version in `package.json`, runs the check, and publishes with npm's trusted publishing and provenance, so no token is kept. Then it waits for the file to be there, and makes a GitHub release.

- **A version with a dash,** such as `1.2.3-next.0`, goes to npm's `next` tag, and its GitHub release is a pre-release.
- **Never publish a version that is broken on purpose.** It stays on npm.
