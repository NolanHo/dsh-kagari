#!/usr/bin/env node
/**
 * Assembly gate.
 *
 * A bundle patch is a public contract: a row id that changes or disappears
 * changes which implementation the profile mounts. This tool parses every
 * `cordis.patch.yml` and preset composition, then checks the mechanical
 * invariants: unique row ids, resolvable local plugin names, host row names
 * that the surface inventory knows, and the full expected composition of the
 * kagari bundle. Generated output and the runtime profile are out of scope.
 *
 * `tools/assembly-expect.json` records the complete kagari composition. Adding
 * or removing a row there is a reviewable change; a silent reorder is not.
 *
 * Usage: node tools/check-assembly.mjs
 */
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { workspaceManifests } from "./workspace-manifests.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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
const jsTag = { tag: "tag:yaml.org,2002:js", resolve: (value) => ({ js: value }) };

const surface = JSON.parse(readFileSync(join(ROOT, "tools", "dsh-surface.json"), "utf8"));
const expected = JSON.parse(readFileSync(join(ROOT, "tools", "assembly-expect.json"), "utf8"));
const knownHost = new Set([...surface.hostPackages, ...surface.rowNames]);
const workspaceNames = new Set();
const clientPackages = [];

function walk(dir, filter, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), filter, out);
      continue;
    }
    if (filter(join(dir, entry.name))) out.push(join(dir, entry.name));
  }
  return out;
}

function manifests() {
  for (const { file, manifest } of workspaceManifests(ROOT)) {
    workspaceNames.add(manifest.name);
    if (manifest.dsh?.client !== undefined) clientPackages.push({ dir: dirname(file), manifest });
  }
}
manifests();

function parse(file) {
  return YAML.parse(readFileSync(file, "utf8"), { customTags: [jsTag] });
}

function packageRoot(file) {
  let dir = dirname(file);
  while (dir !== ROOT) {
    if (existsSync(join(dir, "package.json"))) return dir;
    dir = dirname(dir);
  }
  return ROOT;
}

function packageDependencies(root) {
  const file = join(root, "package.json");
  if (!existsSync(file)) return new Set();
  const manifest = JSON.parse(readFileSync(file, "utf8"));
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

const problems = [];

function unique(values, label) {
  const seen = new Set();
  for (const value of values) {
    if (seen.has(value)) problems.push(`${label}: duplicate row id ${value}`);
    seen.add(value);
  }
}

/** A local plugin name must name a file (or a compiled TS source under `src/`). */
function checkLocalName(root, name, label) {
  if (!name.startsWith(".")) return;
  const base = resolve(root, name);
  if (existsSync(base)) return;
  if (existsSync(`${base}.js`) || existsSync(`${base}.ts`) || existsSync(`${base}.tsx`)) return;
  if (name.startsWith("./plugins/")) {
    const pkgSrc = resolve(packageRoot(root), "src", name.replace(/\.js$/, ".ts"));
    if (existsSync(pkgSrc)) return;
  }
  problems.push(`${label}: local plugin name does not resolve: ${name}`);
}

function checkRowName(baseDir, name, label, dependencies) {
  if (name.startsWith(".")) {
    checkLocalName(baseDir, name, label);
    return;
  }
  const packageName = name.startsWith("@")
    ? name.split("/").slice(0, 2).join("/")
    : name.split("/")[0];
  if (workspaceNames.has(packageName)) return;
  if (dependencies.has(packageName)) return;
  if (knownHost.has(packageName)) return;
  problems.push(
    `${label}: row name is neither a workspace package, a declared dependency, nor a recorded host package: ${name}`,
  );
}

function isGroupRow(row) {
  return row?.group === true || row?.name === "cordis:group";
}

function packageNameOf(specifier) {
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
}

function nestedGroupDependencies(ownerRoot, groupRow, parentDeps) {
  if (
    typeof groupRow?.name !== "string" ||
    groupRow.name.startsWith("cordis:") ||
    groupRow.name.startsWith(".")
  ) {
    return parentDeps;
  }
  const pkgName = packageNameOf(groupRow.name);
  try {
    const req = createRequire(join(ownerRoot, "package.json"));
    const manifestPath = req.resolve(`${pkgName}/package.json`);
    const extra = packageDependencies(dirname(manifestPath));
    return new Set([...parentDeps, ...extra]);
  } catch {
    return parentDeps;
  }
}

function walkGroupRows(rows, ownerRoot, dependencies, visit) {
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    visit(row, dependencies);
    if (isGroupRow(row) && Array.isArray(row.config)) {
      const childDeps = nestedGroupDependencies(ownerRoot, row, dependencies);
      walkGroupRows(row.config, ownerRoot, childDeps, visit);
    }
  }
}

for (const file of walk(join(ROOT, "packages"), (path) => path.endsWith("cordis.patch.yml"))) {
  const root = packageRoot(file);
  const label = relative(ROOT, file);
  const dependencies = packageDependencies(root);
  const rows = parse(file);
  if (!Array.isArray(rows)) {
    problems.push(`${label}: patch must be a list`);
    continue;
  }
  const ids = [];
  const inserted = [];
  for (const row of rows) {
    if (typeof row?.id === "string") ids.push(row.id);
    if (isGroupRow(row) && Array.isArray(row.config)) {
      const childDeps = nestedGroupDependencies(root, row, dependencies);
      walkGroupRows(row.config, root, childDeps, (nested, deps) => {
        if (typeof nested?.id === "string") ids.push(nested.id);
        if (typeof nested?.name === "string" && !nested.name.startsWith("cordis:")) {
          checkRowName(root, nested.name, label, deps);
        }
      });
    }
    for (const child of row?.insert ?? []) {
      if (typeof child?.id !== "string" || typeof child?.name !== "string") {
        problems.push(`${label}: insert row needs id and name`);
        continue;
      }
      inserted.push(child.id);
      walkGroupRows([child], root, dependencies, (entry, deps) => {
        if (typeof entry?.id !== "string") {
          problems.push(`${label}: nested row needs an id`);
        } else {
          ids.push(entry.id);
        }
        if (typeof entry?.name !== "string") {
          if (!isGroupRow(entry)) {
            problems.push(`${label}: row ${entry?.id ?? "(no id)"} has no name`);
          }
          return;
        }
        if (entry.name.startsWith("cordis:")) return;
        checkRowName(root, entry.name, label, deps);
      });
    }
    if (row?.disabled === true && typeof row?.id !== "string") {
      problems.push(`${label}: disabled row needs an id`);
    }
  }
  unique(ids, label);

  const expectation = expected[label];
  if (expectation !== undefined) {
    const disabled = rows.filter((row) => row?.disabled === true).map((row) => row.id);
    for (const id of expectation.disabled) {
      if (!disabled.includes(id)) problems.push(`${label}: expected disabled row ${id}`);
    }
    for (const id of disabled) {
      if (!expectation.disabled.includes(id))
        problems.push(`${label}: unexpected disabled row ${id}`);
    }
    for (const id of expectation.insert) {
      if (!inserted.includes(id)) problems.push(`${label}: expected inserted row ${id}`);
    }
    for (const id of inserted) {
      if (!expectation.insert.includes(id))
        problems.push(`${label}: unexpected inserted row ${id}`);
    }
    if (JSON.stringify(inserted) !== JSON.stringify(expectation.insert)) {
      problems.push(`${label}: inserted row order changed: ${inserted.join(", ")}`);
    }
  }
}

for (const file of walk(join(ROOT, "packages"), (path) => {
  return path.endsWith(".cordis.yml") && /\/presets\//.test(path);
})) {
  const root = packageRoot(file);
  const label = relative(ROOT, file);
  const dependencies = packageDependencies(root);
  const rows = parse(file);
  if (!Array.isArray(rows)) {
    problems.push(`${label}: preset must be a list`);
    continue;
  }
  const ids = rows.map((row) => row?.id).filter((id) => typeof id === "string");
  const allIds = [];
  walkGroupRows(rows, root, dependencies, (row, deps) => {
    if (typeof row?.id === "string") allIds.push(row.id);
    if (typeof row?.name !== "string") {
      if (isGroupRow(row)) return;
      problems.push(`${label}: row ${row?.id ?? "(no id)"} has no name`);
      return;
    }
    if (row.name.startsWith("cordis:")) return;
    checkRowName(dirname(file), row.name, label, deps);
  });
  unique(allIds, label);

  const expectation = expected[label];
  if (expectation !== undefined) {
    for (const id of expectation.rows) {
      if (!ids.includes(id)) problems.push(`${label}: expected row ${id}`);
    }
    for (const id of ids) {
      if (!expectation.rows.includes(id)) problems.push(`${label}: unexpected row ${id}`);
    }
    if (JSON.stringify(ids) !== JSON.stringify(expectation.rows)) {
      problems.push(`${label}: row order changed: ${ids.join(", ")}`);
    }
  }
}

for (const { dir, manifest } of clientPackages) {
  if (manifest.dsh.client.platform !== "web") {
    problems.push(
      `${manifest.name}: dsh.client.platform is ${manifest.dsh.client.platform}; expected web`,
    );
  }
  for (const config of ["tsdown.config.ts", "tsdown.config.mjs"]) {
    const file = join(dir, config);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const count = (text.match(/__ModuleLoader__\.load/g) ?? []).length;
    if (count > 1) {
      problems.push(`${manifest.name}: ${config} declares ${count} client factories; expected 1`);
    }
  }
}

if (problems.length > 0) {
  console.error("assembly: composition invariants are broken:");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(
  `assembly: ${Object.keys(expected).length} recorded compositions, ` +
    `${clientPackages.length} client packages`,
);
