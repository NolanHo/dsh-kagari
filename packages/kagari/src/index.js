import { loadPreset } from "./preset.js";

/** Bundle row id; also the preset's stable agent-preset id. */
export const name = "kagari";

/** The preset registry must be mounted before this row can register. */
export const inject = ["agentPresets"];

/**
 * Register the kagari (篝火) agent preset from the repo's YAML sources.
 *
 * The definition is registered once per host process; editing
 * `presets/kagari/agent.cordis.yml` takes effect on the next dsh start.
 * @param ctx - host context carrying the agent-preset registry.
 */
export async function* apply(ctx) {
  yield await ctx.agentPresets.register(loadPreset());
}
