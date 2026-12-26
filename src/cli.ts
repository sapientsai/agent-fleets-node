#!/usr/bin/env node
import { nodeCommand } from "./command"

process.exitCode = await nodeCommand(process.argv.slice(2))
