# Changelog

## 0.1.0, not released yet

- `fleet-node join`, `run`, `status` and `units`: a node that asks a hub for work, and does only what its own `policy.json` allows.
- `fleet-node install`: puts a version in a folder of its own, with a launcher that keeps it running and starts it again when it ends.
- `update-node`: an order that changes the program to one approved version, by its hash. A version that doesn't reach the hub within 5 minutes, or keeps ending, is taken back.
- With each sync the node tells its version, its system, its helper and what it can do.
- `fleet-node/contract`: what a hub and a node say to each other, for a program that is a hub.
- `fleet-node/fixtures`: made-up messages, with the exact bytes that a passkey signs.
