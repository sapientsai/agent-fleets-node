/** The launcher as it is, but for its times, so that a test can see a whole trial. */
import { main } from "../src/launcher"

process.exit(await main({ trialMs: 12_000, againMs: 200, graceMs: 1500 }))
