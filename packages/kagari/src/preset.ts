import { readFileSync } from "node:fs";
import { parse } from "yaml";

/** Directory holding the static kagari preset assets (`*.yml`, `roles/`, `skills/`). */
export const PRESET_ROOT = new URL("../presets/kagari/", import.meta.url);

/** Directory holding the compiled kagari preset plugins (`lib/plugins/` at runtime). */
const RUNTIME_BASE = new URL("./", import.meta.url);

export interface PresetPluginRow {
  readonly id?: string;
  name?: string;
  readonly group?: boolean;
  config?: unknown;
  readonly [key: string]: unknown;
}

export interface PresetDefinition {
  readonly id: string;
  readonly name: string;
  readonly description: string | undefined;
  readonly order: number;
  readonly plugins: PresetPluginRow[];
}

export interface KagariDeploymentConfig {
  readonly persona?: {
    readonly prefix?: string;
    readonly appendPrefix?: string;
  };
  readonly spawn?: {
    readonly maxDepth?: number;
    readonly defaultProvider?: string;
    readonly defaultModel?: string;
    readonly defaultReasoningEffort?: string;
    readonly providerPreference?: readonly string[];
    readonly allowNative?: boolean;
    readonly rolesRoot?: string;
    readonly externalAppendSystemPrompt?: string;
    readonly externalPromptInjection?: string;
    readonly delegation?: Record<string, unknown>;
    readonly modelRoutes?: Record<string, unknown>;
    readonly modelHarnessDefaults?: Record<string, unknown>;
    readonly roles?: Record<string, Record<string, unknown> | null | false>;
  };
  readonly bash?: Record<string, unknown> & {
    readonly interpreters?: Record<string, unknown>;
  };
  readonly thrashGuard?: Record<string, unknown>;
  readonly turnGuard?: Record<string, unknown>;
  readonly officeSkills?: Record<string, unknown>;
}

const SPAWN_SCALAR_KEYS = [
  "maxDepth",
  "defaultProvider",
  "defaultModel",
  "defaultReasoningEffort",
  "providerPreference",
  "allowNative",
  "rolesRoot",
  "externalAppendSystemPrompt",
  "externalPromptInjection",
] as const;

/**
 * Evaluate the patch layer's `!!js` scalar form for this repo's trusted preset
 * source. The expressions in `agent.cordis.yml` only inspect `process`; richer
 * loader-scoped expressions (`ctx`, ...) are not available here.
 */
const jsTag = {
  tag: "tag:yaml.org,2002:js",
  resolve: (data: unknown): unknown => {
    if (typeof data !== "string" || data.trim() === "") {
      throw new Error("kagari: empty !!js expression in agent.cordis.yml");
    }
    return Function(`"use strict"; return (${data})`)();
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Parse one YAML file from the preset directory. */
function readYaml(fileName: string): unknown {
  return parse(readFileSync(new URL(fileName, PRESET_ROOT), "utf8"), {
    customTags: [jsTag],
  });
}

/**
 * Resolve preset-local plugin file names (`./plugins/...`) to portable `file://`
 * URLs pointing at the compiled `lib/plugins/...` output alongside this module.
 */
function resolveLocalNames(rows: readonly PresetPluginRow[]): PresetPluginRow[] {
  return rows.map((row) => {
    const next: PresetPluginRow = { ...row };
    if (typeof row.name === "string" && row.name.startsWith(".")) {
      const base = row.name.startsWith("./plugins/") ? RUNTIME_BASE : PRESET_ROOT;
      next.name = new URL(row.name, base).href;
    }
    // Group rows carry their children in `config`; the preset registry mounts
    // the same shape it reads from a declarative `dsh-agent-preset` row.
    if (Array.isArray(row.config)) {
      next.config = resolveLocalNames(row.config as readonly PresetPluginRow[]);
    }
    return next;
  });
}

/**
 * Merge variant rows into a preset's plugin list.
 *
 * A row whose `id` already exists replaces it; anything else is appended.
 */
export function mergeRows(
  rows: readonly PresetPluginRow[],
  overrides: readonly PresetPluginRow[],
): PresetPluginRow[] {
  const merged = rows.map((row) => ({ ...row }));
  for (const override of overrides) {
    if (override?.id === undefined) throw new Error("kagari: a variant row has no id");
    const index = merged.findIndex((row) => row?.id === override.id);
    if (index >= 0) merged[index] = { ...override };
    else merged.push({ ...override });
  }
  return merged;
}

/**
 * Apply optional host-level deployment overrides onto the portable preset rows.
 */
export function applyDeploymentConfig(
  rows: readonly PresetPluginRow[],
  config: KagariDeploymentConfig = {},
): PresetPluginRow[] {
  if (!isRecord(config)) return [...rows];
  return rows.map((row) => {
    if (row.id === "persona" && isRecord(config.persona)) {
      const rowCfg = isRecord(row.config) ? row.config : {};
      const basePrefix = typeof rowCfg.prefix === "string" ? rowCfg.prefix : "";
      const prefix =
        typeof config.persona.prefix === "string"
          ? config.persona.prefix
          : typeof config.persona.appendPrefix === "string" &&
              config.persona.appendPrefix.trim() !== ""
            ? `${basePrefix}\n${config.persona.appendPrefix.trim()}`
            : basePrefix;
      return { ...row, config: { ...rowCfg, prefix } };
    }
    if (row.id === "kagari-spawn" && isRecord(config.spawn)) {
      const base = isRecord(row.config) ? row.config : {};
      const next: Record<string, unknown> = { ...base };
      const spawnCfg = config.spawn;
      for (const key of SPAWN_SCALAR_KEYS) {
        if (spawnCfg[key] !== undefined) next[key] = spawnCfg[key];
      }
      if (isRecord(spawnCfg.delegation)) {
        next.delegation = {
          ...(isRecord(base.delegation) ? base.delegation : {}),
          ...spawnCfg.delegation,
        };
      }
      if (isRecord(spawnCfg.modelRoutes)) {
        next.modelRoutes = {
          ...(isRecord(base.modelRoutes) ? base.modelRoutes : {}),
          ...spawnCfg.modelRoutes,
        };
      }
      if (isRecord(spawnCfg.modelHarnessDefaults)) {
        next.modelHarnessDefaults = {
          ...(isRecord(base.modelHarnessDefaults) ? base.modelHarnessDefaults : {}),
          ...spawnCfg.modelHarnessDefaults,
        };
      }
      if (isRecord(spawnCfg.roles)) {
        const mergedRoles: Record<string, unknown> = {
          ...(isRecord(base.roles) ? base.roles : {}),
        };
        for (const [roleId, roleOverride] of Object.entries(spawnCfg.roles)) {
          if (roleOverride === null || roleOverride === false) {
            delete mergedRoles[roleId];
          } else if (isRecord(roleOverride)) {
            const existing = mergedRoles[roleId];
            mergedRoles[roleId] = isRecord(existing)
              ? { ...existing, ...roleOverride }
              : { ...roleOverride };
          }
        }
        next.roles = mergedRoles;
      }
      return { ...row, config: next };
    }
    if (row.id === "kagari-bash" && isRecord(config.bash)) {
      const rowCfg = isRecord(row.config) ? row.config : {};
      return {
        ...row,
        config: {
          ...rowCfg,
          ...config.bash,
          ...(isRecord(config.bash.interpreters)
            ? {
                interpreters: {
                  ...(isRecord(rowCfg.interpreters) ? rowCfg.interpreters : {}),
                  ...config.bash.interpreters,
                },
              }
            : {}),
        },
      };
    }
    if (row.id === "kagari-thrash-guard" && isRecord(config.thrashGuard)) {
      const rowCfg = isRecord(row.config) ? row.config : {};
      return { ...row, config: { ...rowCfg, ...config.thrashGuard } };
    }
    if (row.id === "kagari-turn-guard" && isRecord(config.turnGuard)) {
      const rowCfg = isRecord(row.config) ? row.config : {};
      return { ...row, config: { ...rowCfg, ...config.turnGuard } };
    }
    if (row.id === "office-skills" && isRecord(config.officeSkills)) {
      const rowCfg = isRecord(row.config) ? row.config : {};
      return { ...row, config: { ...rowCfg, ...config.officeSkills } };
    }
    return row;
  });
}

/**
 * Load the kagari preset definition from its YAML sources.
 */
export function loadPreset(config: KagariDeploymentConfig = {}): PresetDefinition {
  const rawMeta = readYaml("preset.yml");
  const meta = isRecord(rawMeta) ? rawMeta : undefined;
  const plugins = readYaml("agent.cordis.yml");
  if (!Array.isArray(plugins)) throw new Error("kagari: agent.cordis.yml must be a plugin list");
  return {
    id: "kagari",
    name: typeof meta?.name === "string" ? meta.name : "篝火模式",
    description: typeof meta?.description === "string" ? meta.description : undefined,
    order: typeof meta?.order === "number" && Number.isSafeInteger(meta.order) ? meta.order : 12,
    plugins: applyDeploymentConfig(resolveLocalNames(plugins as PresetPluginRow[]), config),
  };
}

/**
 * Load the kagari preset plus its PTC experiment variant.
 */
export function loadPresets(config: KagariDeploymentConfig = {}): PresetDefinition[] {
  const base = loadPreset(config);
  const overrides = readYaml("ptc.yml");
  if (!Array.isArray(overrides)) throw new Error("kagari: ptc.yml must be a plugin list");
  const rawVariant = readYaml("ptc-preset.yml");
  const variantMeta = isRecord(rawVariant) ? rawVariant : undefined;
  return [
    base,
    {
      id: "kagari-ptc",
      name: typeof variantMeta?.name === "string" ? variantMeta.name : "篝火模式（PTC）",
      description:
        typeof variantMeta?.description === "string"
          ? variantMeta.description
          : "kagari 的 PTC 变体：模型通过一个程序调用工具，用于与直接调用对比。",
      order:
        typeof variantMeta?.order === "number" && Number.isSafeInteger(variantMeta.order)
          ? variantMeta.order
          : 13,
      plugins: resolveLocalNames(mergeRows(base.plugins, overrides as PresetPluginRow[])),
    },
  ];
}
