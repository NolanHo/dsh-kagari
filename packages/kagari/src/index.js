import { loadPresets } from "./preset.js";

/** Bundle row id; also the preset's stable agent-preset id. */
export const name = "kagari";

/** The preset registry must be mounted before this row can register. */
export const inject = ["agentPresets"];

/**
 * Register the kagari (篝火) agent preset and its PTC variant.
 *
 * Definitions are registered once per host process; editing
 * `presets/kagari/agent.cordis.yml` takes effect on the next dsh start. The
 * variant is a separate preset id rather than a mode flag, because a session
 * keeps its preset for its whole life and the comparison needs both alive at
 * once.
 * @param ctx - host context carrying the agent-preset registry.
 */
export async function* apply(ctx, config = {}) {
  for (const definition of loadPresets(config)) yield await ctx.agentPresets.register(definition);
}
