import { readFileSync } from "node:fs";
import { parse } from "yaml";

/** Directory holding the static kagari preset assets (`*.yml`, `roles/`, `skills/`). */
export const PRESET_ROOT = new URL("../presets/kagari/", import.meta.url);

/** Directory holding the lean headless `kagari-rl` preset assets. */
export const RL_PRESET_ROOT = new URL("../presets/kagari-rl/", import.meta.url);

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
  readonly jobs?: Record<string, unknown>;
  readonly watchdog?: Record<string, unknown> & {
    readonly job?: Record<string, unknown>;
    readonly stalled?: Record<string, unknown>;
  };
  readonly admission?: Record<string, unknown>;
  readonly toolGate?: Record<string, unknown>;
  readonly microCompact?: Record<string, unknown>;
  readonly webSearch?: Record<string, unknown>;
  readonly codeStructure?: Record<string, unknown>;
  readonly skills?: Record<string, unknown>;
  readonly shellAdopt?: Record<string, unknown>;
  readonly plan?: Record<string, unknown>;
  readonly thrashGuard?: Record<string, unknown>;
  readonly turnGuard?: Record<string, unknown>;
  readonly actionFusion?: Record<string, unknown>;
  readonly observationPack?: Record<string, unknown>;
  readonly evidenceReducer?: Record<string, unknown>;
  readonly economicCompact?: Record<string, unknown>;
  readonly hybridPtc?: Record<string, unknown>;
  /** Optional generic per-row shallow config overrides keyed by preset row `id`. */
  readonly plugins?: Record<string, Record<string, unknown>>;
}

/** Direct shallow-merge deployment override keys mapped to their preset plugin row `id`. */
const SHALLOW_ROW_OVERRIDES: Readonly<Record<string, keyof KagariDeploymentConfig>> = {
  "kagari-jobs": "jobs",
  "kagari-admission": "admission",
  "kagari-tool-gate": "toolGate",
  "tool-result-pruner": "microCompact",
  "kagari-web-search": "webSearch",
  "kagari-code-structure": "codeStructure",
  "kagari-skills": "skills",
  "kagari-shell-adopt": "shellAdopt",
  "kagari-plan": "plan",
  "kagari-thrash-guard": "thrashGuard",
  "kagari-turn-guard": "turnGuard",
  "kagari-action-fusion": "actionFusion",
  "kagari-observation-pack": "observationPack",
  "kagari-evidence-reducer": "evidenceReducer",
  "kagari-economic-compact": "economicCompact",
  "kagari-hybrid-ptc": "hybridPtc",
};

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
    // oxlint-disable-next-line typescript/no-implied-eval -- evaluates trusted !!js scalars in agent.cordis.yml
    return Function(`"use strict"; return (${data})`)();
  },
};

function definedEntries(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Parse one YAML file from a preset directory. */
function readYaml(fileName: string, root: URL = PRESET_ROOT): unknown {
  return parse(readFileSync(new URL(fileName, root), "utf8"), {
    customTags: [jsTag],
  });
}

/**
 * Workspace-extracted preset plugins declared as bare specifiers in
 * `agent.cordis.yml` that must be resolved to absolute `file://` URLs via
 * `import.meta.resolve` so live DSH profiles (resolving from `<profile>/`)
 * always load the exact built `lib/` entrypoints.
 */
const WORKSPACE_PRESET_PLUGINS: ReadonlySet<string> = new Set([
  "dsh-code-structure",
  "dsh-web-search/tool",
  "dsh-session-micro-compact",
]);

/**
 * Resolve preset-local plugin file names (`./plugins/...`) and extracted
 * workspace preset plugins to portable `file://` URLs pointing at their
 * compiled `lib/` entrypoints.
 */
function resolveLocalNames(rows: readonly PresetPluginRow[]): PresetPluginRow[] {
  return rows.map((row) => {
    const next: PresetPluginRow = { ...row };
    if (typeof row.name === "string") {
      if (row.name.startsWith(".")) {
        const base = row.name.startsWith("./plugins/") ? RUNTIME_BASE : PRESET_ROOT;
        next.name = new URL(row.name, base).href;
      } else if (WORKSPACE_PRESET_PLUGINS.has(row.name)) {
        next.name = import.meta.resolve(row.name);
      }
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
 * Apply optional host-level deployment overrides onto the portable preset rows,
 * recursing into nested `cordis:group` plugin arrays.
 */
export function applyDeploymentConfig(
  rows: readonly PresetPluginRow[],
  config: KagariDeploymentConfig = {},
): PresetPluginRow[] {
  if (!isRecord(config)) return [...rows];
  const genericPlugins = isRecord(config.plugins) ? config.plugins : undefined;

  const applyRow = (row: PresetPluginRow): PresetPluginRow => {
    // Recurse into `cordis:group` child arrays (`planning`, `admission`, `tool-gate`, `compaction`, ...).
    if (Array.isArray(row.config)) {
      return {
        ...row,
        config: (row.config as readonly PresetPluginRow[]).map(applyRow),
      };
    }

    let nextRow = row;
    if (nextRow.id === "persona" && isRecord(config.persona)) {
      const rowCfg = isRecord(nextRow.config) ? nextRow.config : {};
      const basePrefix = typeof rowCfg.prefix === "string" ? rowCfg.prefix : "";
      const prefix =
        typeof config.persona.prefix === "string"
          ? config.persona.prefix
          : typeof config.persona.appendPrefix === "string" &&
              config.persona.appendPrefix.trim() !== ""
            ? `${basePrefix}\n${config.persona.appendPrefix.trim()}`
            : basePrefix;
      nextRow = { ...nextRow, config: { ...rowCfg, prefix } };
    } else if (nextRow.id === "kagari-spawn" && isRecord(config.spawn)) {
      const base = isRecord(nextRow.config) ? nextRow.config : {};
      const next: Record<string, unknown> = { ...base };
      const spawnCfg = config.spawn;
      for (const key of SPAWN_SCALAR_KEYS) {
        if (spawnCfg[key] !== undefined) next[key] = spawnCfg[key];
      }
      if (isRecord(spawnCfg.delegation)) {
        next.delegation = {
          ...(isRecord(base.delegation) ? base.delegation : {}),
          ...definedEntries(spawnCfg.delegation),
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
      nextRow = { ...nextRow, config: next };
    } else if (nextRow.id === "kagari-bash" && isRecord(config.bash)) {
      const rowCfg = isRecord(nextRow.config) ? nextRow.config : {};
      nextRow = {
        ...nextRow,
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
    } else if (nextRow.id === "kagari-watchdog" && isRecord(config.watchdog)) {
      const rowCfg = isRecord(nextRow.config) ? nextRow.config : {};
      nextRow = {
        ...nextRow,
        config: {
          ...rowCfg,
          ...config.watchdog,
          ...(isRecord(config.watchdog.job)
            ? {
                job: {
                  ...(isRecord(rowCfg.job) ? rowCfg.job : {}),
                  ...config.watchdog.job,
                },
              }
            : {}),
          ...(isRecord(config.watchdog.stalled)
            ? {
                stalled: {
                  ...(isRecord(rowCfg.stalled) ? rowCfg.stalled : {}),
                  ...config.watchdog.stalled,
                },
              }
            : {}),
        },
      };
    } else if (typeof nextRow.id === "string" && Object.hasOwn(SHALLOW_ROW_OVERRIDES, nextRow.id)) {
      const overrideKey = SHALLOW_ROW_OVERRIDES[nextRow.id];
      const overrideVal = overrideKey === undefined ? undefined : config[overrideKey];
      if (isRecord(overrideVal)) {
        const rowCfg = isRecord(nextRow.config) ? nextRow.config : {};
        nextRow = { ...nextRow, config: { ...rowCfg, ...definedEntries(overrideVal) } };
      }
    }

    if (genericPlugins !== undefined && typeof nextRow.id === "string") {
      const pluginOverride = genericPlugins[nextRow.id];
      if (isRecord(pluginOverride)) {
        const rowCfg = isRecord(nextRow.config) ? nextRow.config : {};
        nextRow = { ...nextRow, config: { ...rowCfg, ...pluginOverride } };
      }
    }
    return nextRow;
  };

  return rows.map(applyRow);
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
 * Load the lean headless `kagari-rl` preset definition from its YAML sources.
 */
export function loadRlPreset(config: KagariDeploymentConfig = {}): PresetDefinition {
  const rawMeta = readYaml("preset.yml", RL_PRESET_ROOT);
  const meta = isRecord(rawMeta) ? rawMeta : undefined;
  const plugins = readYaml("agent.cordis.yml", RL_PRESET_ROOT);
  if (!Array.isArray(plugins)) {
    throw new Error("kagari-rl: agent.cordis.yml must be a plugin list");
  }
  // Keep kagari-rl's lean engineering persona independent of interactive `persona.appendPrefix`.
  const rlConfig: KagariDeploymentConfig = {
    ...config,
    persona: undefined,
  };
  return {
    id: typeof meta?.id === "string" ? meta.id : "kagari-rl",
    name: typeof meta?.name === "string" ? meta.name : "Kagari RL",
    description:
      typeof meta?.description === "string"
        ? meta.description
        : "Lean headless RL preset with SoL-Pi efficiency plugins, strict hygiene, and deterministic execution",
    order: typeof meta?.order === "number" && Number.isSafeInteger(meta.order) ? meta.order : 25,
    plugins: applyDeploymentConfig(resolveLocalNames(plugins as PresetPluginRow[]), rlConfig),
  };
}

/**
 * Load the kagari preset, its PTC experiment variant, and the lean `kagari-rl` headless preset.
 */
export function loadPresets(config: KagariDeploymentConfig = {}): PresetDefinition[] {
  const rawBasePlugins = readYaml("agent.cordis.yml");
  if (!Array.isArray(rawBasePlugins)) {
    throw new Error("kagari: agent.cordis.yml must be a plugin list");
  }
  const base = loadPreset(config);
  const overrides = readYaml("ptc.yml");
  if (!Array.isArray(overrides)) throw new Error("kagari: ptc.yml must be a plugin list");
  const rawVariant = readYaml("ptc-preset.yml");
  const variantMeta = isRecord(rawVariant) ? rawVariant : undefined;
  const rl = loadRlPreset(config);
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
      // Apply deployment overrides AFTER merging variant rows so variant replacements never drop host config.
      plugins: applyDeploymentConfig(
        resolveLocalNames(
          mergeRows(rawBasePlugins as PresetPluginRow[], overrides as PresetPluginRow[]),
        ),
        config,
      ),
    },
    rl,
  ];
}
