import { readFileSync } from "node:fs";
import { parse } from "yaml";

/** Directory holding the kagari preset sources. */
export const PRESET_ROOT = new URL("../presets/kagari/", import.meta.url);

/**
 * Evaluate the patch layer's `!!js` scalar form for this repo's trusted preset
 * source. The expressions in `agent.cordis.yml` only inspect `process`; richer
 * loader-scoped expressions (`ctx`, ...) are not available here.
 */
const jsTag = {
  tag: "tag:yaml.org,2002:js",
  resolve: (data) => {
    if (typeof data !== "string" || data.trim() === "") {
      throw new Error("kagari: empty !!js expression in agent.cordis.yml");
    }
    return Function(`"use strict"; return (${data})`)();
  },
};

/** Parse one YAML file from the preset directory. */
function readYaml(name) {
  return parse(readFileSync(new URL(name, PRESET_ROOT), "utf8"), {
    customTags: [jsTag],
  });
}

/** Resolve preset-local plugin file names to portable `file://` URLs. */
function resolveLocalNames(rows) {
  return rows.map((row) => {
    const next = { ...row };
    if (typeof row.name === "string" && row.name.startsWith(".")) {
      next.name = new URL(row.name, PRESET_ROOT).href;
    }
    // Group rows carry their children in `config`; the preset registry mounts
    // the same shape it reads from a declarative `dsh-agent-preset` row.
    if (Array.isArray(row.config)) next.config = resolveLocalNames(row.config);
    return next;
  });
}

/**
 * Merge variant rows into a preset's plugin list.
 *
 * A row whose `id` already exists replaces it; anything else is appended. That
 * keeps one source of truth for the composition — a variant names only what it
 * changes, so the two presets cannot drift apart on the other four hundred
 * lines.
 * @param {ReadonlyArray<object>} rows - the base plugin list.
 * @param {ReadonlyArray<object>} overrides - rows to replace or append.
 * @returns {Array<object>} the merged list.
 */
export function mergeRows(rows, overrides) {
  const merged = rows.map((row) => ({ ...row }));
  for (const override of overrides) {
    const index = merged.findIndex((row) => row?.id === override?.id);
    if (override?.id === undefined) throw new Error("kagari: a variant row has no id");
    if (index >= 0) merged[index] = { ...override };
    else merged.push({ ...override });
  }
  return merged;
}

/**
 * Apply optional host-level deployment overrides onto the portable preset rows.
 *
 * Keeps `agent.cordis.yml` free of deployment-specific gateways, model routes,
 * interpreter paths, or personal roles while allowing a profile's `- id: kagari`
 * row to layer them cleanly without forking the preset.
 * @param {Array<object>} rows - resolved plugin rows.
 * @param {object} [config] - optional host-level bundle config.
 * @returns {Array<object>}
 */
export function applyDeploymentConfig(rows, config = {}) {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return rows;
  return rows.map((row) => {
    if (row.id === "persona" && config.persona && typeof config.persona === "object") {
      const basePrefix = typeof row.config?.prefix === "string" ? row.config.prefix : "";
      const prefix =
        typeof config.persona.prefix === "string"
          ? config.persona.prefix
          : typeof config.persona.appendPrefix === "string" &&
              config.persona.appendPrefix.trim() !== ""
            ? `${basePrefix}\n${config.persona.appendPrefix.trim()}`
            : basePrefix;
      return { ...row, config: { ...row.config, prefix } };
    }
    if (row.id === "kagari-spawn" && config.spawn && typeof config.spawn === "object") {
      const base = row.config ?? {};
      const next = { ...base };
      for (const key of [
        "maxDepth",
        "defaultProvider",
        "defaultModel",
        "defaultReasoningEffort",
        "providerPreference",
        "allowNative",
        "rolesRoot",
        "externalAppendSystemPrompt",
        "externalPromptInjection",
      ]) {
        if (config.spawn[key] !== undefined) next[key] = config.spawn[key];
      }
      if (config.spawn.delegation && typeof config.spawn.delegation === "object") {
        next.delegation = { ...base.delegation, ...config.spawn.delegation };
      }
      if (config.spawn.modelRoutes && typeof config.spawn.modelRoutes === "object") {
        next.modelRoutes = { ...base.modelRoutes, ...config.spawn.modelRoutes };
      }
      if (
        config.spawn.modelHarnessDefaults &&
        typeof config.spawn.modelHarnessDefaults === "object"
      ) {
        next.modelHarnessDefaults = {
          ...base.modelHarnessDefaults,
          ...config.spawn.modelHarnessDefaults,
        };
      }
      if (config.spawn.roles && typeof config.spawn.roles === "object") {
        const mergedRoles = { ...base.roles };
        for (const [roleId, roleOverride] of Object.entries(config.spawn.roles)) {
          if (roleOverride === null || roleOverride === false) {
            delete mergedRoles[roleId];
          } else if (roleOverride && typeof roleOverride === "object") {
            const existing = mergedRoles[roleId];
            mergedRoles[roleId] =
              existing && typeof existing === "object"
                ? { ...existing, ...roleOverride }
                : { ...roleOverride };
          }
        }
        next.roles = mergedRoles;
      }
      return { ...row, config: next };
    }
    if (row.id === "kagari-bash" && config.bash && typeof config.bash === "object") {
      return {
        ...row,
        config: {
          ...row.config,
          ...config.bash,
          ...(config.bash.interpreters && typeof config.bash.interpreters === "object"
            ? {
                interpreters: {
                  ...row.config?.interpreters,
                  ...config.bash.interpreters,
                },
              }
            : {}),
        },
      };
    }
    if (
      row.id === "office-skills" &&
      config.officeSkills &&
      typeof config.officeSkills === "object"
    ) {
      return { ...row, config: { ...row.config, ...config.officeSkills } };
    }
    return row;
  });
}

/**
 * Load the kagari preset definition from its YAML sources.
 * @param {object} [config] - optional host-level bundle overrides.
 * @returns the definition registered with the host `agentPresets` service.
 */
export function loadPreset(config = {}) {
  const meta = readYaml("preset.yml");
  const plugins = readYaml("agent.cordis.yml");
  if (!Array.isArray(plugins)) throw new Error("kagari: agent.cordis.yml must be a plugin list");
  return {
    id: "kagari",
    name: typeof meta?.name === "string" ? meta.name : "篝火模式",
    description: typeof meta?.description === "string" ? meta.description : undefined,
    order: Number.isSafeInteger(meta?.order) ? meta.order : 12,
    plugins: applyDeploymentConfig(resolveLocalNames(plugins), config),
  };
}

/**
 * Load the kagari preset plus its PTC experiment variant.
 *
 * The variant runs the same scheduler surface with the program-based executor,
 * which is the only way to compare "one tool call per action" against "one
 * program per action" without maintaining a second copy of the composition.
 * It is registered alongside — never instead — so a session opts in per preset.
 * @param {object} [config] - optional host-level bundle overrides.
 * @returns {Array<object>} every definition this bundle registers.
 */
export function loadPresets(config = {}) {
  const base = loadPreset(config);
  const overrides = readYaml("ptc.yml");
  if (!Array.isArray(overrides)) throw new Error("kagari: ptc.yml must be a plugin list");
  const variantMeta = readYaml("ptc-preset.yml");
  return [
    base,
    {
      id: "kagari-ptc",
      name: typeof variantMeta?.name === "string" ? variantMeta.name : "篝火模式（PTC）",
      description:
        typeof variantMeta?.description === "string"
          ? variantMeta.description
          : "kagari 的 PTC 变体：模型通过一个程序调用工具，用于与直接调用对比。",
      order: Number.isSafeInteger(variantMeta?.order) ? variantMeta.order : 13,
      plugins: resolveLocalNames(mergeRows(base.plugins, overrides)),
    },
  ];
}
