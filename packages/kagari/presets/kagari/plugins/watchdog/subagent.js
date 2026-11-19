/**
 * `kagari-watchdog:subagent` — turn-end watchdog for direct children.
 *
 * After a parent Agent becomes idle, any direct child still running gets one
 * reminder after `graceMs`. The notice tells the parent to use the blocking
 * `wait_agent` call. This is a parallel in-process policy, not a scheduler
 * task; completion notices remain authoritative.
 */

import { directChildren } from "../lib/subagents.js";
import { lastReadAt } from "../lib/state.js";

export const name = "kagari-watchdog:subagent";

export const inject = ["agents", "subagents"];

const DEFAULTS = {
  enabled: true,
  graceMs: 60_000,
  tickMs: 15_000,
  maxChildrenInNotice: 8,
};

/**
 * @param ctx - preset context.
 * @param config - `graceMs`, `tickMs`, and `maxChildrenInNotice`.
 */
export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config };
  // The preset turn guard owns this policy when it is on: it stops the turn
  // from ending at all, so a post-hoc reminder would only double-nudge.
  if (settings.enabled !== true) return undefined;
  const idleEpochs = new Map();

  const rememberParent = async (parentId) => {
    const parent = ctx.agents.get(parentId);
    if (parent === undefined || parent.status !== "idle" || idleEpochs.has(parentId)) return;
    idleEpochs.set(parentId, { idleAt: Date.now(), reminded: false });
  };

  ctx.effect(
    () =>
      ctx.on("agent/status", ({ agent, status }) => {
        if (status !== "idle") {
          idleEpochs.delete(agent.id);
          return;
        }
        if (!idleEpochs.has(agent.id))
          idleEpochs.set(agent.id, { idleAt: Date.now(), reminded: false });
      }),
    "kagari-watchdog:subagent.status",
  );

  ctx.effect(
    () =>
      ctx.on("subagent/start", (info) => {
        const child = ctx.agents.get(info?.id);
        const parentId = child?.session?.header?.parentSession;
        if (typeof parentId === "string") void rememberParent(parentId);
      }),
    "kagari-watchdog:subagent.start",
  );

  const check = async () => {
    const now = Date.now();
    for (const [parentId, epoch] of idleEpochs) {
      const parent = ctx.agents.get(parentId);
      if (parent === undefined || parent.status !== "idle") {
        idleEpochs.delete(parentId);
        continue;
      }
      if (epoch.reminded || now - epoch.idleAt < settings.graceMs) continue;
      let children;
      try {
        children = await directChildren(ctx, parentId, AbortSignal.timeout(2_000));
      } catch {
        continue;
      }
      const running = children.filter((child) => {
        const live = ctx.agents.get(child.id);
        const active = live?.status === "running" || child.activity === "running";
        const readAt = lastReadAt(child.id);
        return active && !(readAt !== undefined && readAt >= epoch.idleAt);
      });
      if (running.length === 0) {
        idleEpochs.delete(parentId);
        continue;
      }
      const shown = running.slice(0, settings.maxChildrenInNotice);
      const ids = shown.map((child) => child.id);
      const more = running.length > shown.length ? ` (+${running.length - shown.length} more)` : "";
      const message = {
        role: "user",
        id: crypto.randomUUID(),
        content: [
          {
            type: "text",
            text: [
              `kagari watchdog: parent turn ended ${Math.floor((now - epoch.idleAt) / 1000)}s ago; ${running.length} subagent(s) still running${more}.`,
              "",
              ...shown.map((child) => `- ${child.id} ${child.label ?? ""}`.trimEnd()),
              "",
              `Call wait_agent({ agent_id: ${JSON.stringify(ids)} }) to block until any child settles (the window floors at 300000ms). This is a blocking wait, not a poll; the next parent turn end re-arms this watch.`,
            ].join("\n"),
          },
        ],
        source: {
          kind: "plugin:kagari-watchdog:subagent",
          form: "notice",
          summary: `kagari watchdog: ${running.length} subagent(s) still running`,
        },
      };
      try {
        if (parent.status === "idle") parent.followup(message);
        else parent.inject(message);
      } catch {
        continue;
      }
      epoch.reminded = true;
    }
  };

  if (settings.managedTimer !== false) {
    const timer = setInterval(() => void check(), settings.tickMs);
    timer.unref?.();
    ctx.effect(() => () => clearInterval(timer), "kagari-watchdog:subagent.timer");
  }
  return { check };
}
