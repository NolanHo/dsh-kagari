#!/usr/bin/env node
/**
 * Documentation gate.
 *
 * Three classes of drift are mechanical and should never need a human review:
 * a relative Markdown link that no longer resolves, an inline-code path that
 * names a file the repository does not have, and a package index that does not
 * match the workspace manifests. The rules match
 * `.agents/standards/how-to-write.md`: a path in backticks resolves from the
 * file that contains it, and the root README indexes every package.
 *
 * Inline-code candidates are deliberately conservative: commands, globs,
 * package names, URLs, and placeholders are not paths. A real path that slips
 * through is better than a gate people disable.
 *
 * Usage: node tools/check-docs.mjs
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { workspaceManifests } from "./workspace-manifests.mjs";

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
const PATH_EXTENSIONS = new Set([
  ".md",
  ".mjs",
  ".cjs",
  ".js",
  ".ts",
  ".tsx",
  ".json",
  ".yml",
  ".yaml",
  ".toml",
  ".sh",
  ".patch",
]);

/**
 * Worktrees carry their own checkout of every document, so scanning one reports
 * the branch's links against this checkout's tree. Skip the whole subtree
 * instead of only the directory named `.worktrees`: `git worktree add` under
 * `.agents/worktrees` is the repository's own convention.
 */
const SKIPPED_SUBTREES = [join(ROOT, ".agents", "worktrees")];

function inSkippedSubtree(dir) {
  return SKIPPED_SUBTREES.some((subtree) => dir === subtree || dir.startsWith(`${subtree}/`));
}

function walk(dir, filter, out = []) {
  if (inSkippedSubtree(dir)) return out;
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
    const file = join(dir, entry.name);
    if (filter(file)) out.push(file);
  }
  return out;
}

const problems = [];

function resolves(fromFile, target) {
  const clean = target.split("#")[0].split("?")[0];
  if (clean === "") return true;
  const local = resolve(
    clean.startsWith("/") ? ROOT : dirname(fromFile),
    clean.startsWith("/") ? clean.slice(1) : clean,
  );
  if (existsSync(local)) return true;
  // Prose commonly names a path from the repository root; accept that reading
  // as a second form so the gate catches stale paths without forcing every
  // document to rewrite a correct repository-relative reference.
  return existsSync(resolve(ROOT, clean));
}

function checkLinks(file, text) {
  for (const match of text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1];
    if (/^(?:https?:|mailto:|data:|#)/.test(target)) continue;
    if (target.startsWith("<")) continue;
    if (!resolves(file, target))
      problems.push(`${relative(ROOT, file)}: link does not resolve: ${target}`);
  }
}

const ROOT_DIRS = new Set(
  readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !SKIP_DIRS.has(entry.name))
    .map((entry) => entry.name),
);

function isInlinePath(token) {
  if (token.length === 0 || token.length > 240) return false;
  if (/\s/.test(token)) return false;
  if (token.includes("*") || token.includes("<") || token.includes(">")) return false;
  if (token.includes("${") || token.includes("...")) return false;
  if (token.startsWith("@") || token.startsWith("~") || token.startsWith("/")) return false;
  if (token.startsWith("http") || token.startsWith("mailto:")) return false;
  if (token.startsWith("-") || token.startsWith("$")) return false;
  if (token.endsWith(":") || token.endsWith("/")) return false;
  if (token.includes("=") || token.includes("|")) return false;
  const base = token.split("#")[0].split("?")[0];
  if (base === "" || base.endsWith("/")) return false;
  if (!base.includes("/")) return false;
  const first = base.split("/")[0];
  const relativePath = first === "." || first === "..";
  const extension = extname(base);
  if (relativePath && extension === "") return false;
  if (!relativePath && !ROOT_DIRS.has(first) && !PATH_EXTENSIONS.has(extension)) return false;
  if (/^(?:pnpm|npm|npx|node|just|git|dsh|curl|echo|cd|ls|rm|cp|mv)\//.test(token)) return false;
  return true;
}

function checkInlinePaths(file, text, allow) {
  const rel = relative(ROOT, file);
  // ADRs and debts describe the state at their date; SPECs and changelogs are
  // historical records. The current-state documents are the ones this gate
  // holds to the path rule.
  if (/\/adrs\//.test(`/${rel}`) || /\/debts\//.test(`/${rel}`)) return;
  if (/(?:^|\/)(?:SPEC|CHANGELOG|PROVENANCE)\.md$/i.test(rel)) return;
  // Work records are append-only history: they routinely name a transient
  // worktree or a generated artifact, and rewriting a record to satisfy a lint
  // would falsify it. Links are still checked; inline paths are not.
  if (/(?:^|\/)worklog\.md$/i.test(rel)) return;
  const body = text.replace(/```[\s\S]*?```/g, "").replace(/!?\[[^\]]*\]\([^)]*\)/g, "");
  const allowed = allow[rel] ?? {};
  for (const match of body.matchAll(/`([^`\n]+)`/g)) {
    const token = match[1].trim();
    if (!isInlinePath(token)) continue;
    if (allowed[token] !== undefined) continue;
    if (!resolves(file, token)) {
      problems.push(`${rel}: inline path does not resolve: ${token}`);
    }
  }
}

function manifests() {
  const out = new Map();
  for (const { dir, manifest } of workspaceManifests(ROOT))
    out.set(manifest.name, { dir, manifest });
  return out;
}

const packages = manifests();
const allow = existsSync(join(ROOT, "tools", "docs-allow.json"))
  ? JSON.parse(readFileSync(join(ROOT, "tools", "docs-allow.json"), "utf8"))
  : {};

for (const file of walk(ROOT, (path) => path.endsWith(".md"))) {
  const text = readFileSync(file, "utf8");
  checkLinks(file, text);
  checkInlinePaths(file, text, allow);
}

// Every package has a README and every `files` entry exists.
for (const [name, { dir, manifest }] of packages) {
  if (!existsSync(join(dir, "README.md"))) problems.push(`${name}: missing README.md`);
  for (const entry of manifest.files ?? []) {
    if (entry.includes("*")) continue;
    if (!existsSync(join(dir, entry)))
      problems.push(`${name}: files entry does not exist: ${entry}`);
  }
}

// The root package index matches the manifests, one name per package.
{
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  const section = readme.split(/^## (?:Packages|包)$/m)[1]?.split(/^## /m)[0] ?? "";
  const listed = new Set();
  for (const match of section.matchAll(/`([^`]+)`/g)) {
    const token = match[1];
    if (!token.startsWith("dsh-") && !token.startsWith("@")) continue;
    listed.add(token);
  }
  for (const name of packages.keys()) {
    if (!listed.has(name)) problems.push(`README.md: package index is missing ${name}`);
  }
  for (const name of listed) {
    if (!packages.has(name))
      problems.push(`README.md: package index names unknown package ${name}`);
  }
}

// The context map links its home documents; the table itself is one fact.
{
  const file = join(ROOT, ".agents", "GLOSSARY-MAP.md");
  const text = readFileSync(file, "utf8");
  for (const line of text.split("\n")) {
    if (!line.startsWith("|") || line.startsWith("| ---")) continue;
    if (/^\|\s*Context\s*\|/.test(line)) continue;
    if (/^\|\s*Package (?:purpose|manifests)/.test(line)) continue;
    if (!line.includes("]("))
      problems.push(`.agents/GLOSSARY-MAP.md: row has no home link: ${line}`);
  }
}

if (problems.length > 0) {
  console.error("docs: documentation is out of date:");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(
  `docs: ${walk(ROOT, (path) => path.endsWith(".md")).length} files, ${packages.size} packages`,
);
