/**
 * `kagari-watchdog` — one preset row for the job and stalled-turn policies.
 *
 * The subagent reminder and the progress heartbeat are gone: the turn guard
 * holds a parent that still has running children, and the settlement notice
 * carries the result, so a second observer of the same child only repeats what
 * the host already delivers. What stays here observes work the host does not
 * narrate: background jobs, and a turn that stopped appending records.
 * @module plugins/watchdog
 */

import type { KagariContext } from "../../types/dsh.ts";
import {
  apply as applyJob,
  inject as jobInject,
  name as jobName,
  type JobWatchdogConfig,
} from "../job-watchdog/index.ts";
import {
  apply as applyStalled,
  inject as stalledInject,
  name as stalledName,
  type StalledWatchdogConfig,
} from "./stalled.ts";

export const name = "kagari-watchdog";

export interface WatchdogConfig {
  readonly job?: JobWatchdogConfig;
  readonly stalled?: StalledWatchdogConfig;
  readonly tickMs?: number;
}

interface WatchdogPolicyHandle {
  readonly check?: () => unknown;
}

/**
 * Mount the watchdog policies as child plugins.
 * @param ctx - preset context.
 * @param config - `job` and `stalled` policy config plus `tickMs`.
 */
export async function apply(ctx: KagariContext, config: WatchdogConfig = {}): Promise<void> {
  const policies: WatchdogPolicyHandle[] = [];
  const mount = async <TConfig extends object>(
    policyName: string,
    policyInject: readonly string[],
    policyApply: (
      child: KagariContext,
      cfg: TConfig & { readonly managedTimer?: boolean },
    ) => WatchdogPolicyHandle | undefined,
    policyConfig: TConfig,
  ): Promise<void> => {
    await ctx.plugin?.({
      name: policyName,
      inject: policyInject,
      apply: (child: KagariContext) => {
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
    for (const policy of policies) {
      void Promise.resolve(policy.check?.()).catch(() => undefined);
    }
  }, tickMs);
  timer.unref?.();
  ctx.effect?.(() => () => clearInterval(timer), "kagari-watchdog.timer");
}
