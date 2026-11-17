import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const protocolSource = fileURLToPath(new URL("../protocol/src/index.ts", import.meta.url));
const runnerCoreSource = fileURLToPath(new URL("../runner/src/core/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "dsh-shellout-protocol": protocolSource,
      "dsh-shellout-runner/core": runnerCoreSource,
    },
  },
  test: { testTimeout: 20_000, hookTimeout: 20_000 },
});
