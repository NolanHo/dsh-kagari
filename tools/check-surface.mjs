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
import { workspaceManifests } from "./workspace-manifests.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT = join(ROOT, "tools", "dsh-surface.json");
const requireFromKagari = createRequire(join(ROOT, "packages", "kagari", "package.json"));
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
  for (const { dir, manifest } of workspaceManifests(ROOT))
    out.set(manifest.name, { dir, manifest });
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
const INJECT_OBJ = /\bexport\s+const\s+inject\s*=\s*\{([\s\S]*?)\}\s*(?:as\s+const)?\s*;/g;
const CTX_GET = /\b(?:ctx|scope|scoped|root)\.get\(\s*["']([a-zA-Z][a-zA-Z0-9_]*)["']\s*\)/g;
const SUBPATH_IMPORT = /(?:\bfrom\s*|\bimport\(\s*)["'](@deepseek-ai\/[^/"']+\/[^"']+)["']/g;
const STRING = /["']([^"']+)["']/g;
const EVENT = /\bctx\.(?:on|waterfall)\(\s*["']([^"']+)["']/g;
const DATA_ATTR = /\bdata-[a-z][a-z0-9-]*/g;

/** Row IDs belonging to local/community plugins or example-defined rows rather than upstream DSH YAML IDs. */
const NON_HOST_ROW_IDS = new Set([
  "bash-local",
  "better-sidebar",
  "kagari-bash",
  "kagari-constitution",
  "mnemon-bundle",
]);
/** Services provided by this repo or community plugins rather than upstream DSH core. */
const NON_HOST_SERVICES = new Set([
  "betterPtc",
  "hub",
  "kagariAdmission",
  "kagariObservationPack",
  "kagariToolGate",
  "mnemonMemory",
  "shelloutHosts",
]);
/** Client `data-*` attributes owned by this repo or community plugins (not upstream DSH DOM). */
const NON_HOST_DATA_ATTRS = new Set(["data-dsh-chrome-tidy", "data-goal-bar", "data-plugin-css"]);
const NON_HOST_DATA_PREFIXES = [
  "data-kagari-",
  "data-dsh-kagari-",
  "data-dsh-tidy-",
  "data-recall-",
  "data-snooze-",
  "data-hub-",
];

/** Strip single-line and block comments so comment prose does not pollute extraction. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function isHostDataAttr(attr) {
  if (NON_HOST_DATA_ATTRS.has(attr)) return false;
  return !NON_HOST_DATA_PREFIXES.some((prefix) => attr.startsWith(prefix));
}

function collectSourceSurface(file, surface) {
  const text = stripComments(readFileSync(file, "utf8"));
  for (const match of text.matchAll(INJECT)) {
    const body = match[1] ?? match[2] ?? "";
    for (const value of body.matchAll(STRING)) surface.services.add(value[1]);
  }
  for (const match of text.matchAll(INJECT_OBJ)) {
    const body = match[1] ?? "";
    for (const keyMatch of body.matchAll(
      /^\s*(?:["']([^"']+)["']|([A-Za-z_$][A-Za-z0-9_$]*))\s*:/gm,
    )) {
      const key = keyMatch[1] ?? keyMatch[2];
      if (key !== undefined && key !== "required" && key !== "optional") {
        surface.services.add(key);
      }
    }
  }
  for (const match of text.matchAll(CTX_GET)) surface.services.add(match[1]);
  for (const match of text.matchAll(EVENT)) surface.events.add(match[1]);
  for (const match of text.matchAll(SUBPATH_IMPORT)) surface.subpathImports.add(match[1]);
  if (/(?:^|\/)src\/client\//.test(file.replaceAll("\\", "/"))) {
    for (const literal of text.matchAll(/["'`]([^"'`]*data-[a-z][a-z0-9-]*[^"'`]*)["'`]/g)) {
      for (const attrMatch of literal[1].matchAll(DATA_ATTR)) {
        if (isHostDataAttr(attrMatch[0])) surface.domSelectors.add(attrMatch[0]);
      }
    }
  }
}

/** Derive the current surface from manifests, YAML rows, and sources. */
function derive() {
  const packages = workspacePackages();
  const surface = {
    hostPackages: new Set(),
    subpathImports: new Set(),
    rowNames: new Set(),
    rowIds: new Set(),
    services: new Set(),
    events: new Set(),
    domSelectors: new Set(),
  };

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
    if (
      path.includes(`${join("src", "__tests__")}`) ||
      path.includes(`${join("src", "tests")}`) ||
      path.includes(`${join("src", "test")}`)
    ) {
      return false;
    }
    if (path.includes(`${join("tests", "")}`) || /(?:^|\/)test\//.test(path)) return false;
    return true;
  });
  for (const file of sourceFiles) collectSourceSurface(file, surface);

  // Preserve support for any preset-local sources if present.
  for (const file of walk(join(ROOT, "packages", "kagari", "presets"), (path) =>
    SOURCE_EXTENSIONS.has(path.slice(path.lastIndexOf("."))),
  )) {
    collectSourceSurface(file, surface);
  }

  const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    hostPackages: [...surface.hostPackages].sort(compareStrings),
    subpathImports: [...surface.subpathImports].sort(compareStrings),
    rowNames: [...surface.rowNames].sort(compareStrings),
    rowIds: [...surface.rowIds].sort(compareStrings),
    services: [...surface.services].sort(compareStrings),
    events: [...surface.events].sort(compareStrings),
    domSelectors: [...surface.domSelectors].sort(compareStrings),
  };
}

/** Compare derived fields with the snapshot; report added and removed entries. */
function compare(expected, actual) {
  const problems = [];
  for (const key of Object.keys(actual)) {
    const left = new Set(expected[key] ?? []);
    const right = new Set(actual[key]);
    for (const value of right) if (!left.has(value)) problems.push(`${key}: added ${value}`);
    for (const value of left) if (!right.has(value)) problems.push(`${key}: removed ${value}`);
  }
  return problems;
}

/** Map `@deepseek-ai/*` package names to `{ dir, manifest }`, or null when absent. */
function harnessPackageMap(harness) {
  const map = new Map();
  for (const rootDir of [join(harness, "packages"), join(harness, "vendor")]) {
    if (!existsSync(rootDir)) continue;
    for (const file of walk(rootDir, (path) => path.endsWith("package.json"))) {
      try {
        const manifest = readJson(file);
        if (typeof manifest.name === "string")
          map.set(manifest.name, { dir: dirname(file), manifest });
      } catch {
        // A malformed fixture manifest is not part of the published surface.
      }
    }
  }
  return map.size === 0 ? null : map;
}

/** Check whether a `@deepseek-ai/<pkg>/<subpath>` resolves via `exports` or on-disk file. */
function harnessHasSubpath(pkgInfo, subpath) {
  const rel = `./${subpath}`;
  const exp = pkgInfo.manifest.exports;
  if (exp !== undefined && exp !== null && typeof exp === "object") {
    if (Object.hasOwn(exp, rel)) return true;
    for (const key of Object.keys(exp)) {
      if (!key.includes("*")) continue;
      const [prefix, suffix] = key.split("*");
      if (rel.startsWith(prefix) && rel.endsWith(suffix)) return true;
    }
  }
  return existsSync(join(pkgInfo.dir, subpath));
}

/** Collect all YAML row IDs declared in harness packages. */
function harnessYamlRowIds(harness) {
  const ids = new Set();
  const walkNode = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) walkNode(item);
      return;
    }
    if (node === null || typeof node !== "object") return;
    if (typeof node.id === "string") ids.add(node.id);
    for (const value of Object.values(node)) walkNode(value);
  };
  for (const file of walk(join(harness, "packages"), (path) => {
    if (!YAML_EXTENSIONS.has(path.slice(path.lastIndexOf(".")))) return false;
    return !path.includes(`${join("tests", "")}`) && !path.includes(`${join("__tests__", "")}`);
  })) {
    try {
      walkNode(parseYaml(file));
    } catch {
      // Ignore non-Cordis YAML fixtures.
    }
  }
  return ids;
}

/** Index quoted strings, identifiers, and `data-*` attributes across harness sources. */
function harnessSourceIndex(harness) {
  const quoted = new Set();
  const identifiers = new Set();
  const dataAttrs = new Set();
  const vendorQuoted = new Set();

  const scanFile = (file, targetQuoted, collectDetails) => {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(STRING)) targetQuoted.add(match[1]);
    if (collectDetails) {
      for (const match of text.matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]*\b/g)) identifiers.add(match[0]);
      for (const match of text.matchAll(DATA_ATTR)) dataAttrs.add(match[0]);
    }
  };

  for (const file of walk(join(harness, "packages"), (path) => {
    if (!SOURCE_EXTENSIONS.has(path.slice(path.lastIndexOf(".")))) return false;
    if (path.endsWith(".d.ts")) return false;
    return !path.includes(`${join("tests", "")}`) && !path.includes(`${join("__tests__", "")}`);
  })) {
    scanFile(file, quoted, true);
  }
  if (existsSync(join(harness, "vendor"))) {
    for (const file of walk(join(harness, "vendor"), (path) => {
      if (!SOURCE_EXTENSIONS.has(path.slice(path.lastIndexOf(".")))) return false;
      return !path.includes(`${join("tests", "")}`) && !path.includes(`${join("__tests__", "")}`);
    })) {
      scanFile(file, vendorQuoted, false);
    }
  }
  return { quoted, identifiers, dataAttrs, vendorQuoted };
}

function checkHarness(snapshot) {
  const harness = process.env.DEEPSEEK_HARNESS_DIR ?? resolve(ROOT, "..", "deepseek-harness");
  if (!existsSync(join(harness, "packages"))) {
    console.log(`surface: skipped harness check (no checkout at ${harness})`);
    return [];
  }
  const problems = [];
  const packages = harnessPackageMap(harness);
  if (packages === null) {
    console.log(`surface: skipped harness check (no package manifests under ${harness})`);
    return problems;
  }
  for (const name of snapshot.hostPackages) {
    if (!name.startsWith("@deepseek-ai/dsh-")) continue;
    if (!packages.has(basePackage(name)))
      problems.push(`host package missing from harness: ${name}`);
  }
  for (const name of snapshot.rowNames) {
    if (!packages.has(basePackage(name)))
      problems.push(`row package missing from harness: ${name}`);
  }
  for (const spec of snapshot.subpathImports ?? []) {
    const pkgName = basePackage(spec);
    if (!pkgName.startsWith("@deepseek-ai/dsh-")) continue;
    const pkgInfo = packages.get(pkgName);
    const subpath = spec.slice(pkgName.length + 1);
    if (pkgInfo === undefined) {
      problems.push(`subpath import package missing from harness: ${spec}`);
    } else if (!harnessHasSubpath(pkgInfo, subpath)) {
      problems.push(`subpath import target missing from harness: ${spec}`);
    }
  }
  const yamlRowIds = harnessYamlRowIds(harness);
  for (const rowId of snapshot.rowIds ?? []) {
    if (NON_HOST_ROW_IDS.has(rowId)) continue;
    if (!yamlRowIds.has(rowId)) problems.push(`host rowId missing from harness YAML: ${rowId}`);
  }
  const index = harnessSourceIndex(harness);
  for (const service of snapshot.services ?? []) {
    if (NON_HOST_SERVICES.has(service)) continue;
    if (!index.quoted.has(service) && !index.identifiers.has(service)) {
      problems.push(`service missing from harness: ${service}`);
    }
  }
  for (const event of snapshot.events) {
    if (!index.quoted.has(event)) problems.push(`event missing from harness: ${event}`);
  }
  for (const attr of snapshot.domSelectors ?? []) {
    if (!index.dataAttrs.has(attr)) problems.push(`DOM selector missing from harness: ${attr}`);
  }
  const couplings = snapshot.privateCouplings ?? {};
  for (const sym of couplings.symbols ?? []) {
    if (!index.quoted.has(sym) && !index.vendorQuoted.has(sym)) {
      problems.push(`private symbol missing from harness: ${sym}`);
    }
  }
  for (const member of couplings.runtimeMembers ?? []) {
    if (!index.identifiers.has(member)) {
      problems.push(`private runtime member missing from harness: ${member}`);
    }
  }
  for (const eventType of couplings.sessionEventTypes ?? []) {
    if (!index.quoted.has(eventType)) {
      problems.push(`session event type missing from harness: ${eventType}`);
    }
  }
  console.log(
    `surface: verified ${packages.size} harness packages, ${yamlRowIds.size} YAML rowIds, ` +
      `${index.quoted.size} quoted names, and ${index.dataAttrs.size} DOM attributes`,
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
    ...(snapshot.exceptions !== undefined ? { exceptions: snapshot.exceptions } : {}),
    ...current,
    ...(snapshot.privateCouplings !== undefined
      ? { privateCouplings: snapshot.privateCouplings }
      : {}),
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
  `surface: ${current.hostPackages.length} host packages, ${current.subpathImports.length} subpaths, ` +
    `${current.rowNames.length} row names, ${current.rowIds.length} rowIds, ` +
    `${current.services.length} services, ${current.events.length} events, ` +
    `${current.domSelectors.length} DOM selectors`,
);
