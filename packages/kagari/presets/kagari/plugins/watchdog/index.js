/**
 * `kagari-watchdog` — one preset row for the job watchdog policy.
 *
 * It used to carry a subagent reminder and a progress heartbeat as well. Both
 * are gone: the turn guard holds a parent that still has running children, and
 * the settlement notice carries the result, so a second observer of the same
 * child only repeats what the host already delivers. What stays here is the
 * job policy, which observes background jobs the host does not narrate.
 */

import { apply as applyJob, inject as jobInject, name as jobName } from "../job-watchdog/index.js";

export const name = "kagari-watchdog";

/**
 * Mount the watchdog policies as child plugins.
 * @param ctx - preset context.
 * @param config - `job` policy config plus `tickMs`.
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
  const tickMs = config.tickMs ?? 15_000;
  const timer = setInterval(() => {
    for (const policy of policies) Promise.resolve(policy.check?.()).catch(() => undefined);
  }, tickMs);
  timer.unref?.();
  ctx.effect(() => () => clearInterval(timer), "kagari-watchdog.timer");
}
