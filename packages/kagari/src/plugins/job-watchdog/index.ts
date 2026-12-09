/**
 * `kagari-watchdog:job` — default job watchdog.
 *
 * Every job owned by this composition gets a policy when it is registered, so
 * the model does not have to opt in: a job it forgets is still observed. The
 * policy carries the expected lifetime (`durationMs`) and longest silence
 * (`quietMs`); both use the deployment defaults. There is no separate
 * model-facing watchdog override: explicit external pushes belong to the
 * scheduler.
 *
 * Two facts, each once per job until its condition changes:
 * - `silent`: `now - lastActivityAt >= quietMs` — the producer went quiet;
 * - `deadline`: `now - startedAt >= durationMs` — it outlived the expectation.
 *
 * Nothing periodic, and nothing about results: the host's completion notice
 * owns those, and it already wakes an idle parent. Codex's `exec_command`
 * never narrates a running command (it hands back a session id and the model
 * decides when to look), and omp delivers a background job's *result* as a new
 * turn rather than pushing its status. A timer that repeats "still running"
 * is noise in both designs, so it is not here either.
 *
 * Each alert type is one-shot per job until its condition changes (W14): new
 * output or a `job_output` read/wait re-arms it. There is no cooldown. After
 * `wakeBudget` notices without a read, delivery degrades to step-boundary
 * re-derivation.
 *
 * The output threshold counters are advisory: a `job_output` call clears them
 * and resets the stall timer, even though `kagari-jobs` owns the model's
 * consuming cursor.
 * @module plugins/job-watchdog
 */

import type {
  AgentLike,
  Disposer,
  JobEventLike,
  KagariContext,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { scopeKeyOf } from "../lib/cordis-identity.ts";
import type { ScopeBinding } from "../lib/host-services.ts";
import {
  createJobWatchdogController,
  hostStateFor,
  type JobWatchdogConfig,
  type JobWatchdogHandle,
  type PreStepDecision,
  resolveJobWatchdogSettings,
  TICK_MS,
  unmountScopeListeners,
  type WatchdogMember,
} from "./controller.ts";

export type { JobWatchdogConfig, JobWatchdogHandle };

export const name = "kagari-watchdog:job";

// `tools/result` is scoped to `Scoped<ToolsService>` in DSH, so declaring
// `"tools"` in `inject` is required for this plugin to observe `bash` /
// `job_output` / `job_bypass` outcomes in live sessions.
export const inject = ["jobs", "agents", "tools"];

export function apply(rootCtx: KagariContext, config: JobWatchdogConfig = {}): JobWatchdogHandle {
  const settings = resolveJobWatchdogSettings(config);
  const hostState = hostStateFor(rootCtx);
  const controller = createJobWatchdogController(hostState, settings);

  const mountScopeListeners = (binding: ScopeBinding, scopeCtx: KagariContext): void => {
    binding.owner = scopeCtx;
    const disposers: Disposer[] = [];

    const offJobEvents = scopeCtx.jobs?.events?.subscribe(
      { owners: "scope" },
      (event: JobEventLike) => controller.handleJobEvent(scopeCtx, event),
    );
    if (typeof offJobEvents === "function") disposers.push(offJobEvents);

    if (typeof scopeCtx.on === "function") {
      const push = (off: Disposer | undefined): void => {
        if (typeof off === "function") disposers.push(off);
      };
      // Alias as `ctx` locally so static host-surface checks (`check-surface.mjs`)
      // observe every subscribed DSH event directly on `.on(...)`.
      const bindEvents = (ctx: KagariContext): void => {
        if (typeof ctx.on !== "function") return;
        push(
          ctx.on(
            "tools/pre-execute",
            (exec: ToolExecLike | undefined, next: () => Promise<unknown>) =>
              controller.handlePreExecute(exec, next),
          ),
        );
        push(
          ctx.on("tools/result", (exec: ToolExecLike, result: ToolResultLike) =>
            controller.handleToolResult(ctx, exec, result),
          ),
        );
        push(
          ctx.on(
            "agent/inbox/claimed",
            (payload?: {
              readonly agent?: AgentLike;
              readonly message?: { readonly id?: string };
            }) => controller.clearPendingNotice(payload?.agent, payload?.message),
          ),
        );
        push(
          ctx.on(
            "agent/inbox/discarded",
            (payload?: {
              readonly agent?: AgentLike;
              readonly message?: { readonly id?: string };
            }) => controller.clearPendingNotice(payload?.agent, payload?.message),
          ),
        );
        push(
          ctx.on(
            "agent/pre-step",
            ({ agent }: { readonly agent: AgentLike }, next: () => Promise<PreStepDecision>) =>
              controller.handlePreStep(scopeCtx, agent, next),
          ),
        );
      };
      bindEvents(scopeCtx);
    }

    binding.disposers = disposers;
  };

  const scopeKey = scopeKeyOf(rootCtx);
  let binding = hostState.scopeBindings.get(scopeKey);
  if (binding === undefined) {
    binding = { callers: new Set(), owner: undefined, disposers: [] };
    hostState.scopeBindings.set(scopeKey, binding);
  }
  binding.callers.add(rootCtx);
  if (binding.owner === undefined) {
    mountScopeListeners(binding, rootCtx);
  }

  const member: WatchdogMember = { ctx: rootCtx, settings };
  hostState.members.add(member);
  if (hostState.leader === undefined) {
    hostState.leader = member;
  }

  const check = (): void => controller.runCheck(rootCtx, member);

  if (config.managedTimer !== false) {
    const timer = setInterval(check, TICK_MS);
    timer.unref?.();
    rootCtx.effect?.(() => () => clearInterval(timer), "kagari-watchdog:job.timer");
  }

  const activeBinding = binding;
  rootCtx.effect?.(
    () => () => {
      activeBinding.callers.delete(rootCtx);
      if (activeBinding.owner === rootCtx) {
        unmountScopeListeners(activeBinding);
        const nextOwner = activeBinding.callers.values().next().value;
        if (nextOwner !== undefined) {
          mountScopeListeners(activeBinding, nextOwner);
        }
      }
      if (activeBinding.callers.size === 0) {
        unmountScopeListeners(activeBinding);
        hostState.scopeBindings.delete(scopeKey);
      }
      hostState.members.delete(member);
      if (hostState.leader === member) {
        hostState.leader = hostState.members.values().next().value;
      }
      if (hostState.members.size === 0) {
        for (const policy of hostState.policies.values()) policy.abort?.abort();
        hostState.policies.clear();
        hostState.activeWaits.clear();
      }
    },
    "kagari-watchdog:job.lifecycle",
  );

  return { check };
}
