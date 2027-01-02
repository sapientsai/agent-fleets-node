# agent-fleets-node

A small program for each machine. Every 10 seconds it asks a **hub** whether there is something to do, and sends along how busy the machine is. The hub is a program of your own, on a machine that you trust.

- **Nothing calls the machine.** It opens no port and needs no SSH key. Every exchange is a request that it makes itself.
- **At first it allows nothing.** What the hub may ask is in a file on the machine, and no order can change that file.
- **Five actions need a person's approval as well:** a system update, a restart, a command as you or as root, and an update of this program.
- **An update that doesn't work is taken back.** A new version has 5 minutes to reach the hub. If it can't, the one before runs again.

It runs on Linux and macOS.

## Use

On npm it is `fleet-node`. It needs Node 24.15 or later, and brings no other package with it.

```bash
npm i -g fleet-node
fleet-node join https://hub.example <token> --host box-a
fleet-node run      # until ctrl-c
fleet-node status   # what it may do, and how its last request went
fleet-node inventory         # what this machine has, since when and where. It asks no hub
fleet-node running           # which agent programs run now, since when and in which folders
fleet-node sessions          # what was read of their sessions, in numbers. Off until you turn it on
fleet-node sessions --told   # just what the hub is told of them, once you turn that on too
fleet-node install           # put it in a place of its own, with a launcher
fleet-node units --systemd   # or --launchd: print a file that keeps it running
```

[docs/node.md](docs/node.md) has the rest: how to keep it running and up to date, what `policy.json` allows, what `local.json` turns on and off, the actions that a person approves, and its files. A change in `local.json` counts from the next start of the node.

## For a hub

`fleet-node/contract` holds what the two say to each other: the types, a check for each message, and the bytes that a passkey signs. It reads no file and asks nobody.

```ts
import { batchChallenge, syncRequestIn } from "fleet-node/contract"

const request = syncRequestIn(JSON.parse(body))
request.fold(
  (why) => console.error(why.message),
  ({ results }) => console.log(results.length),
)
```

- **A node sends two requests,** each a POST with JSON: `v1/join` once, with its token, and then `v1/sync` with the credential that it got, as `Authorization: Bearer <credential>`.
- **Each check gives an `Either`** from [functype](https://github.com/jordanburke/functype). For the types, install `functype` beside this package. To run, it needs nothing.
- **`fleet-node/fixtures`** holds made-up orders, batches and sync messages as plain data. For each batch it has the exact bytes to sign. Test your hub against them.

## License

MIT
