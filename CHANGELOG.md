# Changelog

## 0.1.0, not released yet

- `fleet-node join`, `run`, `status` and `units`: a node that asks a hub for work, and does only what its own `policy.json` allows.
- With each sync the node tells its version, its system, its helper and what it can do.
- `fleet-node/contract`: what a hub and a node say to each other, for a program that is a hub.
- `fleet-node/fixtures`: made-up messages, with the exact bytes that a passkey signs.
