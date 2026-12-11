import Schema from "@deepseek-ai/schemastery";
import type { KagariContext, MaybeAsyncDisposer } from "./types/dsh.ts";
import { loadPresets, type KagariDeploymentConfig, type PresetDefinition } from "./preset.ts";
import { installTurnTimesRoute } from "./turn-times-route.ts";

/** Bundle row id; also the preset's stable agent-preset id. */
export const name = "kagari";

/** The preset registry must be mounted before this row can register. */
export const inject = ["agentPresets"] as const;

/**
 * Live-editable Web Settings schema for the `id: kagari` profile row.
 *
 * Every UI-editable leaf carries `.volatile()` (never on an enclosing object) so
 * `SettingsForms.write()` preserves all YAML-only keys (`persona`, `bash`,
 * `watchdog`, `plugins`, `spawn.roles`, `spawn.modelRoutes`,
 * `spawn.modelHarnessDefaults`, and `!!js` expressions) untouched.
 */
export const Config = Schema.object({
  spawn: Schema.object({
    delegation: Schema.object({
      waitByDefault: Schema.boolean().default(true).volatile(),
    }),
    maxDepth: Schema.number().min(1).max(6).step(1).default(3).volatile(),
    allowNative: Schema.boolean().default(true).volatile(),
    defaultProvider: Schema.string().volatile(),
    defaultModel: Schema.string().volatile(),
    defaultReasoningEffort: Schema.string().volatile(),
  }),
  turnGuard: Schema.object({
    enabled: Schema.boolean().default(true).volatile(),
    verifyEdits: Schema.boolean().default(true).volatile(),
    graceMs: Schema.number().min(0).max(120_000).step(1_000).default(10_000).volatile(),
  }),
  thrashGuard: Schema.object({
    escalationRole: Schema.string().default("consult").volatile(),
    escalationModel: Schema.string().volatile(),
  }),
  webSearch: Schema.object({
    maxResults: Schema.number().min(1).max(25).step(1).default(10).volatile(),
    timeoutMs: Schema.number().min(5_000).max(180_000).step(1_000).default(60_000).volatile(),
  }),
  microCompact: Schema.object({
    keepRecentSteps: Schema.number().min(1).max(30).step(1).default(6).volatile(),
    idleMicroCompactMs: Schema.number().min(0).max(3_600_000).step(1_000).default(0).volatile(),
  }),
});

const VOLATILE_WRITE_SYMBOL = Symbol.for("cosmokit.volatile.write");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isVolatileHandle(value: unknown): value is { get(): unknown } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (
    VOLATILE_WRITE_SYMBOL in value &&
    typeof (value as { readonly get?: unknown }).get === "function"
  ) {
    return true;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    keys[0] === "get" &&
    typeof (value as { readonly get?: unknown }).get === "function"
  );
}

/**
 * Recursively unwrap Cordis Loader `Volatile<T>` handles (`{ get(): T }`) into
 * plain data while passing ordinary objects and test fixtures through untouched.
 * Properties whose resolved value is `undefined` are omitted so downstream
 * shallow merges never clobber base preset defaults.
 */
export function unwrapVolatile(value: unknown): unknown {
  if (isVolatileHandle(value)) return unwrapVolatile(value.get());
  if (Array.isArray(value)) return value.map((item) => unwrapVolatile(item));
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const resolved = unwrapVolatile(child);
      if (resolved !== undefined) out[key] = resolved;
    }
    return out;
  }
  return value;
}

function stripBlankKeys(
  section: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...section };
  for (const key of keys) {
    const raw = next[key];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed === "") delete next[key];
      else next[key] = trimmed;
    }
  }
  return next;
}

function normalizeDeploymentConfig(raw: unknown): KagariDeploymentConfig {
  const unwrapped = unwrapVolatile(raw);
  if (!isPlainRecord(unwrapped)) return {};
  const next: Record<string, unknown> = { ...unwrapped };
  if (isPlainRecord(next.spawn)) {
    next.spawn = stripBlankKeys(next.spawn, [
      "defaultProvider",
      "defaultModel",
      "defaultReasoningEffort",
    ]);
  }
  if (isPlainRecord(next.thrashGuard)) {
    // Keep `escalationRole: ""` intact (empty string explicitly disables escalation);
    // only drop blank optional `escalationModel` so inheritance stays untouched.
    next.thrashGuard = stripBlankKeys(next.thrashGuard, ["escalationModel"]);
  }
  return next as KagariDeploymentConfig;
}

/**
 * Register the kagari (篝火) agent preset and its PTC variant, suppress the
 * auto-generated generic settings form (replaced by the custom Web Settings
 * section), and hot-reload preset generations on `loader/volatile-update`.
 *
 * New Sessions immediately inherit saved Web Settings while running Sessions
 * finish cleanly on their retired preset generation.
 * @param ctx - host context carrying the agent-preset registry.
 * @param config - optional deployment overrides layered onto the portable preset.
 */
export async function apply(
  ctx: KagariContext,
  config: KagariDeploymentConfig = {},
): Promise<void> {
  const registry = ctx.agentPresets;
  if (registry === undefined) throw new Error("kagari: agentPresets service is unavailable");

  // Suppress DSH's generic auto-generated settings page in favor of our custom section.
  if (typeof ctx.inject === "function") {
    ctx.inject(["settings"], (child) => {
      child.effect?.(() => child.settings?.configure({ auto: false }, ctx.fiber));
    });
  }

  interface ActivePresetEntry {
    readonly definition: PresetDefinition;
    readonly unregister: MaybeAsyncDisposer;
  }

  let disposed = false;
  let activeEntries: ActivePresetEntry[] = [];
  let reloadQueue: Promise<void> = Promise.resolve();

  const disposeEntries = async (entries: readonly ActivePresetEntry[]): Promise<void> => {
    let firstError: unknown;
    let hasError = false;
    for (const entry of entries) {
      try {
        await entry.unregister();
      } catch (error) {
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
      }
    }
    if (hasError) throw firstError;
  };

  const disposeActive = async (): Promise<void> => {
    const previous = activeEntries;
    activeEntries = [];
    await disposeEntries(previous);
  };

  const registerCurrent = async (): Promise<void> => {
    if (disposed) return;
    const definitions = loadPresets(normalizeDeploymentConfig(config));
    if (disposed) return;

    const previousById = new Map<string, ActivePresetEntry>();
    for (const entry of activeEntries) {
      previousById.set(entry.definition.id, entry);
    }
    const nextEntries: ActivePresetEntry[] = [];
    const replacedPrevious: ActivePresetEntry[] = [];

    let reloadFailed = false;
    let reloadError: unknown;
    try {
      for (const definition of definitions) {
        if (disposed) break;
        const previous = previousById.get(definition.id);
        if (previous !== undefined) {
          await previous.unregister();
          previousById.delete(definition.id);
          replacedPrevious.push(previous);
        }
        if (disposed) break;
        const unregister = await registry.register(definition);
        nextEntries.push({ definition, unregister });
        if (disposed) break;
      }

      if (!disposed) {
        for (const [id, obsolete] of previousById.entries()) {
          if (disposed) break;
          await obsolete.unregister();
          previousById.delete(id);
          replacedPrevious.push(obsolete);
        }
      }
    } catch (error) {
      reloadFailed = true;
      reloadError = error;
    }

    if (reloadFailed) {
      for (const entry of nextEntries) {
        try {
          await entry.unregister();
        } catch {
          // Best-effort teardown of partially registered definitions.
        }
      }
      const restored: ActivePresetEntry[] = [];
      for (const previous of replacedPrevious) {
        if (disposed) break;
        try {
          const unregister = await registry.register(previous.definition);
          if (disposed) {
            try {
              await unregister();
            } catch {
              // Best-effort cleanup on concurrent disposal.
            }
            break;
          }
          restored.push({ definition: previous.definition, unregister });
        } catch (rollbackError) {
          ctx.logger?.warn?.(
            `kagari: failed to restore preset "${previous.definition.id}" during rollback:`,
            rollbackError,
          );
        }
      }
      if (disposed) {
        const toDispose = [...restored, ...previousById.values()];
        activeEntries = [];
        try {
          await disposeEntries(toDispose);
        } catch {
          // Best-effort cleanup on concurrent disposal.
        }
      } else {
        activeEntries = [...previousById.values(), ...restored];
      }
      throw reloadError;
    }

    if (disposed) {
      const toClean = [...nextEntries, ...previousById.values()];
      activeEntries = [];
      await disposeEntries(toClean);
      return;
    }

    activeEntries = nextEntries;
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(
      () => () => {
        disposed = true;
        reloadQueue = reloadQueue.then(
          () => disposeActive(),
          () => disposeActive(),
        );
        return reloadQueue;
      },
      "kagari: agent-presets",
    );
  }

  const enqueueReload = (): void => {
    if (disposed) return;
    reloadQueue = reloadQueue
      .then(() => registerCurrent())
      .catch((error: unknown) => {
        ctx.logger?.warn?.("kagari: failed to reload presets after volatile config update:", error);
      });
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(() => {
      if (typeof ctx.on !== "function") return undefined;
      return ctx.on("loader/volatile-update", enqueueReload);
    }, "kagari: volatile-update");
  } else if (typeof ctx.on === "function") {
    ctx.on("loader/volatile-update", enqueueReload);
  }

  const initial = reloadQueue.then(() => registerCurrent());
  reloadQueue = initial.then(
    () => {},
    () => {},
  );
  await initial;
  installTurnTimesRoute(ctx);
}
