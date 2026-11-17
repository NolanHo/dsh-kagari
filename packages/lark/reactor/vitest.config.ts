import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.spec.ts"],
    environment: "node",
    // The audit store's busy-timeout case holds the file's write lock in a
    // worker thread while this process's connection waits it out; a fork pool
    // keeps that blocked connection out of the runner's own event loop.
    pool: "forks",
  },
});
