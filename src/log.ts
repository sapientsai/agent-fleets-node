import { createDirectConsoleLogger } from "functype-log"

/** What the node says of its own work, one string at a time, on stderr. It never holds a token or a credential. */
export const log = createDirectConsoleLogger({ prefix: "fleet-node:", stream: "stderr" })
