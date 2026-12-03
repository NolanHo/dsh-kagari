/**
 * Model-facing tool surface of the kagari preset.
 *
 * The preset registers its own delegation tools on the host `ctx.subagents`
 * seam. Their names must match the host vocabulary, and their schemas must not
 * drift when an implementation changes: the surface is the contract the model
 * sees. This module mounts every tool-registering preset plugin against a stub
 * context and returns a normalized, serializable snapshot of that surface, so
 * `tools/check-tool-surface.mjs` can diff it against the committed baseline.
 *
 * Mounting runs each plugin's `apply` against stubs rather than the live host.
 * Only registration is exercised: nothing here executes a tool, touches the
 * filesystem outside the preset, or starts a timer that outlives the process.
 * A plugin that cannot mount throws with its id, because a surface silently
 * missing one plugin is worse than a red gate.
 */

import { apply as applySpawn } from "../packages/kagari/presets/kagari/plugins/spawn/index.js";
import { apply as applyControl } from "../packages/kagari/presets/kagari/plugins/control/index.js";
import { apply as applyAgentWait } from "../packages/kagari/presets/kagari/plugins/agent-wait/index.js";
import { apply as applyBash } from "../packages/kagari/presets/kagari/plugins/bash/index.js";
import { apply as applyJobs } from "../packages/kagari/presets/kagari/plugins/jobs/index.js";
import { apply as applyAdmission } from "../packages/kagari/presets/kagari/plugins/admission/index.js";
import { apply as applyInteractive } from "../packages/kagari/presets/kagari/plugins/interactive/index.js";
import { apply as applyWebSearch } from "../packages/kagari/presets/kagari/plugins/web-search/index.js";
import { apply as applySkillIndex } from "../packages/kagari/presets/kagari/plugins/skill-index/index.js";
import { apply as applyToolGate } from "../packages/kagari/presets/kagari/plugins/tool-gate/index.js";
import { apply as applyCodeStructure } from "../packages/kagari/presets/kagari/plugins/code-structure/index.js";

/**
 * Every preset plugin that registers a model-facing tool, with the config it
 * needs to mount. This list is the surface's definition: a plugin added to
 * `presets/kagari/agent.cordis.yml` without an entry here would be invisible to
 * the gate, so `checkToolSurface` cross-checks it against the composition.
 */
const PLUGINS = [
  { plugin: "kagari-spawn", apply: applySpawn, config: { roles: {} } },
  { plugin: "kagari-control", apply: applyControl, config: undefined },
  { plugin: "kagari-agent-wait", apply: applyAgentWait, config: undefined },
  { plugin: "kagari-bash", apply: applyBash, config: undefined },
  { plugin: "kagari-jobs", apply: applyJobs, config: undefined },
  { plugin: "kagari-admission", apply: applyAdmission, config: undefined },
  { plugin: "kagari-interactive", apply: applyInteractive, config: undefined },
  { plugin: "kagari-web-search", apply: applyWebSearch, config: undefined },
  { plugin: "kagari-skill-index", apply: applySkillIndex, config: undefined },
  { plugin: "kagari-tool-gate", apply: applyToolGate, config: undefined },
  { plugin: "kagari-code-structure", apply: applyCodeStructure, config: undefined },
];

/** Preset plugin ids that register a tool, exported for the composition check. */
export const TOOL_PLUGINS = PLUGINS.map(({ plugin }) => plugin);

/**
 * Build the smallest context the plugins accept at mount time.
 *
 * Every service is an explicit stub: a silent Proxy would let a plugin start
 * using a service this module does not model, and the gate would keep passing
 * while capturing nothing.
 * @param {(plugin: string, definition: object) => void} collect - registration sink.
 */
function makeContext(collect) {
  const noop = () => () => {};
  return {
    get: () => undefined,
    set: () => undefined,
    provide: () => undefined,
    on: noop,
    once: noop,
    effect: (run) => {
      const dispose = run();
      return typeof dispose === "function" ? dispose : () => {};
    },
    plugin: async () => undefined,
    logger: { info: noop(), warn: noop(), error: noop(), debug: noop() },
    tools: {
      register(definition) {
        collect(definition);
        return () => {};
      },
      definitions: () => [],
      restrict: () => undefined,
    },
    subagents: {
      async listChildren() {
        return [];
      },
      async listDescendants() {
        return [];
      },
      async sendMessage() {
        return "stub-message";
      },
      async interrupt() {},
    },
    agents: { get: () => undefined, list: () => [] },
    sessionPersistence: {
      async open() {
        throw new Error("tool-surface: the stub context does not open sessions");
      },
    },
    sessionTitle: { set: async () => undefined },
    fs: { read: async () => "", write: async () => undefined },
    shell: {},
    shellEnv: { resolve: () => ({}) },
    web: {},
    workingDirectory: { ensure: async () => process.cwd() },
    skills: {
      async snapshot() {
        return { skills: [], complete: true };
      },
    },
    jobs: {
      start: async () => "stub-job",
      list: () => [],
      attachController: () => () => {},
      events: { subscribe: () => () => {} },
    },
    systemPrompt: {
      section: () => () => {},
      getSectionOrder: () => undefined,
    },
    kagariAdmission: { judge: () => undefined, rules: [] },
  };
}

/**
 * Reduce one registered definition to the parts that are a contract.
 * Handlers stay out: they are behavior, and the repository tests cover them.
 * @param {object} definition - a `ctx.tools.register` payload.
 * @param {string} plugin - owning preset plugin, recorded for review context.
 */
function normalize(definition, plugin) {
  const parameters = definition.parameters ?? {};
  return {
    plugin,
    name: definition.name,
    description: definition.description ?? "",
    parameters: {
      type: parameters.type ?? "object",
      properties: parameters.properties ?? {},
      required: parameters.required ?? [],
    },
    outputSchema: definition.output?.schema ?? null,
  };
}

/**
 * Capture the preset's model-facing tool surface.
 * @returns {Promise<object[]>} normalized definitions, sorted by tool name.
 */
export async function captureToolSurface() {
  const captured = [];
  for (const { plugin, apply, config } of PLUGINS) {
    const collect = (definition) => captured.push(normalize(definition, plugin));
    try {
      await apply(makeContext(collect), config);
    } catch (error) {
      throw new Error(
        `tool-surface: ${plugin} did not mount, so its tools are missing from the surface: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  const names = captured.map((entry) => entry.name);
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate !== undefined) {
    throw new Error(`tool-surface: "${duplicate}" is registered by more than one plugin`);
  }
  return captured.sort((left, right) => left.name.localeCompare(right.name));
}
