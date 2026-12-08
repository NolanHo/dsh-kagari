#!/usr/bin/env node
/**
 * Run the repository gates concurrently.
 *
 * Each gate is an independent read-only script. Running them through one Node
 * process avoids six pnpm startups, and running them together makes the total
 * wall time the slowest gate rather than the sum. Output is collected per gate
 * and printed in a stable order, so a failure report stays readable even when
 * the gates finish out of order.
 *
 * Usage: node tools/check-repo.mjs
 */
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GATES = [
  "check-surface.mjs",
  "check-tool-surface.mjs",
  "check-versions.mjs",
  "check-docs.mjs",
  "check-deps.mjs",
  "check-locale.mjs",
  "check-assembly.mjs",
  "check-hygiene.mjs",
];

function run(gate) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [join(ROOT, "tools", gate)], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) =>
      resolveRun({ gate, code: 1, stdout, stderr: `${error.message}\n` }),
    );
    child.on("close", (code) => resolveRun({ gate, code: code ?? 1, stdout, stderr }));
  });
}

const results = await Promise.all(GATES.map(run));
for (const result of results) {
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
}

const failed = results.filter((result) => result.code !== 0);
if (failed.length > 0) {
  console.error(
    `repo: ${failed.length} of ${GATES.length} gates failed: ${failed.map((result) => result.gate).join(", ")}`,
  );
  process.exit(1);
}
console.log(`repo: ${GATES.length} gates passed`);
