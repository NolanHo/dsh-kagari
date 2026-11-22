/**
 * `kagari-turn-guard` — a turn may not end while a direct child is still
 * running.
 *
 * The host defines `agent/turn-stopping` as a serial listener whose blocking
 * result forces another step through `steer()`; the guard uses that hook to
 * steer one notice naming the running children and pointing at `wait_agent`.
 * This is the positive half of supervision: the parent never reaches an idle
 * turn with work in flight, so the settlement notice that carries the child's
 * text always lands inside a turn instead of behind an offline parent.
 *
 * Derived from omdsh-dev/dsh-better-dsh `packages/dsh-better-subagent`
 * (`child-exit-guard`): the turn-stopping hook, the steer notice, and the
 * fail-open posture. Changed here: the external-child liveness test falls back
 * to the catalog's `activity` (AgentPort children between turns have no live
 * Agent), and one steer per turn bounds the guard so a wedged child cannot
 * hold a turn open forever. Apache-2.0; see NOTICE.
 */

import crypto from "node:crypto";
import { childStatus, directChildren } from "../lib/subagents.js";

export const name = "kagari-turn-guard";

export const inject = ["agents", "subagents"];

const DEFAULTS = {
  enabled: true,
  maxChildrenInNotice: 8,
};

/**
 * A child is running when `childStatus` says so.
 *
 * This used to OR the live Agent with the catalog's `activity`, which disagreed
 * with what `list_agents` reported for the same child; the shared rule keeps the
 * guard and the roster telling the model the same story.
 * @param {object} ctx - preset context.
 * @param {object} child - one direct-child catalog entry.
 * @returns {boolean}
 */
export function isRunning(ctx, child) {
  return childStatus(ctx, child) === "running";
}

/**
 * Build the steer notice. It is model-visible and enters the session log.
 * @param {object[]} running - running direct-child entries.
 * @param {number} shown - how many children the notice names.
 * @param {string} id - message id.
 * @returns {object} a user-role plugin notice.
 */
export function buildGuardNotice(running, shown, id) {
  const named = running.slice(0, shown);
  const more = running.length > named.length ? ` (+${running.length - named.length} more)` : "";
  const text = [
    `kagari turn guard: this turn cannot end while ${running.length} direct subagent(s) are still running${more}.`,
    "",
    ...named.map((child) => `- ${child.id} ${child.label ?? ""}`.trimEnd()),
    "",
    `End the turn: each child's closing message arrives as the settlement notice and opens your next turn.`,
    `If this step truly needs the result now, block briefly with wait_agent({ agent: ${JSON.stringify(named.map((child) => child.id))} }) — ten minutes at most, then end the turn anyway.`,
    "If a child cannot finish, stop it with interrupt_agent instead of waiting it out.",
    "Ending the turn again with these children still running is allowed — the guard nudges once.",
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
 * @param ctx - preset context.
 * @param config - `enabled` and `maxChildrenInNotice`.
 */
export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config };
  /** agentId -> the turn number that already received a nudge. */
  const nudged = new Map();

  const guard = async (payload) => {
    if (settings.enabled !== true) return;
    const agent = payload?.agent;
    if (agent === undefined || payload?.signal?.aborted) return;
    const signal = payload.signal ?? AbortSignal.timeout(2_000);
    const children = await directChildren(ctx, agent.id, signal);
    const running = children.filter((child) => isRunning(ctx, child));
    if (running.length === 0) {
      nudged.delete(agent.id);
      return;
    }
    if (nudged.get(agent.id) === payload.turn) {
      // One nudge per turn. A child that is still running after the nudge is a
      // reason to let the owner decide, not to hold the turn hostage.
      ctx.logger?.warn?.(
        `kagari turn guard: ${running.length} child(ren) still running after the nudge; allowing turn ${payload.turn} to end`,
      );
      return;
    }
    if (payload.signal?.aborted) return;
    agent.steer(buildGuardNotice(running, settings.maxChildrenInNotice, crypto.randomUUID()));
    nudged.set(agent.id, payload.turn);
  };

  ctx.effect(
    () =>
      ctx.on("agent/turn-stopping", (payload) =>
        guard(payload).catch((error) => {
          // Fail open: a broken query or injection must release the turn rather
          // than wedge it.
          ctx.logger?.warn?.(
            `kagari turn guard skipped: ${error instanceof Error ? error.message : String(error)}`,
          );
        }),
      ),
    "kagari-turn-guard.stopping",
  );
}
