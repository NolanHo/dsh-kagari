#!/usr/bin/env node
/**
 * Host-surface inventory gate.
 *
 * The repository composes host rows, listens to host events, and mounts host
 * services from a pre-stable DSH release. This tool derives every such
 * dependency from the workspace and compares it with the committed snapshot in
 * `tools/dsh-surface.json`. A change in the snapshot is a deliberate edit: it
 * is the review point for "this package now depends on another host surface".
 *
 * When a sibling harness checkout is available (`DEEPSEEK_HARNESS_DIR`, or
 * `../deepseek-harness`), the tool also verifies that every recorded package
 * and event still exists there. CI skips that half when the checkout is absent;
 * the snapshot comparison always runs.
 *
 * Usage:
 *   node tools/check-surface.mjs            # compare and verify
 *   node tools/check-surface.mjs --update   # rewrite the derived fields
 */
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT = join(ROOT, "tools", "dsh-surface.json");
const requireFromKagari = createRequire(
  join(ROOT, "packages", "bundles", "kagari", "package.json"),
);
const YAML = requireFromKagari("yaml");

const SKIP_DIRS = new Set([
  "node_modules",
  "lib",
  "dist",
  ".worktrees",
  "vendor",
  "target",
  ".git",
]);
const HOST_PREFIX = "@deepseek-ai/";
const SOURCE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx"]);
const YAML_EXTENSIONS = new Set([".yml", ".yaml"]);

const update = process.argv.includes("--update");

/** Walk a directory, skipping generated and vendored trees. */
function walk(dir, filter, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), filter, out);
      continue;
    }
    const path = join(dir, entry.name);
    if (filter(path)) out.push(path);
  }
  return out;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Every workspace package manifest, keyed by package name. */
function workspacePackages() {
  const out = new Map();
  for (const family of readdirSync(join(ROOT, "packages"), { withFileTypes: true })) {
    if (!family.isDirectory()) continue;
    for (const name of readdirSync(join(ROOT, "packages", family.name), { withFileTypes: true })) {
      if (!name.isDirectory()) continue;
      const manifest = join(ROOT, "packages", family.name, name.name, "package.json");
      if (!existsSync(manifest)) continue;
      const parsed = readJson(manifest);
      out.set(parsed.name, { dir: dirname(manifest), manifest: parsed });
    }
  }
  return out;
}

function dependencyNames(manifest) {
  const names = new Set();
  for (const section of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const name of Object.keys(manifest[section] ?? {})) names.add(name);
  }
  return names;
}

/** `@scope/pkg/subpath` -> `@scope/pkg`. */
function basePackage(name) {
  const parts = name.split("/");
  return parts.length > 1 && name.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

const jsTag = {
  tag: "tag:yaml.org,2002:js",
  resolve: (value) => ({ js: value }),
};

function parseYaml(file) {
  return YAML.parse(readFileSync(file, "utf8"), { customTags: [jsTag] });
}

function collectYamlSurface(node, surface) {
  if (Array.isArray(node)) {
    for (const item of node) collectYamlSurface(item, surface);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const name = typeof node.name === "string" ? node.name : undefined;
  if (name !== undefined && name.startsWith(HOST_PREFIX)) surface.rowNames.add(name);
  if (
    typeof node.id === "string" &&
    (node.disabled === true ||
      node.disabled?.js !== undefined ||
      (name?.startsWith(HOST_PREFIX) ?? false))
  ) {
    surface.rowIds.add(node.id);
  }
  for (const value of Object.values(node)) collectYamlSurface(value, surface);
}

const INJECT = /\b(?:inject|ctx\.inject)\s*=\s*\[([^\]]*)\]|\bctx\.inject\(\s*\[([^\]]*)\]/g;
const STRING = /["']([^"']+)["']/g;
const EVENT = /\bctx\.(?:on|waterfall)\(\s*["']([^"']+)["']/g;
const CLIENT_LOAD = /__ModuleLoader__\.load/g;

function collectSourceSurface(file, surface, clientEntries) {
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(INJECT)) {
    const body = match[1] ?? match[2] ?? "";
    for (const value of body.matchAll(STRING)) surface.services.add(value[1]);
  }
  for (const match of text.matchAll(EVENT)) surface.events.add(match[1]);
  const loads = [...text.matchAll(CLIENT_LOAD)].length;
  const rel = relative(ROOT, file);
  const isClientEntry = rel.endsWith("client.js") || rel.includes("/src/client/");
  if (loads > 0 && isClientEntry && !rel.endsWith(".config.ts")) {
    clientEntries.set(rel, loads);
  }
}

/** Derive the current surface from manifests, YAML rows, and sources. */
function derive() {
  const packages = workspacePackages();
  const surface = {
    hostPackages: new Set(),
    rowNames: new Set(),
    rowIds: new Set(),
    services: new Set(),
    events: new Set(),
  };
  const clientEntries = new Map();

  for (const { manifest } of packages.values()) {
    for (const name of dependencyNames(manifest)) {
      if (name.startsWith(HOST_PREFIX)) surface.hostPackages.add(basePackage(name));
    }
  }

  for (const file of walk(join(ROOT, "packages"), (path) => {
    if (!YAML_EXTENSIONS.has(path.slice(path.lastIndexOf(".")))) return false;
    return path.endsWith("cordis.patch.yml") || /\/presets\/[^/]+\//.test(path);
  })) {
    try {
      collectYamlSurface(parseYaml(file), surface);
    } catch (error) {
      throw new Error(`cannot parse ${relative(ROOT, file)}: ${error.message}`);
    }
  }

  const sourceFiles = walk(join(ROOT, "packages"), (path) => {
    if (!SOURCE_EXTENSIONS.has(path.slice(path.lastIndexOf(".")))) return false;
    if (path.endsWith(".d.ts")) return false;
    if (path.includes(`${join("src", "__tests__")}`) || path.includes(`${join("src", "tests")}`))
      return false;
    if (path.includes(`${join("tests", "")}`)) return false;
    return true;
  });
  for (const file of sourceFiles) collectSourceSurface(file, surface, clientEntries);

  // The kagari preset keeps its plugins outside `src/`; scan them too.
  for (const file of walk(join(ROOT, "packages", "bundles", "kagari", "presets"), (path) =>
    SOURCE_EXTENSIONS.has(path.slice(path.lastIndexOf("."))),
  )) {
    collectSourceSurface(file, surface, clientEntries);
  }
  const kagariClient = join(ROOT, "packages", "bundles", "kagari", "client.js");
  if (existsSync(kagariClient)) collectSourceSurface(kagariClient, surface, clientEntries);

  return {
    hostPackages: [...surface.hostPackages].sort(),
    rowNames: [...surface.rowNames].sort(),
    rowIds: [...surface.rowIds].sort(),
    services: [...surface.services].sort(),
    events: [...surface.events].sort(),
    clientEntries: Object.fromEntries([...clientEntries].sort(([a], [b]) => a.localeCompare(b))),
  };
}

/** Compare derived fields with the snapshot; report added and removed entries. */
function compare(expected, actual) {
  const problems = [];
  for (const key of Object.keys(actual)) {
    if (key === "clientEntries") {
      const left = expected.clientEntries ?? {};
      const right = actual.clientEntries;
      for (const file of Object.keys(right)) {
        if (left[file] === undefined) problems.push(`${key}: added ${file} (${right[file]})`);
        else if (left[file] !== right[file]) {
          problems.push(`${key}: ${file} changed ${left[file]} -> ${right[file]}`);
        }
      }
      for (const file of Object.keys(left)) {
        if (right[file] === undefined) problems.push(`${key}: removed ${file}`);
      }
      continue;
    }
    const left = new Set(expected[key] ?? []);
    const right = new Set(actual[key]);
    for (const value of right) if (!left.has(value)) problems.push(`${key}: added ${value}`);
    for (const value of left) if (!right.has(value)) problems.push(`${key}: removed ${value}`);
  }
  return problems;
}

/** Harness package names, or null when no sibling checkout is available. */
function harnessPackages(harness) {
  const names = new Set();
  for (const file of walk(join(harness, "packages"), (path) => path.endsWith("package.json"))) {
    try {
      names.add(readJson(file).name);
    } catch {
      // A malformed fixture manifest is not part of the published surface.
    }
  }
  return names.size === 0 ? null : names;
}

/** Quoted event names present anywhere in the harness source. */
function harnessEvents(harness) {
  const names = new Set();
  for (const file of walk(join(harness, "packages"), (path) => {
    if (!SOURCE_EXTENSIONS.has(path.slice(path.lastIndexOf(".")))) return false;
    if (path.endsWith(".d.ts")) return false;
    return !path.includes(`${join("tests", "")}`) && !path.includes(`${join("__tests__", "")}`);
  })) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(STRING)) names.add(match[1]);
  }
  return names;
}

function checkHarness(snapshot) {
  const harness = process.env.DEEPSEEK_HARNESS_DIR ?? resolve(ROOT, "..", "deepseek-harness");
  if (!existsSync(join(harness, "packages"))) {
    console.log(`surface: skipped harness check (no checkout at ${harness})`);
    return [];
  }
  const problems = [];
  const packages = harnessPackages(harness);
  if (packages === null) {
    console.log(`surface: skipped harness check (no package manifests under ${harness})`);
    return problems;
  }
  for (const name of snapshot.hostPackages) {
    // Cordis, schemastery, and their plugins are vendored or npm packages, not
    // harness workspace packages; only `@deepseek-ai/dsh-*` lives there.
    if (!name.startsWith("@deepseek-ai/dsh-")) continue;
    if (!packages.has(basePackage(name)))
      problems.push(`host package missing from harness: ${name}`);
  }
  for (const name of snapshot.rowNames) {
    if (!packages.has(basePackage(name)))
      problems.push(`row package missing from harness: ${name}`);
  }
  const events = harnessEvents(harness);
  for (const event of snapshot.events) {
    if (!events.has(event)) problems.push(`event missing from harness: ${event}`);
  }
  console.log(
    `surface: verified ${packages.size} harness packages and ${events.size} quoted names`,
  );
  return problems;
}

const current = derive();
let snapshot = existsSync(SNAPSHOT)
  ? readJson(SNAPSHOT)
  : { tested: "0.2.2-rc.2", range: ">=0.2.2-rc.2 <0.2.3" };

if (update) {
  const next = {
    tested: snapshot.tested,
    range: snapshot.range,
    ...current,
  };
  writeFileSync(SNAPSHOT, `${JSON.stringify(next, null, 2)}\n`);
  snapshot = next;
  console.log(`surface: wrote ${relative(ROOT, SNAPSHOT)}`);
}

const problems = compare(snapshot, current);
const harnessProblems = checkHarness({ ...snapshot, ...current });

if (problems.length > 0) {
  console.error("surface: snapshot is stale; review and rerun with --update:");
  for (const problem of problems) console.error(`  ${problem}`);
}
if (harnessProblems.length > 0) {
  console.error("surface: harness no longer provides the recorded surface:");
  for (const problem of harnessProblems) console.error(`  ${problem}`);
}
if (problems.length > 0 || harnessProblems.length > 0) process.exit(1);
console.log(
  `surface: ${current.hostPackages.length} host packages, ${current.rowNames.length} row names, ` +
    `${current.services.length} services, ${current.events.length} events, ` +
    `${Object.keys(current.clientEntries).length} client entries`,
);
