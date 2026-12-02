/**
 * `kagari-turn-guard` — prevent premature turn closure while direct children
 * are still running, without burning redundant turns on long or nearly-done work.
 *
 * Design:
 * 1. **Smart bypass**: if the parent already waited through a timed-out
 *    `wait_agent` in this turn, or every running child has crossed
 *    `longRunningMs` without a fresh dispatch, let the turn close cleanly so
 *    the host's `delivery: "parent"` settlement notice opens the next turn.
 * 2. **Grace wait (`graceMs`)**: before steering a reminder, wait briefly for
 *    `subagent/end` or next-step inbox arrival (`agent/inbox/inserted`). A
 *    child that settles within a few seconds lands straight in the inbox and
 *    continues the turn with zero guard noise and zero extra LLM round trips.
 * 3. **Unambiguous factual steer**: when the grace expires and children still
 *    run, steer one concise notice listing each child's name, id, label, and
 *    observed elapsed time, naming the three valid actions (continue
 *    independent work, `wait_agent`, or `interrupt_agent`) without
 *    contradictory "end the turn" instructions.
 * 4. **Bounded fail-safe**: still nudges at most once per turn and fails open
 *    on query errors so a wedged child can never hold a session hostage.
 *
 * Derived from omdsh-dev/dsh-better-dsh `packages/dsh-better-subagent`
 * (`child-exit-guard`). Apache-2.0; see NOTICE.
 */

import crypto from "node:crypto";
import { attachChildProgress, liveChildProgress } from "../lib/child-progress.js";
import { childStatus, directChildren } from "../lib/subagents.js";
import {
  clearChildStarted,
  clearWaitTimedOut,
  getChildStartedAt,
  getLastSpawnAt,
  getWaitTimedOutAt,
  recordChildStarted,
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
  return childStatus(ctx, child) === "running";
}

/**
 * Build the factual steer notice (model-visible and logged).
 * @param {object[]} running - running direct-child entries.
 * @param {number} shown - how many children the notice names.
 * @param {string} id - message id.
 * @param {{ now?: number, startedAt?: (childId: string) => number | undefined, progressOf?: (childId: string) => { phase?: string, phaseStartedAt?: number } | undefined }} [timing]
 * @returns {object} a user-role plugin notice.
 */
export function buildGuardNotice(running, shown, id, timing = {}) {
  const now = timing.now ?? Date.now();
  const named = running.slice(0, shown);
  const more = running.length > named.length ? ` (+${running.length - named.length} more)` : "";
  const lines = named.map((child) => {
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
  const waitRefs = named.map((child) =>
    typeof child.name === "string" && child.name !== "" ? child.name : child.id,
  );
  // 中文：清晰无矛盾的守卫通知——列出在途子代理名称/ID/已运行时长与实时阶段
  // （llm-wait / llm-stream / tool:<name>），并给出四种有效动作（推进独立工作、
  // 用 list_agents 无阻塞看增量进展、调 wait_agent、或调 interrupt_agent），
  // 不再出现「一边拦住、一边叫模型结束本轮」的自相矛盾措辞。
  const text = [
    `kagari turn guard: ${running.length} direct subagent(s) are still running${more}. Do not hand off an incomplete turn while they are active.`,
    "",
    ...lines,
    "",
    "Choose one action:",
    "- Continue independent work that does not depend on their output.",
    ...(waitRefs.length > 0
      ? [
          `- Inspect incremental progress without blocking: list_agents({ agent: ${JSON.stringify(waitRefs[0])} }).`,
        ]
      : []),
    `- Wait for their settlement or questions with wait_agent({ agent: ${JSON.stringify(waitRefs)} }).`,
    "- Stop a wedged or unneeded child with interrupt_agent.",
  ].join("\n");
  return {
    role: "user",
    id,
    content: [{ type: "text", text }],
    source: {
      kind: "plugin:kagari-turn-guard",
      form: "notice",
      summary: `kagari turn guard: ${running.length} subagent(s) still running`,
    },
  };
}

/**
 * Wait briefly for either a child settlement or a parent next-step inbox event.
 * @returns {Promise<"inbox" | "child-ended" | "timeout" | "aborted">}
 */
function waitGrace(graceMs, parentId, childIds, waiters, inboxWaiters, signal) {
  if (!(graceMs > 0)) return Promise.resolve("timeout");
  if (signal?.aborted) return Promise.resolve("aborted");
  return new Promise((resolve) => {
    let done = false;
    const cleanup = () => {
      done = true;
      clearTimeout(timer);
      waiters.delete(onChildEnd);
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
    const onInbox = () => finish("inbox");
    const onAbort = () => finish("aborted");
    const timer = setTimeout(() => finish("timeout"), graceMs);
    timer.unref?.();
    waiters.add(onChildEnd);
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
  /** parentId -> live grace-wait listeners notified on next-step inbox arrival. */
  const inboxWaiters = new Map();

  const shouldBypassForLongRunning = (agentId, running, now) => {
    if (!(settings.longRunningMs > 0)) return false;
    const lastSpawn = getLastSpawnAt(ctx.agents, agentId);
    if (typeof lastSpawn === "number" && now - lastSpawn < settings.longRunningMs) return false;
    for (const child of running) {
      const startedAt = getChildStartedAt(ctx.agents, child.id);
      if (typeof startedAt !== "number" || now - startedAt < settings.longRunningMs) return false;
    }
    return true;
  };

  const guard = async (payload) => {
    if (settings.enabled !== true) return;
    const agent = payload?.agent;
    if (agent === undefined || payload?.signal?.aborted) return;
    const signal = payload.signal ?? AbortSignal.timeout(Math.max(2_000, settings.graceMs + 2_000));
    let children = await directChildren(ctx, agent.id, signal);
    let running = children.filter((child) => isRunning(ctx, child));
    if (running.length === 0) {
      nudged.delete(agent.id);
      return;
    }

    // Smart bypass 1: parent already waited through a timed-out `wait_agent` in
    // this turn (and did not spawn a new child after that wait).
    const timedOutAt = getWaitTimedOutAt(ctx.agents, agent.id);
    if (timedOutAt !== undefined) {
      ctx.logger?.warn?.(
        `kagari turn guard: allowing turn ${payload.turn} to end after a timed-out wait_agent (${running.length} child(ren) still running)`,
      );
      return;
    }

    // Smart bypass 2: every running child has crossed the long-running horizon.
    const now = Date.now();
    if (shouldBypassForLongRunning(agent.id, running, now)) {
      ctx.logger?.warn?.(
        `kagari turn guard: allowing turn ${payload.turn} to end; ${running.length} child(ren) are long-running`,
      );
      return;
    }

    // Bounded fail-safe: nudge at most once per turn.
    if (nudged.get(agent.id) === payload.turn) {
      ctx.logger?.warn?.(
        `kagari turn guard: ${running.length} child(ren) still running after the nudge; allowing turn ${payload.turn} to end`,
      );
      return;
    }

    // Grace wait: give nearly-finished children a short window to settle and
    // land their notice directly in the inbox before spending another LLM step.
    if (settings.graceMs > 0) {
      const outcome = await waitGrace(
        settings.graceMs,
        agent.id,
        new Set(running.map((child) => child.id)),
        childEndWaiters,
        inboxWaiters,
        payload.signal,
      );
      if (outcome === "aborted" || payload.signal?.aborted) return;
      if (outcome === "inbox") return;
      children = await directChildren(ctx, agent.id, signal);
      running = children.filter((child) => isRunning(ctx, child));
      if (running.length === 0) {
        nudged.delete(agent.id);
        return;
      }
    }

    if (payload.signal?.aborted) return;
    agent.steer(
      buildGuardNotice(running, settings.maxChildrenInNotice, crypto.randomUUID(), {
        startedAt: (childId) => getChildStartedAt(ctx.agents, childId),
        progressOf: (childId) => liveChildProgress(ctx, childId),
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
      if (typeof info?.id !== "string") return;
      recordChildStarted(ctx.agents, info.parentId, info.id);
    });
    const offEnd = ctx.on("subagent/end", (info) => {
      if (typeof info?.id !== "string") return;
      clearChildStarted(ctx.agents, info.id);
      for (const notify of Array.from(childEndWaiters)) notify(info.id);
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
      }
    });
    return () => {
      offStopping?.();
      offStart?.();
      offEnd?.();
      offInbox?.();
      offStatus?.();
      nudged.clear();
      childEndWaiters.clear();
      inboxWaiters.clear();
    };
  }, "kagari-turn-guard.stopping");
}
