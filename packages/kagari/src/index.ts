import type { KagariContext } from "./types/dsh.ts";
import { loadPresets, type KagariDeploymentConfig } from "./preset.ts";
import { installTurnTimesRoute } from "./turn-times-route.ts";

/** Bundle row id; also the preset's stable agent-preset id. */
export const name = "kagari";

/** The preset registry must be mounted before this row can register. */
export const inject = ["agentPresets"] as const;

/**
 * Register the kagari (篝火) agent preset and its PTC variant.
 *
 * Definitions are registered once per host process; editing
 * `presets/kagari/agent.cordis.yml` takes effect on the next dsh start. The
 * variant is a separate preset id rather than a mode flag, because a session
 * keeps its preset for its whole life and the comparison needs both alive at
 * once.
 * @param ctx - host context carrying the agent-preset registry.
 * @param config - optional deployment overrides layered onto the portable preset.
 */
export async function* apply(
  ctx: KagariContext,
  config: KagariDeploymentConfig = {},
): AsyncGenerator<unknown, void, unknown> {
  const registry = ctx.agentPresets;
  if (registry === undefined) throw new Error("kagari: agentPresets service is unavailable");
  for (const definition of loadPresets(config)) {
    yield await registry.register(definition as unknown as Record<string, unknown>);
  }
  installTurnTimesRoute(ctx);
}
