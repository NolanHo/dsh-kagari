import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.spec.ts"],
    environment: "node",
    // The recall timeout test holds a request open until its abort fires; a
    // fork pool keeps that socket out of the runner's own event loop.
    pool: "forks",
  },
});
