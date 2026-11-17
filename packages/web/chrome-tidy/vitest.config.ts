import { defineConfig } from "vitest/config";

// The plugin touches no platform module and ships no CSS-module pipeline:
// every spec runs in the node environment and opts into jsdom per file.
export default defineConfig({
  test: {
    include: ["tests/**/*.spec.{ts,tsx}"],
    environment: "node",
  },
});
