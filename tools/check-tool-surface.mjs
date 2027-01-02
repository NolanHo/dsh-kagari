#!/usr/bin/env node
/**
 * Model-facing tool surface gate.
 *
 * Three independent checks:
 *
 * 1. The surface captured from the preset plugins must equal
 *    `tools/tool-surface-expect.json`. A change here is deliberate: it is the
 *    review point for "the model now sees a different tool, a different
 *    parameter, or a different result schema". The tool-level description is
 *    excluded because the capture renders it from a stub configuration (the
 *    `subagent` description appends `describeRoles(roles)`, and the stub passes
 *    no roles), so the pinned text would never be what the model reads.
 *    Parameter descriptions stay in the baseline: they are prose too, but they
 *    do not vary with mount config, and losing one changes the contract.
 * 2. Model-visible text must not name a retired tool. Comments are stripped
 *    first, so an explanatory comment may still discuss the old names.
 * 3. Every tool name the Web client matches on must be a registered tool, so a
 *    rename cannot silently drop a rendered card.
 *
 * Usage:
 *   node tools/check-tool-surface.mjs            # compare
 *   node tools/check-tool-surface.mjs --update   # rewrite the baseline
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_PLUGINS, captureToolSurface } from "./tool-surface.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = join(ROOT, "tools", "tool-surface-expect.json");
const CLIENT = "packages/kagari/src/client/job-timers.ts";
const PLUGIN_DIR = "packages/kagari/src/plugins";
const EXTRACTED_TOOL_PLUGINS = [
  { plugin: "kagari-code-structure", dir: "packages/tools/code-structure/src" },
  { plugin: "kagari-web-search", dir: "packages/web/search/src/tool" },
  { plugin: "dsh-kagari-memory", dir: "packages/memory/src", entry: "kanon-tool.ts" },
  { plugin: "dsh-session-recall", dir: "packages/session/recall/src" },
  { plugin: "dsh-shellout", dir: "packages/shellout/host/src/dsh", entry: "tool.ts" },
];
const EXTRACTED_MODEL_TEXT_DIRS = [
  "packages/tools/shell-policy/src",
  "packages/session/micro-compact/src",
  "packages/harness/observation-pack/src",
  "packages/harness/handoff/src",
  "packages/harness/quality-gate/src",
  "packages/harness/skills/src",
];

function walkMarkdown(dir) {
  const found = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const child = `${dir}/${entry.name}`;
    if (entry.isDirectory()) found.push(...walkMarkdown(child));
    else if (entry.name.endsWith(".md")) found.push(child);
  }
  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Model-visible text: prompt sections, skills, the package description, and the docs. */
const PROMPT_SOURCES = [
  "packages/kagari/presets/kagari/agent.cordis.yml",
  "packages/kagari/presets/kagari/preset.yml",
  "packages/kagari/presets/kagari/worker.yml",
  "packages/kagari/presets/kagari/worker-preset.yml",
  "packages/kagari/presets/kagari/worker-ptc.yml",
  "packages/kagari/presets/kagari/worker-ptc-preset.yml",
  ...walkMarkdown("packages/harness/skills/skills"),
  "packages/kagari/README.md",
  "docs/architecture.md",
];

/** Directory whose Markdown documents describe the mechanisms. */
const MECHANISM_DOCS = "docs/mechanisms";

/** Fields whose meaning is part of the contract; descriptions are prose. */
const CONTRACT_FIELDS = ["plugin", "parameters", "outputSchema"];

/**
 * Referencing a retired tool, as opposed to using its name as a verb.
 *
 * A backticked identifier names a tool, so a retired tool name must not appear
 * that way anywhere model-visible. The language names stay allowed as prose
 * ("a Node.js or Python script"), which is why only the backticked forms and
 * the call form count: a blanket word match would flag `node_modules` and
 * every Python discussion.
 *
 * A backticked name and a call shape are unambiguous; bare words are not. The
 * call shape allows any argument, because `spawn(task_id)` and `spawn({…})` both
 * instruct the model to call a tool that no longer exists. No space is allowed
 * between the name and the parenthesis: real call shapes never carry one, while
 * English prose does ("the task list (owned by the Lead)").
 */
const RETIRED_REFERENCE =
  /`spawn`|`list`|`interrupt`|`python`|`node`|(?<![.\w])(?:spawn|list|interrupt|python|node)\(/u;

/** One quoted or template string literal in JavaScript source. */
const STRING_LITERAL = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/gu;

/**
 * Drop comment lines before scanning model-visible text.
 *
 * The syntax depends on the file: JavaScript prompt sources use `//`, `*`, and
 * `/*`, YAML uses `#`, and Markdown has no comments at all — a `#` there is a
 * heading and a leading `*` is a list item, so Markdown is scanned verbatim.
 * Removing whole lines keeps string contents such as `https://` intact.
 * @param {string} relative - path relative to the repository root.
 * @param {string} text
 * @returns {string}
 */
function stripComments(relative, text) {
  let prefixes;
  if (
    relative.endsWith(".js") ||
    relative.endsWith(".mjs") ||
    relative.endsWith(".ts") ||
    relative.endsWith(".tsx")
  )
    prefixes = ["//", "*", "/*"];
  else if (relative.endsWith(".yml") || relative.endsWith(".yaml")) prefixes = ["#"];
  else return text;
  return text
    .split("\n")
    .filter((line) => {
      const trimmed = line.trimStart();
      return !prefixes.some((prefix) => trimmed.startsWith(prefix));
    })
    .join("\n");
}

/**
 * Report the first difference between the captured surface and the baseline.
 * @param {object[]} captured
 * @param {object[]} expected
 * @returns {string[]} human-readable differences; empty when equal.
 */
function diff(captured, expected) {
  const problems = [];
  const names = (list) => list.map((entry) => entry.name);
  const capturedNames = names(captured);
  const expectedNames = names(expected);
  for (const name of expectedNames.filter((candidate) => !capturedNames.includes(candidate))) {
    problems.push(`removed tool: ${name}`);
  }
  for (const name of capturedNames.filter((candidate) => !expectedNames.includes(candidate))) {
    problems.push(`added tool: ${name}`);
  }
  for (const name of capturedNames.filter((candidate) => expectedNames.includes(candidate))) {
    const before = expected.find((entry) => entry.name === name);
    const after = captured.find((entry) => entry.name === name);
    for (const field of CONTRACT_FIELDS) {
      if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
        problems.push(`changed ${name}.${field}`);
      }
    }
  }
  return problems;
}

/**
 * Every preset plugin source file, recursively.
 *
 * Plugin sources carry the prompt text and the tool descriptions, so the scan
 * covers the directory rather than a hand-written list: a new plugin cannot be
 * forgotten.
 * @param {string} dir - directory relative to the repository root.
 * @returns {string[]} relative paths of the JavaScript sources.
 */
function walkScripts(dir) {
  const found = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const child = `${dir}/${entry.name}`;
    if (entry.isDirectory()) found.push(...walkScripts(child));
    else if (
      entry.name.endsWith(".js") ||
      entry.name.endsWith(".ts") ||
      entry.name.endsWith(".tsx")
    )
      found.push(child);
  }
  return found;
}

/**
 * Check prompt sources and captured descriptions for retired tool names.
 * @param {object[]} captured
 * @returns {string[]} human-readable problems; empty when clean.
 */
function checkRetiredNames(captured) {
  const problems = [];
  const mechanismDocs = readdirSync(join(ROOT, MECHANISM_DOCS))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `${MECHANISM_DOCS}/${name}`);
  const extractedScripts = [
    ...EXTRACTED_TOOL_PLUGINS.map(({ dir }) => dir),
    ...EXTRACTED_MODEL_TEXT_DIRS,
  ].flatMap((dir) => walkScripts(dir));
  for (const relative of [
    ...PROMPT_SOURCES,
    ...mechanismDocs,
    ...walkScripts(PLUGIN_DIR),
    ...extractedScripts,
  ]) {
    const text = stripComments(relative, readFileSync(join(ROOT, relative), "utf8"));
    // In a source file only the string literals are model-visible; a bare
    // `spawn(...)` there is an ordinary JavaScript call. Docs are prose, so the
    // whole file is scanned.
    const spans =
      relative.endsWith(".js") || relative.endsWith(".ts") || relative.endsWith(".tsx")
        ? [...text.matchAll(STRING_LITERAL)].map((match) => match[0])
        : [text];
    for (const span of spans) {
      const match = RETIRED_REFERENCE.exec(span);
      if (match === null) continue;
      problems.push(`${relative}: still references ${match[0]}`);
      break;
    }
  }
  for (const entry of captured) {
    const match = RETIRED_REFERENCE.exec(entry.description);
    if (match !== null) problems.push(`${entry.name}.description: still references ${match[0]}`);
  }
  return problems;
}

/**
 * Check that the Web client still recognizes the tools whose cards it renders.
 *
 * A negative check ("every literal must be a registered tool") would flag the
 * host tools the client also renders, so this asserts the positive direction
 * instead: dropping a branch silently loses a card, so the references must
 * survive. The list is the client-side rendering contract, not a mirror of the
 * registry.
 */
const CLIENT_TOOL_REFERENCES = ["wait_agent"];

function checkClientReferences() {
  const text = readFileSync(join(ROOT, CLIENT), "utf8");
  const problems = [];
  // Tool views are keyed registrations, so the key is the client-side contract:
  // a key naming a tool that no longer exists is dead UI, and dropping the key
  // silently loses the row's timer.
  for (const name of CLIENT_TOOL_REFERENCES) {
    if (!text.includes(`"${name}"`)) {
      problems.push(`${CLIENT}: no longer handles "${name}"`);
    }
  }
  return problems;
}

/**
 * Check that the captured set really is every tool-registering plugin.
 *
 * Without this, adding a plugin that registers a tool leaves it outside the
 * baseline, and a change to its schema would pass the gate unnoticed.
 * @param {object[]} captured
 * @returns {string[]} human-readable problems; empty when clean.
 */
function checkPluginCoverage(captured) {
  const problems = [];
  const mounted = new Set(TOOL_PLUGINS);
  for (const entry of readdirSync(join(ROOT, PLUGIN_DIR), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const source = join(ROOT, PLUGIN_DIR, entry.name, "index.ts");
    let text;
    try {
      text = readFileSync(source, "utf8");
    } catch {
      continue;
    }
    if (!/tools\s*\.\s*register\s*\(/u.test(text)) continue;
    const plugin = `kagari-${entry.name}`;
    if (!mounted.has(plugin)) {
      problems.push(
        `${PLUGIN_DIR}/${entry.name}: registers a tool but is not in the surface capture`,
      );
    }
  }
  for (const { plugin, dir, entry = "index.ts" } of EXTRACTED_TOOL_PLUGINS) {
    const source = join(ROOT, dir, entry);
    const text = readFileSync(source, "utf8");
    if (/tools\s*\.\s*register\s*\(/u.test(text) && !mounted.has(plugin)) {
      problems.push(`${dir}/${entry}: registers a tool but is not in the surface capture`);
    }
  }
  for (const plugin of mounted) {
    if (!captured.some((entry) => entry.plugin === plugin)) {
      problems.push(`${plugin}: mounted but registered no tool`);
    }
  }
  return problems;
}

/**
 * Check runtime error text for retired tool-name prefixes.
 *
 * Prompt text is covered by `checkRetiredNames`, but an error message is model
 * visible too, and it can live in a helper far from the tool that throws it
 * (`orders/lib/order.js` builds the order-required message). The prefix shape
 * is unambiguous, so match it without guessing at prose.
 * @returns {string[]} human-readable problems; empty when clean.
 */
function checkErrorPrefixes() {
  const problems = [];
  const retiredPrefix = /["'`]\s*(?:spawn|list|interrupt):\s/u;
  const walk = (dir) => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const child = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (
        (entry.name.endsWith(".js") || entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
        retiredPrefix.test(stripComments(child, readFileSync(join(ROOT, child), "utf8")))
      ) {
        problems.push(`${child}: an error or log prefix still starts with a retired tool name`);
      }
    }
  };
  walk(PLUGIN_DIR);
  for (const { dir } of EXTRACTED_TOOL_PLUGINS) walk(dir);
  for (const dir of EXTRACTED_MODEL_TEXT_DIRS) walk(dir);
  return problems;
}

const update = process.argv.includes("--update");
const captured = await captureToolSurface();

/** The baseline holds the contract, not the prose. */
function toBaseline(surface) {
  return surface.map(({ plugin, name, parameters, outputSchema }) => ({
    plugin,
    name,
    parameters,
    outputSchema,
  }));
}

if (update) {
  writeFileSync(BASELINE, `${JSON.stringify(toBaseline(captured), null, 2)}\n`);
  console.log(`tool-surface: baseline written with ${captured.length} tools`);
}

// Even after an update the other checks run: a refreshed baseline must not
// carry a retired name, an unreferenced client branch, or an uncaptured plugin.
const expected = JSON.parse(readFileSync(BASELINE, "utf8"));
const problems = [
  ...diff(captured, expected),
  ...checkRetiredNames(captured),
  ...checkClientReferences(captured),
  ...checkPluginCoverage(captured),
  ...checkErrorPrefixes(),
];

if (problems.length > 0) {
  for (const problem of problems) console.error(`tool-surface: ${problem}`);
  console.error(
    "tool-surface: the model-facing surface changed. If the change is deliberate, run " +
      "`node tools/check-tool-surface.mjs --update` and explain it in the change.",
  );
  process.exit(1);
}

console.log(`tool-surface: ${captured.length} tools match the baseline`);
