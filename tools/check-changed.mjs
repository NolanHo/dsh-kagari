#!/usr/bin/env node
/**
 * Fast local gate for changed packages (`pnpm check:changed` / `just quick`).
 *
 * Inspects git diff against `origin/main` (plus uncommitted changes), selects
 * only affected workspace packages for test/typecheck, and runs fast repo-wide
 * static checks (`oxlint`, `oxfmt --check`, `check-repo.mjs`). Falls back to
 * the full test suite when root tooling or shared configs change.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { workspaceManifests } from "./workspace-manifests.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const baseRef = process.argv[2] ?? "origin/main";

function gitLines(args) {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function runOrExit(command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit", env: process.env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const changed = new Set([
  ...gitLines(["diff", "--name-only", `${baseRef}...HEAD`]),
  ...gitLines(["diff", "--name-only"]),
  ...gitLines(["diff", "--name-only", "--cached"]),
  ...gitLines(["ls-files", "--others", "--exclude-standard"]),
]);

if (changed.size === 0) {
  console.log("check-changed: working tree matches base; running fast static checks only");
  runOrExit("pnpm", ["lint"]);
  runOrExit("pnpm", ["fmt:check"]);
  runOrExit("node", ["tools/check-repo.mjs"]);
  process.exit(0);
}

const manifests = workspaceManifests(ROOT).map(({ dir, manifest }) => ({
  dir: relative(ROOT, dir),
  name: manifest.name,
  hasBuild: Boolean(manifest.scripts?.build),
  hasTest: Boolean(manifest.scripts?.test),
  hasTypecheck: Boolean(manifest.scripts?.typecheck),
}));

const affected = new Set();
let runAllTests = false;
for (const file of changed) {
  const owner = manifests.find((pkg) => file === pkg.dir || file.startsWith(`${pkg.dir}/`));
  if (owner) {
    affected.add(owner.name);
  } else if (
    file === "package.json" ||
    file === "pnpm-lock.yaml" ||
    file === "vitest.config.mjs" ||
    file.startsWith("tools/")
  ) {
    runAllTests = true;
  }
}

console.log(
  `check-changed: ${changed.size} file(s) changed → ${
    runAllTests ? "full suite" : affected.size > 0 ? [...affected].join(", ") : "docs/meta only"
  }`,
);

runOrExit("pnpm", ["lint"]);
runOrExit("pnpm", ["fmt:check"]);

if (runAllTests) {
  runOrExit("pnpm", ["build"]);
  runOrExit("pnpm", ["test"]);
  runOrExit("pnpm", ["typecheck"]);
} else {
  for (const name of affected) {
    const pkg = manifests.find((item) => item.name === name);
    if (pkg?.hasBuild) runOrExit("pnpm", ["--filter", name, "build"]);
    if (pkg?.hasTest) runOrExit("pnpm", ["--filter", name, "test"]);
    if (pkg?.hasTypecheck) runOrExit("pnpm", ["--filter", name, "typecheck"]);
  }
}

runOrExit("node", ["tools/check-repo.mjs"]);
