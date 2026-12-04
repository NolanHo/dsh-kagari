/**
 * Configuration validation and defaults for `kagari-spawn`.
 * @module plugins/spawn/config
 */

import { nonEmptyString } from "../lib/config.ts";
import { loadRoles, type RoleDefinition } from "./roles.ts";

export const DEFAULT_MAX_DEPTH = 3;

/**
 * Default per-model-family execution harness mapping.
 *
 * 中文：模型族默认 harness 映射表——不写 `provider` 时，不同模型族自动落到最匹配的
 * 执行后端（例如 `deepseek-*` 走原生 DSH，`gpt-*` 在宿主已挂载 `agentport:codex` 时
 * 自动走 codex）。调用方显式传 `provider` 或部署在 `modelRoutes` 里显式指定时仍可覆盖。
 */
export const DEFAULT_MODEL_HARNESS_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  "deepseek-": "native",
  "gpt-": "agentport:codex",
});

export type ProviderFamily = "agentport" | "native";
export type ExternalPromptInjectionMode = "system-first" | "user";

export const DEFAULT_PROVIDER_PREFERENCE: readonly ProviderFamily[] = Object.freeze([
  "agentport",
  "native",
]);
export const PROVIDER_FAMILIES: readonly ProviderFamily[] = Object.freeze(["agentport", "native"]);

export interface ModelRouteEntry {
  readonly provider?: string;
  readonly reasoningEffort?: string;
}

export interface ProviderPolicy {
  readonly providerPreference: readonly ProviderFamily[];
  readonly allowNative: boolean;
}

export interface SpawnDefaults {
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly modelRoutes: Readonly<Record<string, ModelRouteEntry>>;
  readonly modelHarnessDefaults: Readonly<Record<string, string>>;
}

export interface SpawnConfig {
  readonly maxDepth?: unknown;
  readonly roles?: unknown;
  readonly rolesRoot?: string;
  readonly defaultProvider?: unknown;
  readonly defaultModel?: unknown;
  readonly defaultReasoningEffort?: unknown;
  readonly modelRoutes?: unknown;
  readonly modelHarnessDefaults?: unknown;
  readonly externalPromptInjection?: unknown;
  readonly providerPreference?: unknown;
  readonly allowNative?: unknown;
  readonly delegation?: unknown;
  readonly externalAppendSystemPrompt?: unknown;
  readonly [key: string]: unknown;
}

export interface ResolvedSpawnConfig {
  readonly maxDepth: number;
  readonly roles: Map<string, Readonly<RoleDefinition>>;
  readonly defaults: SpawnDefaults;
  readonly externalPromptInjection: ExternalPromptInjectionMode;
  readonly providerPolicy: ProviderPolicy;
  readonly waitByDefault: unknown;
  readonly externalAppendSystemPrompt?: string;
}

function isProviderFamily(value: string): value is ProviderFamily {
  return (PROVIDER_FAMILIES as readonly string[]).includes(value);
}

/**
 * Validate optional `modelHarnessDefaults` map (`prefix -> "native" | "agentport:<adapter>"`).
 * @param raw - raw config field.
 * @returns frozen prefix-to-harness map.
 */
export function loadModelHarnessDefaults(raw: unknown): Readonly<Record<string, string>> {
  if (raw === undefined) return DEFAULT_MODEL_HARNESS_DEFAULTS;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error('kagari-spawn: "modelHarnessDefaults" must be a map of prefix to harness');
  }
  const merged: Record<string, string> = { ...DEFAULT_MODEL_HARNESS_DEFAULTS };
  for (const [prefix, target] of Object.entries(raw)) {
    if (prefix.trim() === "") {
      throw new Error('kagari-spawn: "modelHarnessDefaults" has an empty prefix');
    }
    if (target === null || target === false) {
      delete merged[prefix];
      continue;
    }
    if (
      typeof target !== "string" ||
      (target.trim() !== "native" && !target.trim().startsWith("agentport:"))
    ) {
      throw new Error(
        `kagari-spawn: "modelHarnessDefaults.${prefix}" must be "native" or "agentport:<adapter>"`,
      );
    }
    merged[prefix.trim()] = target.trim();
  }
  return Object.freeze(merged);
}

/**
 * Validate `externalPromptInjection` mode (`"system-first"` default or `"user"`).
 * @param raw - raw config field.
 * @returns validated injection mode.
 */
export function loadExternalPromptInjection(raw: unknown): ExternalPromptInjectionMode {
  if (raw === undefined) return "system-first";
  if (raw === "system-first" || raw === "user") return raw;
  throw new Error('kagari-spawn: "externalPromptInjection" must be "system-first" or "user"');
}

/**
 * Validate the provider-family allowlist. A provider in the AgentPort namespace
 * pins the external family, so this list only gates the native family:
 * `agentport` keeps an external-only deployment valid, while an explicit
 * `agentport:<adapter>` provider is never overridden by the list. `allowNative`
 * is the hard mask.
 * @param raw - the configured `providerPreference`.
 * @returns frozen list of allowed provider families.
 */
export function loadProviderPreference(raw: unknown): readonly ProviderFamily[] {
  if (raw === undefined) return DEFAULT_PROVIDER_PREFERENCE;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('kagari-spawn: "providerPreference" must be a non-empty array');
  }
  const preference: ProviderFamily[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error('kagari-spawn: "providerPreference" entries must be non-empty strings');
    }
    const family = value.trim();
    if (!isProviderFamily(family)) {
      throw new Error(
        `kagari-spawn: "providerPreference" entry "${family}" must be "agentport" or "native"`,
      );
    }
    if (preference.includes(family)) {
      throw new Error(`kagari-spawn: duplicate "providerPreference" entry "${family}"`);
    }
    preference.push(family);
  }
  return Object.freeze(preference);
}

/**
 * Validate the native-provider mask.
 * @param raw - the configured `allowNative`.
 * @returns validated boolean flag.
 */
export function loadAllowNative(raw: unknown): boolean {
  if (raw === undefined) return true;
  if (typeof raw !== "boolean") throw new Error('kagari-spawn: "allowNative" must be a boolean');
  return raw;
}

/**
 * Read the per-model default route table.
 *
 * A model can be served by more than one backend, and the backend it is tuned
 * for differs per model, so the table answers "which backend does this model
 * belong to" once instead of leaving every caller to guess. A caller may still
 * name `provider` and override it; the table is the default, not a lock.
 * @param raw - the configured `modelRoutes` map.
 * @returns frozen per-model route table.
 */
export function loadModelRoutes(raw: unknown): Readonly<Record<string, ModelRouteEntry>> {
  if (raw === undefined) return Object.freeze({});
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error('kagari-spawn: "modelRoutes" must be a map of model id to route');
  }
  const routes: Record<string, ModelRouteEntry> = {};
  for (const [model, value] of Object.entries(raw)) {
    if (model.trim() === "") throw new Error('kagari-spawn: "modelRoutes" has an empty model id');
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`kagari-spawn: "modelRoutes.${model}" must be a map`);
    }
    const entry = value as Record<string, unknown>;
    const provider = entry.provider;
    const reasoningEffort = entry.reasoningEffort;
    if (provider !== undefined && (typeof provider !== "string" || provider.trim() === "")) {
      throw new Error(`kagari-spawn: "modelRoutes.${model}.provider" must be a non-empty string`);
    }
    if (
      reasoningEffort !== undefined &&
      (typeof reasoningEffort !== "string" || reasoningEffort.trim() === "")
    ) {
      throw new Error(
        `kagari-spawn: "modelRoutes.${model}.reasoningEffort" must be a non-empty string`,
      );
    }
    routes[model] = Object.freeze({
      ...(provider === undefined ? {} : { provider: provider.trim() }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort.trim() }),
    });
  }
  return Object.freeze(routes);
}

/**
 * Parse and validate the full `kagari-spawn` plugin configuration.
 * @param config - raw plugin configuration.
 * @returns validated spawn configuration.
 */
export function resolveSpawnConfig(config: SpawnConfig = {}): ResolvedSpawnConfig {
  if (
    config.maxDepth !== undefined &&
    (!Number.isSafeInteger(config.maxDepth) || (config.maxDepth as number) < 0)
  ) {
    throw new Error('kagari-spawn: "maxDepth" must be a non-negative safe integer');
  }
  const maxDepth =
    typeof config.maxDepth === "number" &&
    Number.isSafeInteger(config.maxDepth) &&
    config.maxDepth >= 0
      ? config.maxDepth
      : DEFAULT_MAX_DEPTH;
  const roles = loadRoles(config.roles, { root: config.rolesRoot });
  // 中文：无 role、无显式路由时的默认落点。只是两个字符串，不是别名表：
  // 想换默认就改这里，调用方仍可逐次覆盖 model。
  const defaults: SpawnDefaults = {
    provider: nonEmptyString(config.defaultProvider),
    model: nonEmptyString(config.defaultModel),
    reasoningEffort: nonEmptyString(config.defaultReasoningEffort),
    modelRoutes: loadModelRoutes(config.modelRoutes),
    modelHarnessDefaults: loadModelHarnessDefaults(config.modelHarnessDefaults),
  };
  const externalPromptInjection = loadExternalPromptInjection(config.externalPromptInjection);
  if ((defaults.provider === undefined) !== (defaults.model === undefined)) {
    throw new Error('kagari-spawn: "defaultProvider" and "defaultModel" must be set together');
  }
  const providerPreference = loadProviderPreference(config.providerPreference);
  const allowNative = loadAllowNative(config.allowNative);
  if (
    !providerPreference.includes("agentport") &&
    (!providerPreference.includes("native") || !allowNative)
  ) {
    throw new Error(
      'kagari-spawn: no delegation provider is enabled; providerPreference must include "agentport", ' +
        'or "native" with allowNative: true',
    );
  }
  const providerPolicy: ProviderPolicy = { providerPreference, allowNative };
  const delegation = config.delegation ?? {};
  if (delegation === null || typeof delegation !== "object" || Array.isArray(delegation)) {
    throw new Error('kagari-spawn: "delegation" must be an object');
  }
  const waitByDefault = (delegation as Record<string, unknown>).waitByDefault;
  const externalAppendSystemPrompt = nonEmptyString(config.externalAppendSystemPrompt);
  return {
    maxDepth,
    roles,
    defaults,
    externalPromptInjection,
    providerPolicy,
    waitByDefault,
    externalAppendSystemPrompt,
  };
}
