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

const manifests = workspaceManifests(ROOT).map(({ dir, manifest }) => {
  const deps = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ]);
  const allDeps = new Set([...deps, ...Object.keys(manifest.devDependencies ?? {})]);
  return {
    dir: relative(ROOT, dir),
    name: manifest.name,
    deps,
    allDeps,
    hasBuild: Boolean(manifest.scripts?.build),
    hasTest: Boolean(manifest.scripts?.test),
    hasTypecheck: Boolean(manifest.scripts?.typecheck),
  };
});
const manifestsByName = new Map(manifests.map((pkg) => [pkg.name, pkg]));

function topoSort(names) {
  const remaining = new Set(names);
  const visited = new Set();
  const visiting = new Set();
  const ordered = [];
  function visit(name) {
    if (visited.has(name) || !remaining.has(name) || visiting.has(name)) return;
    visiting.add(name);
    const pkg = manifestsByName.get(name);
    for (const dep of [...(pkg?.allDeps ?? [])].sort()) {
      if (remaining.has(dep)) visit(dep);
    }
    visiting.delete(name);
    visited.add(name);
    ordered.push(name);
  }
  for (const name of [...remaining].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) visit(name);
  return ordered;
}

// Build reverse workspace dependency graph so modifying a shared package (e.g.
// dsh-shellout-protocol) also tests every downstream workspace consumer.
const reverseDeps = new Map(manifests.map((pkg) => [pkg.name, new Set()]));
for (const pkg of manifests) {
  for (const dep of pkg.deps) {
    if (reverseDeps.has(dep)) reverseDeps.get(dep).add(pkg.name);
  }
}

const affected = new Set();
let runAllTests = false;
let runRustTests = false;
for (const file of changed) {
  if (file.startsWith("packages/shellout/runner-rs/")) {
    runRustTests = true;
    affected.add("dsh-shellout");
    continue;
  }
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

// Expand affected set transitively across reverse workspace dependents.
if (!runAllTests && affected.size > 0) {
  const queue = [...affected];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const dependent of reverseDeps.get(cur) ?? []) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        queue.push(dependent);
      }
    }
  }
}

const orderedAffected = topoSort(affected);

console.log(
  `check-changed: ${changed.size} file(s) changed → ${
    runAllTests
      ? "full suite"
      : orderedAffected.length > 0
        ? orderedAffected.join(", ")
        : "docs/meta only"
  }${runRustTests ? " + rust" : ""}`,
);

runOrExit("pnpm", ["lint"]);
runOrExit("pnpm", ["fmt:check"]);

if (runRustTests) {
  runOrExit("cargo", [
    "test",
    "--manifest-path",
    "packages/shellout/runner-rs/Cargo.toml",
    "--",
    "--test-threads=1",
  ]);
  runOrExit("cargo", [
    "build",
    "--bins",
    "--manifest-path",
    "packages/shellout/runner-rs/Cargo.toml",
  ]);
}

if (runAllTests) {
  runOrExit("pnpm", ["build"]);
  runOrExit("pnpm", ["test"]);
  runOrExit("pnpm", ["typecheck"]);
} else {
  for (const name of orderedAffected) {
    const pkg = manifestsByName.get(name);
    if (pkg?.hasBuild) runOrExit("pnpm", ["--filter", name, "build"]);
    if (pkg?.hasTest) runOrExit("pnpm", ["--filter", name, "test"]);
    if (pkg?.hasTypecheck) runOrExit("pnpm", ["--filter", name, "typecheck"]);
  }
}

runOrExit("node", ["tools/check-repo.mjs"]);
