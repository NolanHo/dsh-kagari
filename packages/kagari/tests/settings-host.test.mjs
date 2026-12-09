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
    bash: { interpreters: { python: "/opt/venv/bin/python" } },
    watchdog: { job: { quietMs: 90_000 } },
    plugins: { "kagari-jobs": { maxConsecutiveWakes: 4 } },
    spawn: {
      roles: { researcher: { cwd: "/srv/code" } },
      modelRoutes: { "group/strong": { provider: "gw", reasoningEffort: "high" } },
      modelHarnessDefaults: { "gpt-": "agentport:codex" },
    },
  });

  // Enclosing objects must NOT be volatile so SettingsForms.write() preserves sibling YAML keys.
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.spawn, false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.spawn.delegation, false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.turnGuard, false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.thrashGuard, false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.webSearch, false);
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.microCompact, false);

  // Every UI-editable leaf carries a volatile handle with expected defaults.
  assert.equal(VOLATILE_WRITE_SYMBOL in resolved.spawn.delegation.waitByDefault, true);
  assert.equal(resolved.spawn.delegation.waitByDefault.get(), true);
  assert.equal(resolved.spawn.maxDepth.get(), 3);
  assert.equal(resolved.spawn.allowNative.get(), true);
  assert.equal(resolved.spawn.defaultProvider.get(), undefined);
  assert.equal(resolved.spawn.defaultModel.get(), undefined);
  assert.equal(resolved.spawn.defaultReasoningEffort.get(), undefined);
  assert.equal(resolved.turnGuard.enabled.get(), true);
  assert.equal(resolved.turnGuard.verifyEdits.get(), true);
  assert.equal(resolved.turnGuard.graceMs.get(), 10_000);
  assert.equal(resolved.thrashGuard.escalationRole.get(), "consult");
  assert.equal(resolved.thrashGuard.escalationModel.get(), undefined);
  assert.equal(resolved.webSearch.maxResults.get(), 10);
  assert.equal(resolved.webSearch.timeoutMs.get(), 60_000);
  assert.equal(resolved.microCompact.keepRecentSteps.get(), 6);
  assert.equal(resolved.microCompact.idleMicroCompactMs.get(), 0);

  // Unknown YAML-only keys survive both Config() and unwrapVolatile().
  const plain = unwrapVolatile(resolved);
  assert.deepEqual(plain.persona, { appendPrefix: "Keep diffs minimal." });
  assert.deepEqual(plain.bash, { interpreters: { python: "/opt/venv/bin/python" } });
  assert.deepEqual(plain.watchdog, { job: { quietMs: 90_000 } });
  assert.deepEqual(plain.plugins, { "kagari-jobs": { maxConsecutiveWakes: 4 } });
  assert.deepEqual(plain.spawn.roles, { researcher: { cwd: "/srv/code" } });
  assert.deepEqual(plain.spawn.modelRoutes, {
    "group/strong": { provider: "gw", reasoningEffort: "high" },
  });
  assert.deepEqual(plain.spawn.modelHarnessDefaults, { "gpt-": "agentport:codex" });
  assert.equal("defaultProvider" in plain.spawn, false, "undefined leaves are omitted");
  assert.equal("escalationModel" in plain.thrashGuard, false, "undefined leaves are omitted");
});

test("Config schema enforces numeric min, max, and step bounds", () => {
  assert.throws(() => Config({ spawn: { maxDepth: 0 } }));
  assert.throws(() => Config({ spawn: { maxDepth: 7 } }));
  assert.throws(() => Config({ turnGuard: { graceMs: 1500 } }));
  assert.throws(() => Config({ turnGuard: { graceMs: 121_000 } }));
  assert.throws(() => Config({ webSearch: { maxResults: 26 } }));
  assert.throws(() => Config({ webSearch: { timeoutMs: 4_000 } }));
  assert.throws(() => Config({ microCompact: { keepRecentSteps: 0 } }));
  assert.throws(() => Config({ microCompact: { idleMicroCompactMs: 500 } }));

  const valid = Config({
    spawn: { maxDepth: 5 },
    turnGuard: { graceMs: 25_000 },
    webSearch: { maxResults: 20, timeoutMs: 90_000 },
    microCompact: { keepRecentSteps: 12, idleMicroCompactMs: 300_000 },
  });
  assert.equal(valid.spawn.maxDepth.get(), 5);
  assert.equal(valid.turnGuard.graceMs.get(), 25_000);
  assert.equal(valid.webSearch.maxResults.get(), 20);
  assert.equal(valid.webSearch.timeoutMs.get(), 90_000);
  assert.equal(valid.microCompact.keepRecentSteps.get(), 12);
  assert.equal(valid.microCompact.idleMicroCompactMs.get(), 300_000);
});

test("unwrapVolatile unwraps plain { get } test handles while passing ordinary objects untouched", () => {
  const plain = unwrapVolatile({
    spawn: {
      maxDepth: { get: () => 4 },
      defaultProvider: { get: () => undefined },
      delegation: { waitByDefault: { get: () => false } },
      providerPreference: ["agentport", "native"],
    },
    plainFlag: true,
    keepObjWithExtraKeys: { get: () => "ignored", other: 123 },
  });
  assert.deepEqual(plain.spawn, {
    maxDepth: 4,
    delegation: { waitByDefault: false },
    providerPreference: ["agentport", "native"],
  });
  assert.equal(plain.plainFlag, true);
  assert.equal(plain.keepObjWithExtraKeys.other, 123);
  assert.equal(typeof plain.keepObjWithExtraKeys.get, "function");
});

test("apply suppresses auto-generated settings, normalizes blank strings, and hot-reloads on loader/volatile-update", async () => {
  const fiber = { uid: "kagari-fiber-1" };
  const settingsCalls = [];
  let settingsDisposed = 0;
  const activePresets = new Map();
  const registrationLog = [];
  const listeners = new Map();
  const effectCleanups = [];

  const waitByDefault = makeVolatile(true);
  const maxDepth = makeVolatile(3);
  const defaultProvider = makeVolatile("");
  const defaultModel = makeVolatile("   ");
  const defaultReasoningEffort = makeVolatile("");
  const graceMs = makeVolatile(10_000);
  const escalationRole = makeVolatile("");
  const escalationModel = makeVolatile("");
  const maxResults = makeVolatile(10);
  const keepRecentSteps = makeVolatile(6);

  const config = {
    spawn: {
      delegation: { waitByDefault: waitByDefault.handle },
      maxDepth: maxDepth.handle,
      defaultProvider: defaultProvider.handle,
      defaultModel: defaultModel.handle,
      defaultReasoningEffort: defaultReasoningEffort.handle,
    },
    turnGuard: { graceMs: graceMs.handle },
    thrashGuard: {
      escalationRole: escalationRole.handle,
      escalationModel: escalationModel.handle,
    },
    webSearch: { maxResults: maxResults.handle },
    microCompact: { keepRecentSteps: keepRecentSteps.handle },
  };

  const ctx = {
    fiber,
    agentPresets: {
      async register(definition) {
        if (activePresets.has(definition.id)) {
          throw new Error(`Duplicate agent preset: ${definition.id}`);
        }
        activePresets.set(definition.id, definition);
        registrationLog.push(`register:${definition.id}`);
        return async () => {
          activePresets.delete(definition.id);
          registrationLog.push(`unregister:${definition.id}`);
        };
      },
    },
    effect(run) {
      const cleanup = run();
      if (typeof cleanup === "function") effectCleanups.push(cleanup);
      return () => {};
    },
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((entry) => entry !== listener),
        );
      };
    },
    inject(deps, callback) {
      if (deps.includes("settings")) {
        const child = {
          settings: {
            configure(presentation, owner) {
              settingsCalls.push({ presentation, owner });
              return () => {
                settingsDisposed += 1;
              };
            },
          },
          effect(run) {
            const cleanup = run();
            if (typeof cleanup === "function") effectCleanups.push(cleanup);
            return () => {};
          },
        };
        callback(child);
      }
    },
  };

  await apply(ctx, config);

  // Auto-generated settings page suppressed with owning fiber.
  assert.deepEqual(settingsCalls, [{ presentation: { auto: false }, owner: fiber }]);

  // Initial registration preserves inheritance for blank optional strings,
  // while keeping thrashGuard.escalationRole === "" intact.
  const initialBase = activePresets.get("kagari");
  assert.ok(initialBase, "kagari preset registered");
  assert.ok(activePresets.get("kagari-ptc"), "kagari-ptc preset registered");
  const initialSpawn = findRow(initialBase.plugins, "kagari-spawn");
  assert.equal(initialSpawn.config.defaultProvider, undefined);
  assert.equal(initialSpawn.config.defaultModel, undefined);
  assert.equal(initialSpawn.config.defaultReasoningEffort, undefined);
  assert.equal(initialSpawn.config.delegation.waitByDefault, true);
  assert.equal(initialSpawn.config.maxDepth, 3);
  const initialThrash = findRow(initialBase.plugins, "kagari-thrash-guard");
  assert.equal(initialThrash.config.escalationRole, "");
  assert.equal(initialThrash.config.escalationModel, undefined);

  // Mutate volatile refs and fire two rapid loader/volatile-update events to verify
  // serialization and clean unregister -> re-register without duplicate ID errors.
  waitByDefault.set(false);
  maxDepth.set(5);
  defaultProvider.set("deepseek-official");
  defaultModel.set("deepseek-chat");
  graceMs.set(20_000);
  escalationRole.set("consult");
  escalationModel.set("strong-model");
  maxResults.set(18);
  keepRecentSteps.set(12);

  const volatileListeners = listeners.get("loader/volatile-update") ?? [];
  assert.equal(volatileListeners.length, 1);
  volatileListeners[0]([["spawn", "maxDepth"]]);
  volatileListeners[0]([["webSearch", "maxResults"]]);
  await new Promise((resolve) => setTimeout(resolve, 25));

  const reloadedBase = activePresets.get("kagari");
  const reloadedSpawn = findRow(reloadedBase.plugins, "kagari-spawn");
  assert.equal(reloadedSpawn.config.delegation.waitByDefault, false);
  assert.equal(reloadedSpawn.config.maxDepth, 5);
  assert.equal(reloadedSpawn.config.defaultProvider, "deepseek-official");
  assert.equal(reloadedSpawn.config.defaultModel, "deepseek-chat");
  assert.equal(findRow(reloadedBase.plugins, "kagari-turn-guard").config.graceMs, 20_000);
  assert.equal(
    findRow(reloadedBase.plugins, "kagari-thrash-guard").config.escalationRole,
    "consult",
  );
  assert.equal(
    findRow(reloadedBase.plugins, "kagari-thrash-guard").config.escalationModel,
    "strong-model",
  );
  assert.equal(findRow(reloadedBase.plugins, "kagari-web-search").config.maxResults, 18);
  assert.equal(findRow(reloadedBase.plugins, "tool-result-pruner").config.keepRecentSteps, 12);

  // Disposing effects unregisters presets, detaches volatile listener, and disposes settings policy.
  for (const cleanup of effectCleanups) {
    await cleanup();
  }
  assert.equal(activePresets.size, 0, "all presets unregistered on dispose");
  assert.equal(settingsDisposed, 1, "settings.configure disposer invoked");
  assert.equal((listeners.get("loader/volatile-update") ?? []).length, 0);

  // Even a stray late event after dispose cannot re-register presets.
  const registrationsBefore = registrationLog.length;
  volatileListeners[0]([["spawn", "maxDepth"]]);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(registrationLog.length, registrationsBefore);
  assert.equal(activePresets.size, 0);
});

test("disposeActive settles all preset unregisters even when the first throws", async () => {
  const unregistered = [];
  const effectCleanups = [];
  const ctx = {
    agentPresets: {
      async register(definition) {
        return async () => {
          unregistered.push(definition.id);
          if (definition.id === "kagari") {
            throw new Error("simulated unregister failure");
          }
        };
      },
    },
    effect(run) {
      const cleanup = run();
      if (typeof cleanup === "function") effectCleanups.push(cleanup);
      return () => {};
    },
  };

  await apply(ctx, {});
  await assert.rejects(async () => {
    for (const cleanup of effectCleanups) await cleanup();
  }, /simulated unregister failure/);
  assert.deepEqual(unregistered, ["kagari", "kagari-ptc"]);
});
