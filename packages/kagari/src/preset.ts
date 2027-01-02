import { readFileSync } from "node:fs";
import { parse } from "yaml";

/** Directory holding the static kagari preset assets (`*.yml`, `skills/`). */
export const PRESET_ROOT = new URL("../presets/kagari/", import.meta.url);

/** Directory holding the compiled kagari preset plugins (`lib/plugins/` at runtime). */
const RUNTIME_BASE = new URL("./", import.meta.url);

export interface PresetPluginRow {
  readonly id?: string;
  name?: string;
  readonly group?: boolean;
  readonly disabled?: unknown;
  readonly isolate?: Readonly<Record<string, unknown>>;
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
  readonly constitution?: Record<string, unknown>;
  readonly admission?: Record<string, unknown>;
  readonly exitGuard?: Record<string, unknown>;
  readonly dirtyEditGuard?: Record<string, unknown>;
  readonly blindVerifier?: Record<string, unknown>;
  readonly handoff?: Record<string, unknown>;
  readonly observationPack?: Record<string, unknown>;
  readonly webSearch?: Record<string, unknown>;
  readonly skills?: Record<string, unknown>;
  /** Optional generic per-row shallow config overrides keyed by preset row `id`. */
  readonly plugins?: Record<string, Record<string, unknown>>;
}

/** Direct shallow-merge deployment override keys mapped to their preset plugin row `id`. */
const SHALLOW_ROW_OVERRIDES: Readonly<Record<string, keyof KagariDeploymentConfig>> = {
  "kagari-constitution": "constitution",
  "kagari-admission": "admission",
  "kagari-exit-guard": "exitGuard",
  "kagari-dirty-edit-guard": "dirtyEditGuard",
  "kagari-blind-verifier": "blindVerifier",
  "kagari-handoff": "handoff",
  "kagari-observation-pack": "observationPack",
  "kagari-web-search": "webSearch",
  "kagari-skills": "skills",
};

/**
 * Evaluate the patch layer's `!!js` scalar form for this repo's trusted preset
 * source. The expressions in `agent.cordis.yml` only inspect `process`.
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

function readYaml(fileName: string, root: URL = PRESET_ROOT): unknown {
  return parse(readFileSync(new URL(fileName, root), "utf8"), {
    customTags: [jsTag],
  });
}

const WORKSPACE_PRESET_PLUGINS: ReadonlySet<string> = new Set([
  "dsh-web-search/tool",
  "dsh-shell-policy/admission",
  "dsh-kagari-skills",
  "dsh-quality-gate",
  "dsh-quality-gate/exit-guard",
  "dsh-quality-gate/dirty-edit",
  "dsh-quality-gate/blind-verifier",
  "dsh-handoff",
  "dsh-observation-pack",
]);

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
    if (Array.isArray(row.config)) {
      next.config = resolveLocalNames(row.config as readonly PresetPluginRow[]);
    }
    return next;
  });
}

/** Merge variant rows into a preset's plugin list by row `id`. */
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

/** Apply optional host-level deployment overrides onto portable preset rows. */
export function applyDeploymentConfig(
  rows: readonly PresetPluginRow[],
  config: KagariDeploymentConfig = {},
): PresetPluginRow[] {
  if (!isRecord(config)) return [...rows];
  const genericPlugins = isRecord(config.plugins) ? config.plugins : undefined;

  const applyRow = (row: PresetPluginRow): PresetPluginRow => {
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

/** Load the kagari preset definition from its YAML sources. */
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

/** Load the kagari, kagari-ptc, kagari-worker-ptc, and kagari-worker presets. */
export function loadPresets(config: KagariDeploymentConfig = {}): PresetDefinition[] {
  const rawBasePlugins = readYaml("agent.cordis.yml");
  if (!Array.isArray(rawBasePlugins)) {
    throw new Error("kagari: agent.cordis.yml must be a plugin list");
  }
  const base = loadPreset(config);
  const ptcOverrides = readYaml("ptc.yml");
  if (!Array.isArray(ptcOverrides)) throw new Error("kagari: ptc.yml must be a plugin list");
  const rawPtcMeta = readYaml("ptc-preset.yml");
  const ptcMeta = isRecord(rawPtcMeta) ? rawPtcMeta : undefined;

  const workerOverrides = readYaml("worker.yml");
  if (!Array.isArray(workerOverrides)) throw new Error("kagari: worker.yml must be a plugin list");
  const rawWorkerMeta = readYaml("worker-preset.yml");
  const workerMeta = isRecord(rawWorkerMeta) ? rawWorkerMeta : undefined;

  const workerPtcOverrides = readYaml("worker-ptc.yml");
  if (!Array.isArray(workerPtcOverrides)) {
    throw new Error("kagari: worker-ptc.yml must be a plugin list");
  }
  const rawWorkerPtcMeta = readYaml("worker-ptc-preset.yml");
  const workerPtcMeta = isRecord(rawWorkerPtcMeta) ? rawWorkerPtcMeta : undefined;

  const workerBaseRows = mergeRows(
    rawBasePlugins as PresetPluginRow[],
    workerOverrides as PresetPluginRow[],
  );

  return [
    base,
    {
      id: "kagari-ptc",
      name: typeof ptcMeta?.name === "string" ? ptcMeta.name : "篝火模式（PTC）",
      description:
        typeof ptcMeta?.description === "string"
          ? ptcMeta.description
          : "kagari 的 PTC 变体：模型通过一个程序调用工具，用于与直接调用对比。",
      order:
        typeof ptcMeta?.order === "number" && Number.isSafeInteger(ptcMeta.order)
          ? ptcMeta.order
          : 13,
      plugins: applyDeploymentConfig(
        resolveLocalNames(
          mergeRows(rawBasePlugins as PresetPluginRow[], ptcOverrides as PresetPluginRow[]),
        ),
        config,
      ),
    },
    {
      id: "kagari-worker-ptc",
      name:
        typeof workerPtcMeta?.name === "string" ? workerPtcMeta.name : "篝火 Worker（PTC 推荐）",
      description:
        typeof workerPtcMeta?.description === "string"
          ? workerPtcMeta.description
          : "面向 Supermesh workerPreset 的推荐执行内核（纯 PTC + report(ready) 两段式前置验真）。",
      order:
        typeof workerPtcMeta?.order === "number" && Number.isSafeInteger(workerPtcMeta.order)
          ? workerPtcMeta.order
          : 14,
      plugins: applyDeploymentConfig(
        resolveLocalNames(mergeRows(workerBaseRows, workerPtcOverrides as PresetPluginRow[])),
        config,
      ),
    },
    {
      id: "kagari-worker",
      name: typeof workerMeta?.name === "string" ? workerMeta.name : "篝火 Worker（Native）",
      description:
        typeof workerMeta?.description === "string"
          ? workerMeta.description
          : "面向 Supermesh workerPreset 的高可靠编码执行内核（Native 工具调用）。",
      order:
        typeof workerMeta?.order === "number" && Number.isSafeInteger(workerMeta.order)
          ? workerMeta.order
          : 15,
      plugins: applyDeploymentConfig(resolveLocalNames(workerBaseRows), config),
    },
  ];
}
