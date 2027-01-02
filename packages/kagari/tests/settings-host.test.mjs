import assert from "node:assert/strict";
import test from "node:test";
import { Config, apply, unwrapVolatile } from "../lib/index.js";

const VOLATILE_WRITE_SYMBOL = Symbol.for("cosmokit.volatile.write");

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

function makeVolatile(initial) {
  let current = initial;
  const handle = {
    get: () => current,
    [VOLATILE_WRITE_SYMBOL]: (next) => {
      current = next;
    },
  };
  return {
    handle,
    set(next) {
      current = next;
    },
  };
}

test("Config schema validates defaults, marks only leaves volatile, and preserves unknown YAML keys", () => {
  const resolved = Config({
    persona: { appendPrefix: "Keep diffs minimal." },
    plugins: { "kagari-exit-guard": { maxWaitMs: 600_000 } },
  });

  // Enclosing objects must NOT be volatile so SettingsForms.write() preserves sibling YAML keys.
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.constitution, false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.exitGuard, false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.dirtyEditGuard, false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.blindVerifier, false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.handoff, false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.observationPack, false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.webSearch, false);

  // Every UI-editable leaf carries a volatile handle with expected defaults.
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.constitution.proactiveGoal, true);
  assert.equal(resolved.constitution.proactiveGoal.get(), false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.exitGuard.enabled, true);
  assert.equal(resolved.exitGuard.enabled.get(), true);
  assert.equal(resolved.exitGuard.guardJobs.get(), false);
  assert.equal(resolved.exitGuard.maxWaitMs.get(), 1_800_000);
  assert.equal(resolved.dirtyEditGuard.enabled.get(), true);
  assert.equal(resolved.dirtyEditGuard.maxNudges.get(), 2);
  assert.equal(resolved.blindVerifier.enabled.get(), true);
  assert.equal(resolved.blindVerifier.triggerMode.get(), "goal-exit-or-code-changes");
  assert.equal(resolved.blindVerifier.auditGoalPause.get(), false);
  assert.equal(resolved.blindVerifier.auditTextOnlyTurns.get(), false);
  assert.equal(resolved.blindVerifier.maxSteps.get(), 10);
  assert.equal(resolved.blindVerifier.maxReviews.get(), 2);
  assert.equal(resolved.blindVerifier.provider.get(), "");
  assert.equal(resolved.blindVerifier.model.get(), "deepseek-flash");
  assert.equal(resolved.handoff.targetCeilingTokens.get(), 600_000);
  assert.equal(resolved.handoff.retainRecentTokens.get(), 160_000);
  assert.equal(resolved.handoff.cachePriority.get(), true);
  assert.equal(resolved.handoff.unboundedOutput.get(), true);
  assert.equal(resolved.observationPack.enabled.get(), true);
  assert.equal(resolved.observationPack.thresholdBytes.get(), 24_576);
  assert.equal(resolved.observationPack.fullSends.get(), 6);
  assert.equal(resolved.webSearch.maxResults.get(), 10);
  assert.equal(resolved.webSearch.timeoutMs.get(), 60_000);

  // Unknown YAML-only keys survive both Config() and unwrapVolatile().
  const plain = unwrapVolatile(resolved);
  assert.deepEqual(plain.persona, { appendPrefix: "Keep diffs minimal." });
  assert.deepEqual(plain.plugins, { "kagari-exit-guard": { maxWaitMs: 600_000 } });
});

test("Config schema enforces numeric min, max, and step bounds", () => {
  assert.throws(() => Config({ exitGuard: { maxWaitMs: 1_000 } }));
  assert.throws(() => Config({ dirtyEditGuard: { maxNudges: 6 } }));
  assert.throws(() => Config({ blindVerifier: { maxSteps: 0 } }));
  assert.throws(() => Config({ blindVerifier: { maxReviews: 9 } }));
  assert.throws(() => Config({ handoff: { targetCeilingTokens: 10_000 } }));
  assert.throws(() => Config({ observationPack: { thresholdBytes: 1_000 } }));
  assert.throws(() => Config({ observationPack: { fullSends: 0 } }));
  assert.throws(() => Config({ webSearch: { maxResults: 26 } }));
  assert.throws(() => Config({ webSearch: { timeoutMs: 4_000 } }));

  const valid = Config({
    exitGuard: { guardJobs: true, maxWaitMs: 600_000 },
    dirtyEditGuard: { maxNudges: 3 },
    blindVerifier: { triggerMode: "code-changes", maxSteps: 12, provider: "p", model: "m" },
    handoff: {
      targetCeilingTokens: 500_000,
      retainRecentTokens: 120_000,
      cachePriority: false,
      unboundedOutput: false,
    },
    observationPack: { thresholdBytes: 32_768, fullSends: 8 },
    webSearch: { maxResults: 20, timeoutMs: 90_000 },
  });
  assert.equal(valid.exitGuard.guardJobs.get(), true);
  assert.equal(valid.dirtyEditGuard.maxNudges.get(), 3);
  assert.equal(valid.blindVerifier.triggerMode.get(), "code-changes");
  assert.equal(valid.handoff.targetCeilingTokens.get(), 500_000);
  assert.equal(valid.observationPack.thresholdBytes.get(), 32_768);
  assert.equal(valid.webSearch.maxResults.get(), 20);
});

test("unwrapVolatile unwraps plain { get } test handles while passing ordinary objects untouched", () => {
  const plain = unwrapVolatile({
    blindVerifier: {
      maxSteps: { get: () => 8 },
      provider: { get: () => undefined },
    },
    plainFlag: true,
    keepObjWithExtraKeys: { get: () => "ignored", other: 123 },
  });
  assert.deepEqual(plain.blindVerifier, { maxSteps: 8 });
  assert.equal(plain.plainFlag, true);
  assert.equal(plain.keepObjWithExtraKeys.other, 123);
});

test("apply suppresses auto-generated settings and hot-reloads presets on loader/volatile-update", async () => {
  const fiber = { uid: "kagari-fiber-1" };
  const settingsCalls = [];
  const activePresets = new Map();
  const listeners = new Map();
  const effectCleanups = [];

  const guardJobs = makeVolatile(false);
  const maxSteps = makeVolatile(10);
  const thresholdBytes = makeVolatile(24_576);
  const maxResults = makeVolatile(10);

  const config = {
    exitGuard: { guardJobs: guardJobs.handle },
    blindVerifier: { maxSteps: maxSteps.handle },
    observationPack: { thresholdBytes: thresholdBytes.handle },
    webSearch: { maxResults: maxResults.handle },
  };

  const ctx = {
    fiber,
    agentPresets: {
      async register(definition) {
        if (activePresets.has(definition.id)) {
          throw new Error(`Duplicate agent preset: ${definition.id}`);
        }
        activePresets.set(definition.id, definition);
        return async () => {
          activePresets.delete(definition.id);
        };
      },
    },
    inject(deps, cb) {
      if (deps.includes("settings")) {
        cb({
          settings: {
            configure(opts, owner) {
              settingsCalls.push({ opts, owner });
              return () => {};
            },
          },
          effect(run) {
            const cleanup = run();
            if (typeof cleanup === "function") effectCleanups.push(cleanup);
            return () => {};
          },
        });
      }
      return () => {};
    },
    effect(run) {
      const cleanup = run();
      if (typeof cleanup === "function") effectCleanups.push(cleanup);
      return () => {};
    },
    on(event, listener) {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
  };

  await apply(ctx, config);
  assert.deepEqual(settingsCalls, [{ opts: { auto: false }, owner: fiber }]);
  assert.deepEqual(
    [...activePresets.keys()].sort((a, b) => a.localeCompare(b)),
    ["kagari", "kagari-ptc", "kagari-worker", "kagari-worker-ptc"],
  );
  assert.equal(
    findRow(activePresets.get("kagari").plugins, "kagari-exit-guard").config.guardJobs,
    false,
  );
  assert.equal(
    findRow(activePresets.get("kagari").plugins, "kagari-blind-verifier").config.maxSteps,
    10,
  );

  // Hot-reload on loader/volatile-update.
  guardJobs.set(true);
  maxSteps.set(14);
  thresholdBytes.set(32_768);
  maxResults.set(15);
  listeners.get("loader/volatile-update")();
  await new Promise((r) => setTimeout(r, 20));

  for (const id of ["kagari", "kagari-ptc", "kagari-worker", "kagari-worker-ptc"]) {
    assert.equal(
      findRow(activePresets.get(id).plugins, "kagari-exit-guard").config.guardJobs,
      true,
    );
    assert.equal(
      findRow(activePresets.get(id).plugins, "kagari-blind-verifier").config.maxSteps,
      14,
    );
    assert.equal(
      findRow(activePresets.get(id).plugins, "kagari-observation-pack").config.thresholdBytes,
      32_768,
    );
    assert.equal(findRow(activePresets.get(id).plugins, "kagari-web-search").config.maxResults, 15);
  }

  for (const cleanup of effectCleanups) await cleanup();
  assert.equal(activePresets.size, 0);
});

test("hot-reload rolls back to previous presets when a registration fails", async () => {
  const activePresets = new Map();
  const listeners = new Map();
  let failPtc = false;
  const maxResults = makeVolatile(10);

  const ctx = {
    logger: { warn() {} },
    agentPresets: {
      async register(definition) {
        if (failPtc && definition.id === "kagari-ptc") {
          failPtc = false;
          throw new Error("ptc registration failed");
        }
        activePresets.set(definition.id, definition);
        return async () => {
          activePresets.delete(definition.id);
        };
      },
    },
    effect(run) {
      run();
      return () => {};
    },
    on(event, listener) {
      listeners.set(event, listener);
      return () => {};
    },
  };

  await apply(ctx, { webSearch: { maxResults: maxResults.handle } });
  assert.equal(
    findRow(activePresets.get("kagari").plugins, "kagari-web-search").config.maxResults,
    10,
  );

  failPtc = true;
  maxResults.set(20);
  listeners.get("loader/volatile-update")();
  await new Promise((r) => setTimeout(r, 20));

  // Rolled back to previous generation (10).
  assert.equal(
    findRow(activePresets.get("kagari").plugins, "kagari-web-search").config.maxResults,
    10,
  );
  assert.ok(activePresets.has("kagari-ptc"));
});
