#!/usr/bin/env node
/**
 * Locale-key gate.
 *
 * Client bundles carry English and Chinese dictionaries side by side. A key
 * added to one and forgotten in the other falls back to the raw key at runtime,
 * so the two dictionaries must have the same keys. The gate only reads literal
 * `const zh = { ... }` / `const en = { ... }` blocks; other locale mechanisms
 * are out of scope.
 *
 * Usage: node tools/check-locale.mjs
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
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

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name === "__tests__" || entry.name === "tests") continue;
      walk(join(dir, entry.name), out);
      continue;
    }
    if (SOURCE_EXTENSIONS.has(extname(entry.name)) && !entry.name.endsWith(".d.ts")) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

function dictionary(text, name) {
  const match = new RegExp(
    `(?:export\\s+)?const ${name} = \\{([\\s\\S]*?)\\n\\s*\\}(?:\\s+satisfies\\s+[^;]+)?;`,
  ).exec(text);
  if (match === null) return null;
  const keys = new Set();
  for (const line of match[1].split("\n")) {
    const key = /^\s{2}(?:([A-Za-z_$][\w$]*)|"([^"]+)"|'([^']+)')\s*:/.exec(line);
    if (key !== null) keys.add(key[1] ?? key[2] ?? key[3]);
  }
  return keys;
}

const problems = [];
let files = 0;

for (const file of walk(join(ROOT, "packages"))) {
  const text = readFileSync(file, "utf8");
  const zh = dictionary(text, "zh");
  const en = dictionary(text, "en");
  if (zh === null && en === null) continue;
  files += 1;
  if (zh === null || en === null) {
    problems.push(`${relative(ROOT, file)}: has only ${zh === null ? "en" : "zh"}`);
    continue;
  }
  for (const key of zh)
    if (!en.has(key)) problems.push(`${relative(ROOT, file)}: en is missing ${key}`);
  for (const key of en)
    if (!zh.has(key)) problems.push(`${relative(ROOT, file)}: zh is missing ${key}`);
}

if (problems.length > 0) {
  console.error("locale: dictionaries disagree:");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`locale: ${files} bilingual dictionaries agree`);
