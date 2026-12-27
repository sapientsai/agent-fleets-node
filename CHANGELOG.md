# Changelog

## Not released yet

- Changed: the folder of a version that was given up is taken away. Before, it stayed until a later update worked.
- Changed: how an update ended is also looked at after each good sync, so the hub hears of it when the launcher's word was lost. Before, it heard at the next start.
- Changed: a job of another node that ends just as it is looked at is no longer told of as failed.
- The node keeps one sample a minute of how busy the machine was, for 14 days, in `~/.local/share/fleet-node/history.db`. It tells the hub of them with `POST v1/history`, beside the syncs. `"history": false` in the new `local.json` turns it off.
- The node tells the hub the release of the system, and which of 16 tools are there with their versions. `"tools": false` in `local.json` turns the tools off.
- The machine can mend itself: with `heal` in `local.json`, a job of `policy.json` is run as a check, and another as its fix when the check keeps failing. Without such a rule nothing is run.
- `fleet-node status` tells of the history, of `local.json` and of the rules in it.
- Each sync tells which helper this version would install.
- `fleet-node/contract` and `fleet-node/fixtures` have the messages of that history.
- The reading comes from `fleet-collector` 0.2.0.

## 0.1.0, 2026-12-27

- `fleet-node join`, `run`, `status` and `units`: a node that asks a hub for work, and does only what its own `policy.json` allows.
- `fleet-node install`: puts a version in a folder of its own, with a launcher that keeps it running and starts it again when it ends.
- `update-node`: an order that changes the program to one approved version, by its hash. A version that doesn't reach the hub within 5 minutes, or keeps ending, is taken back.
- With each sync the node tells its version, its system, its helper and what it can do.
- `fleet-node/contract`: what a hub and a node say to each other, for a program that is a hub.
- `fleet-node/fixtures`: made-up messages, with the exact bytes that a passkey signs.
