#!/usr/bin/env node
/**
 * Runtime import gate.
 *
 * `pnpm peers check` only validates declared peers. This gate scans the source
 * that actually ships and fails when a bare import is not declared by the
 * package that owns the file — the failure mode where a linked checkout works
 * locally through hoisting and the profile fails after installation.
 *
 * Generated `lib/`, tests, and build configs are out of scope: they are not the
 * runtime source a profile loads.
 *
 * Usage: node tools/check-deps.mjs
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([
  "node_modules",
  "lib",
  "dist",
  ".worktrees",
  "vendor",
  "target",
  ".git",
]);
const SOURCE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx"]);
const BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

/** Walk a source root, skipping tests, build output, and vendored trees. */
function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name === "__tests__" || entry.name === "tests" || entry.name === "testing")
        continue;
      walk(join(dir, entry.name), out);
      continue;
    }
    const name = entry.name;
    if (name.endsWith(".d.ts")) continue;
    if (name.endsWith(".config.ts") || name.endsWith(".config.mjs")) continue;
    if (name.endsWith(".test.ts") || name.endsWith(".spec.ts") || name.endsWith(".test.mjs"))
      continue;
    if (SOURCE_EXTENSIONS.has(name.slice(name.lastIndexOf(".")))) out.push(join(dir, name));
  }
  return out;
}

function manifests() {
  const out = [];
  for (const family of readdirSync(join(ROOT, "packages"), { withFileTypes: true })) {
    if (!family.isDirectory()) continue;
    for (const name of readdirSync(join(ROOT, "packages", family.name), { withFileTypes: true })) {
      if (!name.isDirectory()) continue;
      const file = join(ROOT, "packages", family.name, name.name, "package.json");
      if (existsSync(file))
        out.push({ dir: dirname(file), manifest: JSON.parse(readFileSync(file, "utf8")) });
    }
  }
  return out;
}

/** `@scope/pkg/subpath` -> `@scope/pkg`; `pkg/subpath` -> `pkg`. */
function baseSpecifier(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.slice(0, 2).join("/");
  }
  return specifier.split("/")[0];
}

function importsOf(text) {
  const found = [];
  const patterns = [
    /^\s*(?:import|export)\b[^;\n]*?\bfrom\s+["']([^"']+)["']/gm,
    /^\s*import\s+["']([^"']+)["']/gm,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) found.push(match[1]);
  }
  return found;
}

const workspaceNames = new Set(manifests().map(({ manifest }) => manifest.name));
const problems = [];

for (const { dir, manifest } of manifests()) {
  const declared = new Set();
  for (const section of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const name of Object.keys(manifest[section] ?? {})) declared.add(name);
  }
  for (const name of workspaceNames) declared.add(name);

  const roots = [join(dir, "src")];
  if (existsSync(join(dir, "presets"))) roots.push(join(dir, "presets"));
  if (existsSync(join(dir, "client.js"))) roots.push(join(dir, "client.js"));

  for (const root of roots) {
    const files = root.endsWith("client.js") ? [root] : walk(root);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const specifier of importsOf(text)) {
        if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#"))
          continue;
        if (specifier.startsWith("node:") || BUILTINS.has(specifier)) continue;
        if (specifier.startsWith("data:") || specifier.startsWith("http")) continue;
        const base = baseSpecifier(specifier);
        if (declared.has(base)) continue;
        problems.push(`${relative(ROOT, file)}: ${specifier} is not declared by ${manifest.name}`);
      }
    }
  }
}

if (problems.length > 0) {
  console.error("deps: undeclared runtime imports:");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log("deps: every runtime import is declared");
