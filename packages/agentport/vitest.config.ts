import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Codex lifecycle tests launch real child processes; workspace test runs
    // execute packages in parallel, so allow process startup on a loaded host.
    testTimeout: 30_000,
  },
});
