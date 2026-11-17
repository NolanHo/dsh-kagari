#!/usr/bin/env node
/**
 * Version-range gate.
 *
 * The workspace is tested against one DSH release. Every package that composes
 * host rows or imports host packages must declare that same release as its dev
 * dependency, expose the bounded range to consumers, and declare `engines.dsh`.
 * The tested release and range live in `tools/dsh-surface.json`; bumping them is
 * a deliberate change that reruns this gate.
 *
 * Usage: node tools/check-versions.mjs
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT = join(ROOT, "tools", "dsh-surface.json");
const HOST_PREFIX = "@deepseek-ai/dsh-";

const surface = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
const tested = surface.tested;
const range = surface.range;
const exceptions = surface.exceptions ?? {};

const problems = [];
const warnings = [];

/** `0.2.2-rc.2` -> `0.2.3`. */
function nextPatch(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (match === null) throw new Error(`unexpected DSH version ${version}`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

const expectedRange = `>=${tested} <${nextPatch(tested)}`;
if (range !== expectedRange) {
  problems.push(`tools/dsh-surface.json: range ${range} must be ${expectedRange}`);
}

function manifests() {
  const out = [];
  for (const family of readdirSync(join(ROOT, "packages"), { withFileTypes: true })) {
    if (!family.isDirectory()) continue;
    for (const name of readdirSync(join(ROOT, "packages", family.name), { withFileTypes: true })) {
      if (!name.isDirectory()) continue;
      const file = join(ROOT, "packages", family.name, name.name, "package.json");
      if (existsSync(file)) out.push({ file, manifest: JSON.parse(readFileSync(file, "utf8")) });
    }
  }
  return out;
}

function hostEntries(section) {
  return Object.entries(section ?? {}).filter(([name]) => name.startsWith(HOST_PREFIX));
}

for (const { file, manifest } of manifests()) {
  const label = manifest.name ?? file;
  if (exceptions[label] !== undefined) {
    warnings.push(`${label}: range check skipped (${exceptions[label]})`);
    continue;
  }
  const dev = hostEntries(manifest.devDependencies);
  const peer = hostEntries(manifest.peerDependencies);
  const direct = hostEntries(manifest.dependencies);
  const composesRows = manifest.dsh?.bundle?.patch !== undefined;
  const touchesHost = dev.length > 0 || peer.length > 0 || direct.length > 0 || composesRows;

  if (touchesHost && manifest.engines?.dsh !== range) {
    problems.push(
      `${label}: engines.dsh is ${manifest.engines?.dsh ?? "missing"}; expected ${range}`,
    );
  }
  for (const [name, spec] of dev) {
    if (spec !== tested)
      problems.push(`${label}: devDependency ${name} is ${spec}; expected ${tested}`);
  }
  for (const [name, spec] of peer) {
    if (spec !== range)
      problems.push(`${label}: peerDependency ${name} is ${spec}; expected ${range}`);
  }
  for (const [name, spec] of direct) {
    problems.push(`${label}: host package ${name}@${spec} must be a peer plus a dev dependency`);
  }
  for (const name of manifest.dsh?.client?.inject ?? []) {
    if (!name.startsWith(HOST_PREFIX)) continue;
    if (!peer.some(([peerName]) => peerName === name)) {
      problems.push(`${label}: dsh.client.inject ${name} is not a peer dependency`);
    }
  }
}

// The root workspace tests the host packages it installs for the build.
{
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  for (const [name, spec] of hostEntries(manifest.devDependencies)) {
    if (spec !== tested) {
      problems.push(`dsh-kagari-workspace: devDependency ${name} is ${spec}; expected ${tested}`);
    }
  }
}

// The user-facing README records the tested release next to the badge.
{
  const readme = readFileSync(join(ROOT, "packages", "bundles", "kagari", "README.md"), "utf8");
  const badge = `DSH-${tested.replaceAll("-", "--")}`;
  if (!readme.includes(badge)) {
    problems.push(`kagari README: missing badge ${badge}`);
  }
  if (!readme.includes(`\`${tested}\``)) {
    problems.push(`kagari README: missing tested release ${tested}`);
  }
  if (!readme.includes(`\`${range}\``)) {
    problems.push(`kagari README: missing supported range ${range}`);
  }
}

for (const warning of warnings) console.warn(`versions: warning: ${warning}`);
if (problems.length > 0) {
  console.error("versions: inconsistent DSH version declarations:");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`versions: ${tested} (${range}) across the workspace`);
