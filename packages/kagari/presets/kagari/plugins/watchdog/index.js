/**
/**
 * `kagari-watchdog` — one preset row for the job and stalled-turn policies.
 *
 * The subagent reminder and the progress heartbeat are gone: the turn guard
 * holds a parent that still has running children, and the settlement notice
 * carries the result, so a second observer of the same child only repeats what
 * the host already delivers. What stays here observes work the host does not
 * narrate: background jobs, and a turn that stopped appending records.
 */

import { apply as applyJob, inject as jobInject, name as jobName } from "../job-watchdog/index.js";
import { apply as applyStalled, inject as stalledInject, name as stalledName } from "./stalled.js";

export const name = "kagari-watchdog";

/**
 * Mount the watchdog policies as child plugins.
 * @param ctx - preset context.
 * @param config - `job` and `stalled` policy config plus `tickMs`.
 */
export async function apply(ctx, config = {}) {
  const policies = [];
  const mount = async (name, inject, policyApply, policyConfig) => {
    await ctx.plugin({
      name,
      inject,
      apply: (child) => {
        const policy = policyApply(child, { ...policyConfig, managedTimer: false });
        if (policy !== undefined) policies.push(policy);
      },
    });
  };
  await mount(jobName, jobInject, applyJob, config.job ?? {});
  // The stalled policy is main's own addition and stays: it covers a turn that
  // never ends, which the turn guard cannot (the guard only refuses to leave a
  // turn while children run).
  await mount(stalledName, stalledInject, applyStalled, config.stalled ?? {});
  const tickMs = config.tickMs ?? 15_000;
  const timer = setInterval(() => {
    for (const policy of policies) Promise.resolve(policy.check?.()).catch(() => undefined);
  }, tickMs);
  timer.unref?.();
  ctx.effect(() => () => clearInterval(timer), "kagari-watchdog.timer");
}
