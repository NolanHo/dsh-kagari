/**
 * `kagari-watchdog` — one preset row for the job, subagent, progress, and
 * stalled-turn watchdog policies.
 *
 * The policies stay separate modules because their observations differ; the
 * core owns the single composition point and forwards each policy's config.
 * The job and subagent policies are capped at a ten-minute notification gap;
 * longer observation belongs to an explicit monitor/scheduler policy. The
 * stalled policy reports one turn that stopped making progress; it can attempt
 * the cooperative cancel and record it, but it cannot end the turn.
 */

import { apply as applyJob, inject as jobInject, name as jobName } from "../job-watchdog/index.js";
import {
  apply as applyProgress,
  inject as progressInject,
  name as progressName,
} from "../heartbeat/index.js";
import { apply as applyStalled, inject as stalledInject, name as stalledName } from "./stalled.js";
import {
  apply as applySubagent,
  inject as subagentInject,
  name as subagentName,
} from "./subagent.js";

export const name = "kagari-watchdog";

/**
 * Mount the watchdog policies as child plugins.
 * @param ctx - preset context.
 * @param config - per-policy config: `job`, `subagent`, `progress`, `stalled`.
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
  await mount(subagentName, subagentInject, applySubagent, config.subagent ?? {});
  await mount(progressName, progressInject, applyProgress, config.progress ?? {});
  await mount(stalledName, stalledInject, applyStalled, config.stalled ?? {});
  const tickMs = config.tickMs ?? 15_000;
  const timer = setInterval(() => {
    for (const policy of policies) Promise.resolve(policy.check?.()).catch(() => undefined);
  }, tickMs);
  timer.unref?.();
  ctx.effect(() => () => clearInterval(timer), "kagari-watchdog.timer");
}
