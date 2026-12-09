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
const IS_WIN = process.platform === "win32";
const PNPM_BIN = IS_WIN ? "pnpm.cmd" : "pnpm";
const VITEST_NAME = IS_WIN ? "vitest.cmd" : "vitest";
const VITEST_CANDIDATES = [
  resolve(ROOT, "node_modules/.bin", VITEST_NAME),
  resolve(ROOT, "packages/agentport/node_modules/.bin", VITEST_NAME),
];
const VITEST_BIN = VITEST_CANDIDATES.find((candidate) => existsSync(candidate));

function run(label, command, args, cwd = ROOT) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit",
      env: process.env,
      shell: IS_WIN,
    });
    child.on("exit", (code, signal) => {
      resolvePromise({ label, code: code ?? (signal ? 1 : 0), signal });
    });
    child.on("error", (error) => {
      console.error(`${label}: failed to start (${error.message})`);
      resolvePromise({ label, code: 1, signal: null });
    });
  });
}

const vitestArgs = ["run", "--config", "vitest.config.mjs", ...process.argv.slice(2)];
const vitestCmd = VITEST_BIN ?? PNPM_BIN;
const vitestCmdArgs =
  VITEST_BIN !== undefined
    ? vitestArgs
    : ["--filter", "dsh-agentport", "exec", "vitest", ...vitestArgs];
const [kagari, vitest] = await Promise.all([
  run("dsh-kagari", PNPM_BIN, ["--filter", "dsh-kagari", "test"]),
  run("vitest-workspace", vitestCmd, vitestCmdArgs),
]);

if (kagari.code !== 0 || vitest.code !== 0) {
  process.exit(kagari.code || vitest.code);
}
