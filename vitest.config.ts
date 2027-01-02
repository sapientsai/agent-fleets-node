import { defineConfig, mergeConfig } from "vitest/config"
import baseConfig from "ts-builds/vitest"

export default mergeConfig(
  baseConfig,
  // The same everywhere. Many tests wait for the disk, and a busy machine can take seconds for that.
  defineConfig({ test: { include: ["test/**/*.spec.ts"], testTimeout: 60_000 } }),
)
