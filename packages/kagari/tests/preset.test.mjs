import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { loadPreset, loadPresets } from "../lib/preset.js";

function findRow(rows, id) {
  for (const row of rows) {
    if (row.id === id) return row;
    if (Array.isArray(row.config)) {
      const nested = findRow(row.config, id);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

test("loads the kagari preset definition with official primitives and ablation-proven plugins", () => {
  const preset = loadPreset();
  assert.equal(preset.id, "kagari");
  assert.equal(preset.name, "篝火模式");
  assert.equal(preset.order, 12);
  assert.ok(preset.plugins.length > 15);

  const persona = findRow(preset.plugins, "persona");
  assert.ok(persona, "persona row is required");
  assert.match(persona.config.prefix, /kagari/);
  assert.ok(
    Buffer.byteLength(persona.config.prefix) <= 600,
    `base persona.prefix grew to ${Buffer.byteLength(persona.config.prefix)} bytes (anti-rot cap 600 B)`,
  );

  // Official DSH primitives mounted directly (never forked).
  assert.equal(findRow(preset.plugins, "tool-bash")?.name, "@deepseek-ai/dsh-tool-bash");
  assert.equal(findRow(preset.plugins, "tool-bash")?.disabled, process.platform === "win32");
  assert.equal(findRow(preset.plugins, "tool-jobs")?.name, "@deepseek-ai/dsh-tool-jobs");
  assert.equal(findRow(preset.plugins, "tool-subagent")?.name, "@deepseek-ai/dsh-tool-subagent");
  assert.equal(
    findRow(preset.plugins, "tool-subagent-control")?.name,
    "@deepseek-ai/dsh-tool-subagent-control",
  );
  assert.equal(findRow(preset.plugins, "tool-schedule")?.name, "@deepseek-ai/dsh-tool-schedule");
  assert.equal(findRow(preset.plugins, "present")?.name, "@deepseek-ai/dsh-tool-present");

  // Ablation-proven structural guards & handoff stack.
  assert.equal(findRow(preset.plugins, "kagari-constitution")?.config.proactiveGoal, false);
  assert.equal(findRow(preset.plugins, "kagari-exit-guard")?.config.guardJobs, false);
  assert.equal(findRow(preset.plugins, "kagari-dirty-edit-guard")?.config.enabled, true);
  assert.equal(findRow(preset.plugins, "kagari-blind-verifier")?.config.enabled, true);
  assert.equal(
    findRow(preset.plugins, "kagari-blind-verifier")?.config.triggerMode,
    "goal-exit-or-code-changes",
  );
  assert.equal(findRow(preset.plugins, "kagari-blind-verifier")?.config.model, "deepseek-flash");
  assert.equal(findRow(preset.plugins, "kagari-blind-verifier")?.config.auditTextOnlyTurns, false);
  assert.equal(findRow(preset.plugins, "kagari-handoff")?.config.targetCeilingTokens, 600000);
  assert.equal(findRow(preset.plugins, "kagari-handoff")?.config.retainRecentTokens, 160000);
  assert.equal(findRow(preset.plugins, "kagari-handoff")?.config.cachePriority, true);
  assert.equal(findRow(preset.plugins, "kagari-handoff")?.config.unboundedOutput, true);
  assert.equal(findRow(preset.plugins, "kagari-observation-pack")?.config.thresholdBytes, 24576);
  assert.equal(findRow(preset.plugins, "kagari-observation-pack")?.config.fullSends, 6);

  // Goal domain belongs to host-plane dsh-better-goal.
  const ids = preset.plugins.map((row) => row.id);
  assert.equal(ids.includes("command-goal"), false);
  assert.equal(ids.includes("tool-goal"), false);
  assert.equal(ids.includes("kagari-code-structure"), false);

  const planning = findRow(preset.plugins, "planning");
  assert.ok(planning);
  assert.equal(planning.name, "cordis:group");
  assert.deepEqual(planning.isolate, { planMode: true });
  assert.equal(planning.config.length, 1);

  const text = JSON.stringify(preset);
  assert.doesNotMatch(text, /\{\{cwd\}\}/);
  assert.doesNotMatch(text, /nolanho-harness/);
  assert.doesNotMatch(text, /\bmagpie\b/);
  assert.doesNotMatch(text, /\/root\/code/);
});

test("enforces docs/HARNESS_DESIGN.md restraint invariants across all kagari & worker presets", () => {
  const presets = loadPresets();
  assert.deepEqual(
    presets.map((p) => p.id),
    ["kagari", "kagari-ptc", "kagari-worker-ptc", "kagari-worker"],
    "RL preset belongs exclusively in dsh-headless-rl",
  );

  const BANNED_IDS = new Set([
    "kagari-bash",
    "kagari-jobs",
    "kagari-interactive",
    "kagari-shell-adopt",
    "kagari-plan",
    "kagari-worklog-guard",
    "kagari-thrash-guard",
    "kagari-goal-prompt",
    "kagari-goal-review",
    "kagari-tool-gate",
    "kagari-tool-defer",
    "tool-gate",
    "deferred-tools",
    "skill-index",
    "workflow-ptc",
    "tool-workflow",
    "tool-ralph",
    "kagari-action-fusion",
    "kagari-evidence-reducer",
    "kagari-economic-compact",
    "kagari-hybrid-ptc",
    "kagari-code-structure",
    "dsh-better-compact-engine",
    "tool-result-pruner",
  ]);

  const walk = (rows, visit) => {
    for (const row of rows) {
      visit(row);
      if (Array.isArray(row.config)) walk(row.config, visit);
    }
  };

  for (const preset of presets) {
    const isolatedGroups = [];
    walk(preset.plugins, (row) => {
      assert.equal(
        BANNED_IDS.has(row.id),
        false,
        `${preset.id} must not mount retired/proven-harmful row "${row.id}"`,
      );
      if (row.isolate !== undefined) {
        isolatedGroups.push({ id: row.id, isolate: row.isolate });
      }
    });
    assert.deepEqual(isolatedGroups, [
      { id: "planning", isolate: { planMode: true } },
      { id: "compaction", isolate: { compaction: true, toolResultPruner: true } },
    ]);
  }
});

test("resolves every local plugin entry to an existing compiled file", () => {
  const preset = loadPreset();
  const local = [];
  const walk = (rows) => {
    for (const row of rows) {
      if (typeof row.name === "string" && row.name.startsWith("file://")) local.push(row.name);
      if (Array.isArray(row.config)) walk(row.config);
    }
  };
  walk(preset.plugins);
  assert.equal(new Set(local).size, local.length, "a plugin row is listed twice");
  for (const url of local) assert.ok(existsSync(fileURLToPath(url)), url);
  for (const suffix of [
    "/plugins/constitution/index.js",
    "/packages/harness/skills/lib/index.js",
    "/packages/tools/shell-policy/lib/admission.js",
    "/packages/harness/quality-gate/lib/exit-guard.js",
    "/packages/harness/quality-gate/lib/dirty-edit.js",
    "/packages/harness/quality-gate/lib/blind-verifier.js",
    "/packages/harness/handoff/lib/index.js",
    "/packages/harness/observation-pack/lib/index.js",
  ]) {
    assert.ok(
      local.some((url) => url.endsWith(suffix)),
      `missing resolved preset plugin ${suffix}`,
    );
  }
});

test("evaluates !!js scalars in the preset source", () => {
  const preset = loadPreset();
  const disabled = [];
  const walk = (rows) => {
    for (const row of rows) {
      if (typeof row.disabled === "boolean") disabled.push(row.disabled);
      if (Array.isArray(row.config)) walk(row.config);
    }
  };
  walk(preset.plugins);
  assert.ok(disabled.length > 0, "platform-conditional rows should become booleans");
  assert.ok(disabled.every((value) => typeof value === "boolean"));
});

test("kagari-ptc and kagari-worker-ptc swap to tool-registry-ptc and disable static kagari-constitution", () => {
  const [base, variant, workerPtc, workerNative] = loadPresets();
  assert.equal(base.id, "kagari");
  assert.equal(variant.id, "kagari-ptc");
  assert.equal(workerPtc.id, "kagari-worker-ptc");
  assert.equal(workerNative.id, "kagari-worker");
  assert.notEqual(variant.order, base.order);

  assert.equal(findRow(base.plugins, "kagari-constitution")?.disabled, undefined);
  assert.equal(findRow(variant.plugins, "kagari-constitution")?.disabled, true);
  assert.equal(findRow(workerPtc.plugins, "kagari-constitution")?.disabled, true);
  assert.equal(findRow(workerNative.plugins, "kagari-constitution")?.disabled, true);
  assert.equal(findRow(base.plugins, "tool-registry-ptc"), undefined);
  assert.equal(findRow(workerNative.plugins, "tool-registry-ptc"), undefined);
  assert.equal(
    findRow(variant.plugins, "tool-registry-ptc")?.name,
    "@deepseek-ai/dsh-tool-registry-ptc",
  );
  assert.equal(
    findRow(workerPtc.plugins, "tool-registry-ptc")?.name,
    "@deepseek-ai/dsh-tool-registry-ptc",
  );
  assert.deepEqual(findRow(workerPtc.plugins, "kagari-skills")?.config?.exclude, ["delivery"]);
  assert.doesNotMatch(findRow(workerPtc.plugins, "persona")?.config?.prefix, /24\/7/);
  // Structural guards remain active in Standard, PTC, and Supermesh Worker presets.
  for (const preset of [variant, workerPtc, workerNative]) {
    for (const id of [
      "kagari-dirty-edit-guard",
      "kagari-blind-verifier",
      "kagari-handoff",
      "kagari-observation-pack",
    ]) {
      assert.ok(findRow(preset.plugins, id), `${preset.id} must keep ${id}`);
    }
  }
});

test("hands the goal domain to dsh-better-goal and keeps 64 KiB spill ceiling", () => {
  const patch = parse(readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8"));
  const disabled = patch.filter((row) => row.disabled === true).map((row) => row.id);
  for (const id of ["goal", "goal-round-driver", "command-goal", "tool-goal", "ui-goal"]) {
    assert.ok(disabled.includes(id), `the native goal row ${id} must stay disabled`);
  }
  const spill = patch.find((row) => row.id === "spill-policy");
  assert.equal(spill?.config?.maxInlineTokens, 16000);

  const inserted = patch.flatMap((row) => row.insert ?? []);
  const goal = inserted.find((row) => row.id === "dsh-better-goal");
  assert.equal(goal?.name, "dsh-better-goal");
  assert.equal(goal?.config?.roundLimitMode, "fixed");
  assert.equal(goal?.config?.roundLimit, 1024);
});

test("applyDeploymentConfig recurses into cordis:group rows and forwards all configurable plugins across all presets", () => {
  const presets = loadPresets({
    persona: { appendPrefix: "Keep changes surgical." },
    admission: { blockDetachedProcess: true },
    exitGuard: { guardJobs: true, maxWaitMs: 600_000 },
    dirtyEditGuard: { maxNudges: 1 },
    blindVerifier: { triggerMode: "code-changes", provider: "alt", model: "critic-1" },
    handoff: { targetCeilingTokens: 400_000, unboundedOutput: false },
    observationPack: { thresholdBytes: 32_768, fullSends: 8 },
    webSearch: { maxResults: 5 },
    plugins: { "kagari-exit-guard": { enabled: false } },
  });

  for (const preset of presets) {
    assert.match(findRow(preset.plugins, "persona").config.prefix, /Keep changes surgical\./);
    assert.equal(findRow(preset.plugins, "kagari-admission").config.blockDetachedProcess, true);
    assert.equal(findRow(preset.plugins, "kagari-exit-guard").config.guardJobs, true);
    assert.equal(findRow(preset.plugins, "kagari-exit-guard").config.enabled, false);
    assert.equal(findRow(preset.plugins, "kagari-dirty-edit-guard").config.maxNudges, 1);
    assert.equal(
      findRow(preset.plugins, "kagari-blind-verifier").config.triggerMode,
      "code-changes",
    );
    assert.equal(findRow(preset.plugins, "kagari-blind-verifier").config.provider, "alt");
    assert.equal(findRow(preset.plugins, "kagari-blind-verifier").config.model, "critic-1");
    assert.equal(findRow(preset.plugins, "kagari-handoff").config.targetCeilingTokens, 400_000);
    assert.equal(findRow(preset.plugins, "kagari-handoff").config.unboundedOutput, false);
    assert.equal(findRow(preset.plugins, "kagari-observation-pack").config.thresholdBytes, 32_768);
    assert.equal(findRow(preset.plugins, "kagari-observation-pack").config.fullSends, 8);
    assert.equal(findRow(preset.plugins, "kagari-web-search").config.maxResults, 5);
  }
});
