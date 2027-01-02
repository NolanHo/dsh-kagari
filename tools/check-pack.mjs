#!/usr/bin/env node
/**
 * npm publish readiness & tarball verification gate.
 *
 * Validates publishable workspace package metadata, verifies no publishable
 * package depends on a private workspace package, packs every publishable
 * package with `pnpm pack`, and inspects each tarball to assert:
 *   1. Zero unresolved `workspace:` specifiers in rewritten manifest deps.
 *   2. Every declared `exports`, `main`, `types`, and `dsh.bundle.patch` target
 *      exists inside the tarball.
 *   3. `LICENSE` is bundled inside the tarball.
 *   4. No `tests/`, `*.test.*`, `*.spec.*`, or `.env` files leaked in.
 *
 * Usage: node tools/check-pack.mjs
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { workspaceManifests } from "./workspace-manifests.mjs";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXPECTED_REPO_URL = "https://github.com/NolanHo/dsh-kagari.git";
const REQUIRED_KEYWORDS = ["deepseek-harness", "dsh", "cordis"];

function normalizeRelTarget(target) {
  return target.replace(/^\.\//, "").replace(/^\/+/, "");
}

function collectExportTargets(node, out = []) {
  if (typeof node === "string") {
    out.push(node);
    return out;
  }
  if (node !== null && typeof node === "object") {
    for (const value of Object.values(node)) {
      collectExportTargets(value, out);
    }
  }
  return out;
}

function hasTarballTarget(entrySet, entries, rawTarget) {
  const rel = normalizeRelTarget(rawTarget);
  if (rel.includes("*")) {
    const [prefix, suffix] = rel.split("*");
    const fullPrefix = `package/${prefix}`;
    return entries.some(
      (entry) =>
        entry.length >= fullPrefix.length + suffix.length &&
        entry.startsWith(fullPrefix) &&
        (suffix === "" || entry.endsWith(suffix)),
    );
  }
  return entrySet.has(`package/${rel}`);
}

function validateManifestMetadata(name, relDir, manifest, privateNames, problems) {
  if (typeof manifest.description !== "string" || manifest.description.trim() === "") {
    problems.push(`${name}: missing non-empty description`);
  }
  if (typeof manifest.license !== "string" || manifest.license.trim() === "") {
    problems.push(`${name}: missing license`);
  }
  if (manifest.repository?.type !== "git" || manifest.repository?.url !== EXPECTED_REPO_URL) {
    problems.push(
      `${name}: repository.url must be ${EXPECTED_REPO_URL} (got ${JSON.stringify(manifest.repository?.url)})`,
    );
  }
  if (manifest.repository?.directory !== relDir) {
    problems.push(
      `${name}: repository.directory must be ${relDir} (got ${JSON.stringify(manifest.repository?.directory)})`,
    );
  }
  if (manifest.publishConfig?.access !== "public") {
    problems.push(`${name}: publishConfig.access must be "public"`);
  }
  if (manifest.publishConfig?.provenance !== true) {
    problems.push(`${name}: publishConfig.provenance must be true`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    problems.push(`${name}: missing non-empty files array`);
  }
  if (
    manifest.exports === undefined ||
    manifest.exports === null ||
    typeof manifest.exports !== "object" ||
    Object.keys(manifest.exports).length === 0
  ) {
    problems.push(`${name}: missing exports map`);
  }
  if (typeof manifest.engines?.node !== "string" || manifest.engines.node.trim() === "") {
    problems.push(`${name}: missing engines.node`);
  }
  if (!Array.isArray(manifest.keywords)) {
    problems.push(`${name}: missing keywords array`);
  } else {
    for (const kw of REQUIRED_KEYWORDS) {
      if (!manifest.keywords.includes(kw)) {
        problems.push(`${name}: keywords missing "${kw}"`);
      }
    }
  }

  for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    for (const dep of Object.keys(manifest[section] ?? {})) {
      if (privateNames.has(dep)) {
        problems.push(`${name}: ${section} references private workspace package "${dep}"`);
      }
    }
  }
}

async function packAndVerify(pkg, tmpDir) {
  const { dir, manifest } = pkg;
  const name = manifest.name;
  const problems = [];

  const { stdout: packOut } = await execFileAsync(
    "pnpm",
    ["pack", "--json", "--pack-destination", tmpDir],
    {
      cwd: dir,
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  let reportedFilename;
  const parsePackJson = (raw) => {
    const parsed = JSON.parse(raw);
    const record = Array.isArray(parsed) ? parsed.at(-1) : parsed;
    return typeof record?.filename === "string" ? record.filename : undefined;
  };
  try {
    reportedFilename = parsePackJson(packOut);
  } catch {
    // Lifecycle scripts (e.g. `prepare`) or Node engine warnings may precede the JSON block.
    const jsonStart = packOut.indexOf("\n{");
    if (jsonStart >= 0) {
      try {
        reportedFilename = parsePackJson(packOut.slice(jsonStart + 1));
      } catch {
        // Fall through to line fallback below.
      }
    }
    if (reportedFilename === undefined) {
      reportedFilename = packOut
        .trim()
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
        .at(-1);
    }
  }
  if (reportedFilename === undefined || !reportedFilename.endsWith(".tgz")) {
    problems.push(`${name}: pnpm pack did not report a tarball path`);
    return problems;
  }
  const resolvedTmp = resolve(tmpDir);
  const tarballPath = isAbsolute(reportedFilename)
    ? resolve(reportedFilename)
    : resolve(resolvedTmp, reportedFilename);
  if (!tarballPath.startsWith(`${resolvedTmp}${sep}`) || !existsSync(tarballPath)) {
    problems.push(`${name}: packed tarball not found inside temp dir: ${tarballPath}`);
    return problems;
  }

  const [{ stdout: listOut }, { stdout: pkgJsonRaw }] = await Promise.all([
    execFileAsync("tar", ["-tzf", tarballPath], { maxBuffer: 10 * 1024 * 1024 }),
    execFileAsync("tar", ["-xOzf", tarballPath, "package/package.json"], {
      maxBuffer: 10 * 1024 * 1024,
    }),
  ]);

  const entries = listOut
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const entrySet = new Set(entries);
  const packedManifest = JSON.parse(pkgJsonRaw);

  // 1. Zero remaining `workspace:` specifiers in rewritten manifest
  for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    for (const [dep, spec] of Object.entries(packedManifest[section] ?? {})) {
      if (typeof spec === "string" && spec.startsWith("workspace:")) {
        problems.push(`${name}: packed ${section}.${dep} still contains "${spec}"`);
      }
    }
  }

  // 2. Declared entrypoints & bundle patches exist inside tarball
  for (const target of collectExportTargets(packedManifest.exports)) {
    if (!hasTarballTarget(entrySet, entries, target)) {
      problems.push(`${name}: exports target missing from tarball: ${target}`);
    }
  }
  if (
    typeof packedManifest.main === "string" &&
    !hasTarballTarget(entrySet, entries, packedManifest.main)
  ) {
    problems.push(`${name}: main target missing from tarball: ${packedManifest.main}`);
  }
  if (
    typeof packedManifest.types === "string" &&
    !hasTarballTarget(entrySet, entries, packedManifest.types)
  ) {
    problems.push(`${name}: types target missing from tarball: ${packedManifest.types}`);
  }
  const bundlePatch = packedManifest.dsh?.bundle?.patch;
  const patches =
    typeof bundlePatch === "string" ? [bundlePatch] : Array.isArray(bundlePatch) ? bundlePatch : [];
  for (const patch of patches) {
    if (typeof patch === "string" && !hasTarballTarget(entrySet, entries, patch)) {
      problems.push(`${name}: dsh.bundle.patch target missing from tarball: ${patch}`);
    }
  }

  // 3. LICENSE exists inside tarball and matches declared SPDX license
  if (!entrySet.has("package/LICENSE")) {
    problems.push(`${name}: LICENSE missing from tarball`);
  } else {
    const { stdout: licenseText } = await execFileAsync(
      "tar",
      ["-xOzf", tarballPath, "package/LICENSE"],
      { maxBuffer: 1024 * 1024 },
    );
    if (packedManifest.license === "Apache-2.0" && !licenseText.includes("Apache License")) {
      problems.push(`${name}: tarball LICENSE text does not match declared Apache-2.0 license`);
    } else if (packedManifest.license === "MIT" && !licenseText.includes("MIT License")) {
      problems.push(`${name}: tarball LICENSE text does not match declared MIT license`);
    }
  }

  // 4. No leaked tests or .env files
  for (const entry of entries) {
    if (/^package\/(?:.*\/)?(?:tests|__tests__)\//.test(entry)) {
      problems.push(`${name}: leaked test directory file in tarball: ${entry}`);
    }
    if (/\.(?:test|spec)\.[^/]+$/.test(entry)) {
      problems.push(`${name}: leaked test file in tarball: ${entry}`);
    }
    if (/(?:^|\/)\.env(?:\.|$)/.test(entry)) {
      problems.push(`${name}: leaked env file in tarball: ${entry}`);
    }
  }

  return problems;
}

const allPackages = workspaceManifests(ROOT);
const privateNames = new Set(
  allPackages
    .filter(({ manifest }) => manifest.private === true)
    .map(({ manifest }) => manifest.name),
);
const publishable = allPackages.filter(({ manifest }) => manifest.private !== true);

const problems = [];
for (const { dir, manifest } of publishable) {
  const relDir = relative(ROOT, dir).replaceAll("\\", "/");
  validateManifestMetadata(manifest.name, relDir, manifest, privateNames, problems);
}

const tmpDir = mkdtempSync(join(tmpdir(), "dsh-kagari-pack-"));
try {
  // Pack and inspect up to 4 packages concurrently.
  const queue = [...publishable];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (next === undefined) break;
      const pkgProblems = await packAndVerify(next, tmpDir);
      problems.push(...pkgProblems);
    }
  });
  await Promise.all(workers);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

if (problems.length > 0) {
  console.error("pack: publishability verification failed:");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(
  `pack: verified ${publishable.length} publishable tarballs (${privateNames.size} private packages skipped)`,
);
