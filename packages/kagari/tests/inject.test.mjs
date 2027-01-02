/**
 * Every preset plugin must declare the services it touches.
 *
 * cordis resolves services through a proxy that refuses an undeclared one
 * ("cannot get property <name> without inject"), and the agent-preset registry
 * turns that into `agent-preset/invalid`, which blocks **every** new session
 * rather than just the offending row. The unit tests cannot see this: they
 * hand the plugin a plain `ctx` object, so the proxy is not in the path. The
 * bug this guards (job-condition and interactive calling `ctx.tools` without
 * declaring it) shipped exactly that way and was found only by booting a real
 * instance.
 *
 * Optional services stay out of `inject`; they are read with `ctx.get(name)`,
 * which returns undefined instead of throwing, so those lookups are ignored
 * here.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PLUGINS = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "plugins");
const WORKSPACE_PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Extracted workspace Cordis plugins mounted by `agent.cordis.yml`. */
const EXTRACTED_PLUGINS = [
  {
    label: "dsh-code-structure/index.ts",
    path: join(WORKSPACE_PACKAGES, "tools", "code-structure", "src", "index.ts"),
  },
  {
    label: "dsh-shell-policy/admission.ts",
    path: join(WORKSPACE_PACKAGES, "tools", "shell-policy", "src", "admission.ts"),
  },
  {
    label: "dsh-web-search/tool/index.ts",
    path: join(WORKSPACE_PACKAGES, "web", "search", "src", "tool", "index.ts"),
  },
  {
    label: "dsh-session-micro-compact/index.ts",
    path: join(WORKSPACE_PACKAGES, "session", "micro-compact", "src", "index.ts"),
  },
  {
    label: "dsh-observation-pack/index.ts",
    path: join(WORKSPACE_PACKAGES, "harness", "observation-pack", "src", "index.ts"),
  },
  {
    label: "dsh-kagari-skills/index.ts",
    path: join(WORKSPACE_PACKAGES, "harness", "skills", "src", "index.ts"),
  },
  {
    label: "dsh-quality-gate/index.ts",
    path: join(WORKSPACE_PACKAGES, "harness", "quality-gate", "src", "index.ts"),
  },
  {
    label: "dsh-quality-gate/dirty-edit.ts",
    path: join(WORKSPACE_PACKAGES, "harness", "quality-gate", "src", "dirty-edit.ts"),
  },
  {
    label: "dsh-quality-gate/blind-verifier.ts",
    path: join(WORKSPACE_PACKAGES, "harness", "quality-gate", "src", "blind-verifier.ts"),
  },
  {
    label: "dsh-quality-gate/exit-guard.ts",
    path: join(WORKSPACE_PACKAGES, "harness", "quality-gate", "src", "exit-guard.ts"),
  },
];

/** Context members that are not services and need no declaration. */
const CONTEXT_MEMBERS = new Set([
  "on",
  "waterfall",
  "emit",
  "get",
  "extend",
  "plugin",
  "inject",
  "effect",
  "scope",
  "isolate",
  "fiber",
  "reflect",
  "logger",
  "runtime",
  "loader",
  "root",
  "registry",
  "set",
  "provide",
]);

/** Service names a plugin body reads as `ctx.<name>` (comments stripped). */
function usedServices(source) {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const used = new Set();
  for (const match of stripped.matchAll(/\bctx\.([a-zA-Z][a-zA-Z0-9_]*)/g)) {
    if (!CONTEXT_MEMBERS.has(match[1])) used.add(match[1]);
  }
  return used;
}

/** Service names a plugin declares in `export const inject = [...]`. */
function declaredServices(source) {
  const match = /export const inject = \[([^\]]*)\]/.exec(source);
  if (match === null) return new Set();
  return new Set([...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]));
}

test("every plugin declares each service it reads from ctx", () => {
  const problems = [];
  for (const entry of readdirSync(PLUGINS, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "lib") continue;
    const dir = join(PLUGINS, entry.name);
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".ts")) continue;
      const source = readFileSync(join(dir, file), "utf8");
      if (!/export\s+(?:async\s+)?function\s+apply\b/.test(source)) continue;
      const declared = declaredServices(source);
      const missing = [...usedServices(source)]
        .filter((name) => !declared.has(name))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (missing.length > 0) problems.push(`${entry.name}/${file}: ${missing.join(", ")}`);
    }
  }
  for (const { label, path } of EXTRACTED_PLUGINS) {
    const source = readFileSync(path, "utf8");
    assert.ok(
      /export\s+(?:async\s+)?function\s+apply\b/.test(source),
      `${label} must export apply()`,
    );
    const declared = declaredServices(source);
    const missing = [...usedServices(source)]
      .filter((name) => !declared.has(name))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (missing.length > 0) problems.push(`${label}: ${missing.join(", ")}`);
  }
  assert.deepEqual(
    problems,
    [],
    `undeclared ctx services (add them to inject, or read them with ctx.get):\n${problems.join("\n")}`,
  );
});
