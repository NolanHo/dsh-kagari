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
 * Load the kagari preset definition from its YAML sources.
 * @returns the definition registered with the host `agentPresets` service.
 */
export function loadPreset() {
  const meta = readYaml("preset.yml");
  const plugins = readYaml("agent.cordis.yml");
  if (!Array.isArray(plugins)) throw new Error("kagari: agent.cordis.yml must be a plugin list");
  return {
    id: "kagari",
    name: typeof meta?.name === "string" ? meta.name : "篝火模式",
    description: typeof meta?.description === "string" ? meta.description : undefined,
    order: Number.isSafeInteger(meta?.order) ? meta.order : 12,
    plugins: resolveLocalNames(plugins),
  };
}
