#!/usr/bin/env node
/**
 * Workspace test runner: runs kagari's `node:test` suite and a single shared
 * Vitest workspace process covering every TypeScript package in
 * `vitest.config.mjs` concurrently.
 *
 * Avoids separate per-package Vitest cold boots while keeping every package's
 * own `vitest.config.ts` and `pnpm --filter <pkg> test` intact.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VITEST_BIN = resolve(ROOT, "packages/agentport/node_modules/.bin/vitest");

function run(label, command, args, cwd = ROOT) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { cwd, stdio: "inherit", env: process.env });
    child.on("exit", (code, signal) => {
      resolvePromise({ label, code: code ?? (signal ? 1 : 0), signal });
    });
    child.on("error", (error) => {
      console.error(`${label}: failed to start (${error.message})`);
      resolvePromise({ label, code: 1, signal: null });
    });
  });
}

if (!existsSync(VITEST_BIN)) {
  console.error(`run-tests: vitest binary missing at ${VITEST_BIN}; run pnpm install first`);
  process.exit(1);
}

const vitestArgs = ["run", "--config", "vitest.config.mjs", ...process.argv.slice(2)];
const [kagari, vitest] = await Promise.all([
  run("dsh-kagari", "pnpm", ["--filter", "dsh-kagari", "test"]),
  run("vitest-workspace", VITEST_BIN, vitestArgs),
]);

if (kagari.code !== 0 || vitest.code !== 0) {
  process.exit(kagari.code || vitest.code);
}
