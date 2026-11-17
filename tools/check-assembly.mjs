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

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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
  for (const family of readdirSync(join(ROOT, "packages"), { withFileTypes: true })) {
    if (!family.isDirectory()) continue;
    for (const name of readdirSync(join(ROOT, "packages", family.name), { withFileTypes: true })) {
      if (!name.isDirectory()) continue;
      const file = join(ROOT, "packages", family.name, name.name, "package.json");
      if (existsSync(file)) {
        const manifest = JSON.parse(readFileSync(file, "utf8"));
        workspaceNames.add(manifest.name);
        if (manifest.dsh?.client !== undefined)
          clientPackages.push({ dir: dirname(file), manifest });
      }
    }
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

/** A local plugin name must name a file (or a source file with an extension). */
function checkLocalName(root, name, label) {
  if (!name.startsWith(".")) return;
  const base = resolve(root, name);
  if (existsSync(base)) return;
  if (existsSync(`${base}.js`) || existsSync(`${base}.ts`) || existsSync(`${base}.tsx`)) return;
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
    for (const child of row?.insert ?? []) {
      if (typeof child?.id !== "string" || typeof child?.name !== "string") {
        problems.push(`${label}: insert row needs id and name`);
        continue;
      }
      ids.push(child.id);
      inserted.push(child.id);
      checkRowName(root, child.name, label, dependencies);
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
  unique(ids, label);
  for (const row of rows) {
    if (typeof row?.name !== "string") {
      if (row?.group === true || row?.name === "cordis:group") continue;
      problems.push(`${label}: row ${row?.id ?? "(no id)"} has no name`);
      continue;
    }
    if (row.name.startsWith("cordis:")) continue;
    checkRowName(dirname(file), row.name, label, dependencies);
  }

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

// A client entry registers exactly one factory; two registrations throw at load.
for (const [file, count] of Object.entries(surface.clientEntries)) {
  if (count !== 1)
    problems.push(`${file}: ${count} __ModuleLoader__.load registrations; expected 1`);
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
    `${Object.keys(surface.clientEntries).length} client entries`,
);
