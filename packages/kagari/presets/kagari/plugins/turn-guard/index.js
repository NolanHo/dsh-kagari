/**
 * `kagari-turn-guard` — prevent premature turn closure while direct children
 * or background jobs are still running, without burning redundant turns on long
 * or nearly-done work.
 *
 * Design:
 * 1. **Smart bypass**: if the parent already waited through a timed-out
 *    `wait_agent` (for children) or timed-out `job_output(wait)` (for jobs) in
 *    this turn, or every running child/job has crossed `longRunningMs` without
 *    a fresh dispatch, let the turn close cleanly so settlement/completion
 *    notices open the next turn.
 * 2. **Grace wait (`graceMs`)**: before steering a reminder, wait briefly for
 *    `subagent/end`, `jobs` settlement, or next-step inbox arrival
 *    (`agent/inbox/inserted`). Nearly-finished work lands straight in the inbox
 *    and continues the turn with zero guard noise and zero extra LLM round trips.
 * 3. **Unambiguous factual steer**: when the grace expires and children or jobs
 *    still run, steer one concise notice listing each active child/job with its
 *    observed elapsed time and valid actions, without contradictory "end the
 *    turn" instructions.
 * 4. **Bounded fail-safe**: still nudges at most once per turn, exempts
 *    `dsh-mnemon` background subagents (`mnemon-*`), and fails open on query
 *    errors so a wedged child or job can never hold a session hostage.
 *
 * Derived from omdsh-dev/dsh-better-dsh `packages/dsh-better-subagent`
 * (`child-exit-guard`). Apache-2.0; see NOTICE.
 */

import crypto from "node:crypto";
import { attachChildProgress, liveChildProgress } from "../lib/child-progress.js";
import { isHeldJob } from "../lib/held-jobs.js";
import { isMnemonAgentId, isMnemonManagedAgent } from "../lib/mnemon.js";
import { childStatus, directChildren } from "../lib/subagents.js";
import {
  clearChildStarted,
  clearJobWaitTimedOut,
  clearWaitTimedOut,
  getChildStartedAt,
  getJobWaitTimedOutAt,
  getLastJobStartedAt,
  getLastSpawnAt,
  getWaitTimedOutAt,
  recordChildStarted,
  recordJobStarted,
} from "../lib/turn-wait-state.js";

export const name = "kagari-turn-guard";

export const inject = ["agents", "subagents"];

export const DEFAULTS = {
  enabled: true,
  maxChildrenInNotice: 8,
  /** Brief grace wait before steering; 0 disables the grace wait. */
  graceMs: 10_000,
  /** Children older than this are treated as long-running async work. */
  longRunningMs: 600_000,
};

/**
 * Format elapsed runtime compactly (`42s`, `3m12s`).
 * @param {number} ms
 * @returns {string}
 */
function formatElapsed(ms) {
  const total = Math.max(0, Math.round(ms / 1_000));
  const minutes = Math.floor(total / 60);
  if (minutes === 0) return `${total}s`;
  return `${minutes}m${String(total % 60).padStart(2, "0")}s`;
}

/**
 * A child is running when `childStatus` says so.
 * @param {object} ctx - preset context.
 * @param {object} child - one direct-child catalog entry.
 * @returns {boolean}
 */
export function isRunning(ctx, child) {
  if (isMnemonAgentId(child?.id)) return false;
  return childStatus(ctx, child) === "running";
}

/**
 * List running/stopping background jobs owned by `agentId`, failing open when
 * the host jobs service is absent.
 * @param {object} ctx
 * @param {string} agentId
 * @returns {object[]}
 */
export function activeJobs(ctx, agentId) {
  const jobs = typeof ctx.get === "function" ? ctx.get("jobs") : undefined;
  if (jobs === undefined || typeof jobs.list !== "function") return [];
  try {
    const list = jobs.list(agentId);
    if (!Array.isArray(list)) return [];
    return list.filter(
      (job) =>
        (job?.status === "running" || job?.status === "stopping") &&
        job?.held !== true &&
        !isHeldJob(jobs, job?.id),
    );
  } catch {
    return [];
  }
}

/**
 * Build the factual steer notice (model-visible and logged).
 * @param {object[]} running - running direct-child entries.
 * @param {number} shown - how many children/jobs the notice names.
 * @param {string} id - message id.
 * @param {{ now?: number, startedAt?: (childId: string) => number | undefined, progressOf?: (childId: string) => { phase?: string, phaseStartedAt?: number } | undefined, runningJobs?: object[] }} [timing]
 * @returns {object} a user-role plugin notice.
 */
export function buildGuardNotice(running, shown, id, timing = {}) {
  const now = timing.now ?? Date.now();
  const runningJobs = Array.isArray(timing.runningJobs) ? timing.runningJobs : [];
  const named = running.slice(0, shown);
  const moreChildren =
    running.length > named.length ? ` (+${running.length - named.length} more)` : "";
  const childLines = named.map((child) => {
    const alias =
      typeof child.name === "string" && child.name !== ""
        ? child.name
        : typeof child.path === "string" && child.path !== ""
          ? child.path
          : undefined;
    const identity =
      alias !== undefined && alias !== child.id ? `${alias} (${child.id})` : child.id;
    const label =
      typeof child.label === "string" && child.label !== "" && child.label !== alias
        ? ` ${child.label}`
        : "";
    const since = timing.startedAt?.(child.id);
    const runtime = typeof since === "number" ? ` · running ${formatElapsed(now - since)}` : "";
    const progress = timing.progressOf?.(child.id);
    const phase =
      typeof progress?.phase === "string" && progress.phase !== ""
        ? ` · phase: ${progress.phase}${
            typeof progress.phaseStartedAt === "number"
              ? ` (${formatElapsed(now - progress.phaseStartedAt)})`
              : ""
          }`
        : "";
    return `- ${identity}${label}${runtime}${phase}`;
  });
  const namedJobs = runningJobs.slice(0, shown);
  const moreJobs =
    runningJobs.length > namedJobs.length
      ? ` (+${runningJobs.length - namedJobs.length} more)`
      : "";
  const jobLines = namedJobs.map((job) => {
    const kind = typeof job.kind === "string" && job.kind !== "" ? `[${job.kind}] ` : "";
    const label = typeof job.label === "string" && job.label !== "" ? ` ${job.label}` : "";
    const runtime =
      typeof job.startedAt === "number" ? ` · running ${formatElapsed(now - job.startedAt)}` : "";
    const detail = typeof job.detail === "string" && job.detail !== "" ? ` · ${job.detail}` : "";
    return `- job ${job.id} ${kind}${label.trim()}${runtime}${detail}`.replace(/\s+/gu, " ");
  });
  const waitRefs = named.map((child) =>
    typeof child.name === "string" && child.name !== "" ? child.name : child.id,
  );
  const firstJobId = namedJobs[0]?.id;

  // 中文：清晰无矛盾的守卫通知——同时覆盖在途子代理与后台作业（按实际在途集合渲染），
  // 列出名称/ID/已运行时长与实时阶段，并给出明确有效动作（继续独立工作、无阻塞检查、
  // 事件驱动等待、或主动终止），不再出现「一边拦住、一边叫模型结束本轮」的矛盾措辞。
  const headerLine =
    runningJobs.length === 0
      ? `kagari turn guard: ${running.length} direct subagent(s) are still running${moreChildren}. Do not hand off an incomplete turn while they are active.`
      : running.length === 0
        ? `kagari turn guard: ${runningJobs.length} background job(s) are still running${moreJobs}. Do not hand off an incomplete turn while they are active.`
        : `kagari turn guard: ${running.length} direct subagent(s)${moreChildren} and ${runningJobs.length} background job(s)${moreJobs} are still running. Do not hand off an incomplete turn while they are active.`;
  const summaryParts = [];
  if (running.length > 0) summaryParts.push(`${running.length} subagent(s)`);
  if (runningJobs.length > 0) summaryParts.push(`${runningJobs.length} job(s)`);

  const lines = [
    headerLine,
    "",
    ...childLines,
    ...jobLines,
    "",
    "Choose one action:",
    "- Continue independent work that does not depend on their output.",
    ...(waitRefs.length > 0
      ? [
          `- Inspect incremental progress without blocking: list_agents({ agent: ${JSON.stringify(waitRefs[0])} }).`,
          `- Wait for their settlement or questions with wait_agent({ agent: ${JSON.stringify(waitRefs)} }).`,
          "- Stop a wedged or unneeded child with interrupt_agent.",
        ]
      : []),
    ...(typeof firstJobId === "string"
      ? [
          `- Collect or wait for a job with job_output({ job_id: ${JSON.stringify(firstJobId)}, wait: true }) (or use match for a ready condition).`,
          `- Stop a wedged or unneeded job with job_kill({ job_id: ${JSON.stringify(firstJobId)} }).`,
        ]
      : []),
  ];
  const text = lines.join("\n");
  return {
    role: "user",
    id,
    content: [{ type: "text", text }],
    source: {
      kind: "plugin:kagari-turn-guard",
      form: "notice",
      summary: `kagari turn guard: ${summaryParts.join(" and ")} still running`,
    },
  };
}

/**
 * Wait briefly for a child settlement, a job settlement, or a parent next-step inbox event.
 * @returns {Promise<"inbox" | "child-ended" | "job-ended" | "timeout" | "aborted">}
 */
function waitGrace(
  graceMs,
  parentId,
  childIds,
  jobIds,
  childWaiters,
  jobWaiters,
  inboxWaiters,
  signal,
) {
  if (!(graceMs > 0)) return Promise.resolve("timeout");
  if (signal?.aborted) return Promise.resolve("aborted");
  return new Promise((resolve) => {
    let done = false;
    const cleanup = () => {
      done = true;
      clearTimeout(timer);
      childWaiters.delete(onChildEnd);
      jobWaiters.delete(onJobEnd);
      const set = inboxWaiters.get(parentId);
      if (set !== undefined) {
        set.delete(onInbox);
        if (set.size === 0) inboxWaiters.delete(parentId);
      }
      signal?.removeEventListener?.("abort", onAbort);
    };
    const finish = (outcome) => {
      if (done) return;
      cleanup();
      resolve(outcome);
    };
    const onChildEnd = (childId) => {
      if (childIds.has(childId)) finish("child-ended");
    };
    const onJobEnd = (jobId) => {
      if (jobIds.has(jobId)) finish("job-ended");
    };
    const onInbox = () => finish("inbox");
    const onAbort = () => finish("aborted");
    const timer = setTimeout(() => finish("timeout"), graceMs);
    timer.unref?.();
    childWaiters.add(onChildEnd);
    jobWaiters.add(onJobEnd);
    const set = inboxWaiters.get(parentId) ?? new Set();
    set.add(onInbox);
    inboxWaiters.set(parentId, set);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/**
 * @param ctx - preset context.
 * @param config - `enabled`, `maxChildrenInNotice`, `graceMs`, `longRunningMs`.
 */
export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config };
  attachChildProgress(ctx);
  /** agentId -> the turn number that already received a nudge. */
  const nudged = new Map();
  /** Live grace-wait listeners notified on `subagent/end`. */
  const childEndWaiters = new Set();
  /** Live grace-wait listeners notified on `jobs` settlement. */
  const jobEndWaiters = new Set();
  /** parentId -> live grace-wait listeners notified on next-step inbox arrival. */
  const inboxWaiters = new Map();

  const shouldBypassChildrenForLongRunning = (agentId, running, now) => {
    if (!(settings.longRunningMs > 0)) return false;
    const lastSpawn = getLastSpawnAt(ctx.agents, agentId);
    if (typeof lastSpawn === "number" && now - lastSpawn < settings.longRunningMs) return false;
    for (const child of running) {
      const startedAt = getChildStartedAt(ctx.agents, child.id);
      if (typeof startedAt !== "number" || now - startedAt < settings.longRunningMs) return false;
    }
    return true;
  };

  const shouldBypassJobsForLongRunning = (agentId, runningJobs, now) => {
    if (!(settings.longRunningMs > 0)) return false;
    const lastJob = getLastJobStartedAt(ctx.agents, agentId);
    if (typeof lastJob === "number" && now - lastJob < settings.longRunningMs) return false;
    for (const job of runningJobs) {
      const startedAt = job?.startedAt;
      if (typeof startedAt !== "number" || now - startedAt < settings.longRunningMs) return false;
    }
    return true;
  };

  const guard = async (payload) => {
    if (settings.enabled !== true) return;
    const agent = payload?.agent;
    if (agent === undefined || payload?.signal?.aborted) return;
    if (isMnemonManagedAgent(agent)) return;
    const signal = payload.signal ?? AbortSignal.timeout(Math.max(2_000, settings.graceMs + 2_000));
    let children = await directChildren(ctx, agent.id, signal);
    let running = children.filter((child) => isRunning(ctx, child));
    let runningJobs = activeJobs(ctx, agent.id);
    if (running.length === 0 && runningJobs.length === 0) {
      nudged.delete(agent.id);
      return;
    }

    const now = Date.now();
    // Evaluate smart bypasses independently for children and jobs:
    // - timed-out `wait_agent` / longRunning children bypass children
    // - timed-out `job_output(wait)` / longRunning jobs bypass jobs
    const childTimedOut =
      running.length > 0 && getWaitTimedOutAt(ctx.agents, agent.id) !== undefined;
    const childLongRunning =
      running.length > 0 && shouldBypassChildrenForLongRunning(agent.id, running, now);
    const jobTimedOut =
      runningJobs.length > 0 && getJobWaitTimedOutAt(ctx.agents, agent.id) !== undefined;
    const jobLongRunning =
      runningJobs.length > 0 && shouldBypassJobsForLongRunning(agent.id, runningJobs, now);

    const childrenBypassed = running.length === 0 || childTimedOut || childLongRunning;
    const jobsBypassed = runningJobs.length === 0 || jobTimedOut || jobLongRunning;

    if (childrenBypassed && jobsBypassed) {
      const reasons = [];
      if (childTimedOut) reasons.push("timed-out wait_agent");
      else if (childLongRunning) reasons.push("long-running children");
      if (jobTimedOut) reasons.push("timed-out job_output");
      else if (jobLongRunning) reasons.push("long-running jobs");
      ctx.logger?.warn?.(
        `kagari turn guard: allowing turn ${payload.turn} to end (${reasons.join(", ")}; ${running.length} child(ren), ${runningJobs.length} job(s) still running)`,
      );
      return;
    }

    // Only keep the non-bypassed half in the grace wait / steer notice.
    let gatedChildren = childrenBypassed ? [] : running;
    let gatedJobs = jobsBypassed ? [] : runningJobs;

    // Bounded fail-safe: nudge at most once per turn.
    if (nudged.get(agent.id) === payload.turn) {
      ctx.logger?.warn?.(
        `kagari turn guard: ${gatedChildren.length} child(ren) and ${gatedJobs.length} job(s) still running after the nudge; allowing turn ${payload.turn} to end`,
      );
      return;
    }

    // Grace wait: give nearly-finished children/jobs a short window to settle
    // and land their notice directly in the inbox before spending another LLM step.
    if (settings.graceMs > 0) {
      const outcome = await waitGrace(
        settings.graceMs,
        agent.id,
        new Set(gatedChildren.map((child) => child.id)),
        new Set(gatedJobs.map((job) => job.id)),
        childEndWaiters,
        jobEndWaiters,
        inboxWaiters,
        payload.signal,
      );
      if (outcome === "aborted" || payload.signal?.aborted) return;
      if (outcome === "inbox") return;
      if (gatedChildren.length > 0) {
        children = await directChildren(ctx, agent.id, signal);
        gatedChildren = children.filter((child) => isRunning(ctx, child));
      }
      if (gatedJobs.length > 0) {
        gatedJobs = activeJobs(ctx, agent.id);
      }
      if (gatedChildren.length === 0 && gatedJobs.length === 0) {
        nudged.delete(agent.id);
        return;
      }
    }

    if (payload.signal?.aborted) return;
    agent.steer(
      buildGuardNotice(gatedChildren, settings.maxChildrenInNotice, crypto.randomUUID(), {
        startedAt: (childId) => getChildStartedAt(ctx.agents, childId),
        progressOf: (childId) => liveChildProgress(ctx, childId),
        runningJobs: gatedJobs,
      }),
    );
    nudged.set(agent.id, payload.turn);
  };

  ctx.effect(() => {
    const offStopping = ctx.on("agent/turn-stopping", (payload) =>
      guard(payload).catch((error) => {
        ctx.logger?.warn?.(
          `kagari turn guard skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
      }),
    );
    const offStart = ctx.on("subagent/start", (info) => {
      if (typeof info?.id !== "string" || isMnemonAgentId(info.id)) return;
      recordChildStarted(ctx.agents, info.parentId, info.id);
    });
    const offEnd = ctx.on("subagent/end", (info) => {
      if (typeof info?.id !== "string") return;
      clearChildStarted(ctx.agents, info.id);
      for (const notify of Array.from(childEndWaiters)) notify(info.id);
    });
    const jobs = typeof ctx.get === "function" ? ctx.get("jobs") : undefined;
    const offJobs = jobs?.events?.subscribe?.({ owners: "scope" }, (event) => {
      if (
        event?.type === "registered" &&
        event.job !== undefined &&
        event.job.held !== true &&
        !isHeldJob(jobs, event.job.id)
      ) {
        recordJobStarted(ctx.agents, event.job.owner, event.job.startedAt ?? Date.now());
      } else if (event?.type === "settled" && typeof event.job?.id === "string") {
        for (const notify of Array.from(jobEndWaiters)) notify(event.job.id);
      }
    });
    const offInbox = ctx.on("agent/inbox/inserted", ({ agent: recipient, target } = {}) => {
      if (recipient === undefined || typeof recipient.id !== "string") return;
      if (target !== undefined && target !== "next-step") return;
      for (const notify of Array.from(inboxWaiters.get(recipient.id) ?? [])) notify();
    });
    const offStatus = ctx.on("agent/status", ({ agent, status } = {}) => {
      if (agent === undefined || typeof agent.id !== "string") return;
      if (status !== "running") {
        nudged.delete(agent.id);
        clearWaitTimedOut(ctx.agents, agent.id);
        clearJobWaitTimedOut(ctx.agents, agent.id);
      }
    });
    return () => {
      offStopping?.();
      offStart?.();
      offEnd?.();
      offJobs?.();
      offInbox?.();
      offStatus?.();
      nudged.clear();
      childEndWaiters.clear();
      jobEndWaiters.clear();
      inboxWaiters.clear();
    };
  }, "kagari-turn-guard.stopping");
}
