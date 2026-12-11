#!/usr/bin/env node
/**
 * Mechanical anti-rot hygiene gate for the open-source workspace.
 *
 * Enforces invariants that otherwise regress silently over time:
 *   1. No forbidden tracked artifacts (.specs/, .archify/, lib/, *.html, nested lockfiles).
 *   2. No private deployment domains, local machine paths, or secret prefixes.
 *   3. No legacy unscoped `cordis` dependencies.
 *   4. No package listed in both `dependencies` and `devDependencies` of one manifest.
 *   5. No version skew across packages for exact-pinned `dsh-*` / `@deepseek-ai/*` deps.
 *   6. Every `lib/`-emitting TypeScript build script cleans `lib/` first (`rm -rf lib &&`).
 *   7. Every client package declaring `dsh.client` declares React 18/19 in `peerDependencies`.
 *
 * Usage: node tools/check-hygiene.mjs
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const problems = [];

const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
  .trim()
  .split("\n")
  .filter(Boolean);

const manifestDirs = new Set(
  tracked.filter((file) => /^packages\/.*\/package\.json$/.test(file)).map((file) => dirname(file)),
);

const SOURCE_HTML_TEMPLATES = new Set(["packages/shellout/runner-rs/src/dashboard.html"]);

// 1. Forbidden tracked paths / generated artifacts
for (const file of tracked) {
  if (file.startsWith(".specs/") || file.startsWith(".archify/")) {
    problems.push(`forbidden scratch directory tracked: ${file}`);
  }
  for (const pkgDir of manifestDirs) {
    if (file.startsWith(`${pkgDir}/lib/`)) {
      problems.push(`generated build output tracked: ${file}`);
      break;
    }
  }
  if (file.endsWith(".html") && !SOURCE_HTML_TEMPLATES.has(file)) {
    problems.push(`generated HTML artifact tracked: ${file}`);
  }
  if (file !== "pnpm-lock.yaml" && file.endsWith("/pnpm-lock.yaml")) {
    problems.push(`nested lockfile tracked: ${file}`);
  }
  if (file !== "pnpm-workspace.yaml" && file.endsWith("/pnpm-workspace.yaml")) {
    problems.push(`nested pnpm-workspace.yaml tracked: ${file}`);
  }
}

// 2. Private deployment leaks & secret prefixes
const LEAK_SKIP = new Set([
  "pnpm-lock.yaml",
  "tools/check-hygiene.mjs",
  "packages/kagari/presets/kagari/skills/git-workflow/exposure-and-tier.md",
]);
const LEAK_PATTERNS = [
  { label: "private domain", re: /\bapeiria\.cn\b/i },
  { label: "personal host alias", re: /\b(?:nolan-mac|nolan-debian|nolan-lab)\b/i },
  { label: "personal machine path", re: /\/data\/user\/nolanho\b/ },
  {
    label: "hardcoded host path",
    re: /\/root\/(?:code|backups|\.cargo|\.local|\.dsh|dsh-web)\b/,
  },
  {
    label: "API key / token prefix",
    re: /\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  { label: "private key header", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

for (const file of tracked) {
  if (LEAK_SKIP.has(file)) continue;
  if (/\.(?:png|jpg|jpeg|gif|webp|ico|woff2?|ttf|pdf|drawio)$/i.test(file)) continue;
  const full = join(ROOT, file);
  if (!existsSync(full)) continue;
  const text = readFileSync(full, "utf8");
  for (const { label, re } of LEAK_PATTERNS) {
    if (re.test(text)) {
      problems.push(`${file}: contains forbidden ${label} (${re.source})`);
    }
  }
}

// 3-7. Manifest invariants across packages/
const manifests = tracked
  .filter((file) => /^packages\/.*\/package\.json$/.test(file))
  .sort()
  .map((file) => ({
    file,
    pkg: JSON.parse(readFileSync(join(ROOT, file), "utf8")),
  }));

/** @type {Map<string, Map<string, string[]>>} */
const exactPins = new Map();

for (const { file, pkg } of manifests) {
  const deps = pkg.dependencies ?? {};
  const devDeps = pkg.devDependencies ?? {};
  const peerDeps = pkg.peerDependencies ?? {};

  // 3. No unscoped `cordis`
  for (const section of ["dependencies", "devDependencies", "peerDependencies"]) {
    if (Object.hasOwn(pkg[section] ?? {}, "cordis")) {
      problems.push(`${file}: legacy unscoped "cordis" in ${section}; use "@deepseek-ai/cordis"`);
    }
  }

  // 4. No duplicate dep in both dependencies & devDependencies
  for (const name of Object.keys(deps)) {
    if (Object.hasOwn(devDeps, name)) {
      problems.push(`${file}: "${name}" appears in both dependencies and devDependencies`);
    }
  }

  // 5. Track exact-pinned dsh-* / @deepseek-ai/* versions across workspace
  for (const [name, version] of [...Object.entries(deps), ...Object.entries(devDeps)]) {
    if (!name.startsWith("dsh-") && !name.startsWith("@deepseek-ai/")) continue;
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
      continue;
    }
    if (!exactPins.has(name)) exactPins.set(name, new Map());
    const byVer = exactPins.get(name);
    if (!byVer.has(version)) byVer.set(version, []);
    byVer.get(version).push(file);
  }

  // 6. Clean lib/ before tsc/tsdown build
  const buildScript = pkg.scripts?.build;
  if (
    typeof buildScript === "string" &&
    /\b(?:tsc|tsdown)\b/.test(buildScript) &&
    !buildScript.includes("rm -rf lib")
  ) {
    problems.push(`${file}: build script emits lib/ without "rm -rf lib &&"`);
  }

  // 7. Client packages that import React must declare React 18/19 peer range
  const pkgRelDir = dirname(file);
  const clientFiles = tracked.filter(
    (entry) => entry.startsWith(`${pkgRelDir}/src/client/`) && /\.(?:tsx?|mts)$/.test(entry),
  );
  const usesReact = clientFiles.some((entry) => {
    if (entry.endsWith(".tsx")) return true;
    const full = join(ROOT, entry);
    if (!existsSync(full)) return false;
    const text = readFileSync(full, "utf8");
    return /\bfrom\s+["']react(?:\/|["'])/.test(text);
  });
  if (pkg.dsh?.client !== undefined && usesReact) {
    const reactPeer = peerDeps.react;
    if (typeof reactPeer !== "string" || !reactPeer.includes("18") || !reactPeer.includes("19")) {
      problems.push(
        `${file}: client package using react must declare React 18/19 peerDependencies (got ${JSON.stringify(reactPeer)})`,
      );
    }
  }
}

for (const [name, byVer] of exactPins) {
  if (byVer.size <= 1) continue;
  const detail = [...byVer.entries()]
    .map(([ver, files]) => `${ver} (${files.join(", ")})`)
    .join(" vs ");
  problems.push(`exact dependency version skew for "${name}": ${detail}`);
}

if (problems.length > 0) {
  console.error("hygiene: repository hygiene checks failed:");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`hygiene: ${tracked.length} tracked files and ${manifests.length} manifests clean`);
