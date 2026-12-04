/**
 * `kagari-watchdog:stalled` — phase-aware child turn monitor for both Native
 * DSH and AgentPort children.
 *
 * 中文说明：把运行中的子会话 turn 拆成 3 个精确阶段（`llm-wait`、`llm-stream`、
 * `tool:<name>`），对 Native 与 AgentPort 一视同仁采用两级策略：
 * 1. `llm-wait` / `tool:<name>`：**绝不按时间强杀**（例如 Codex 静默 reasoning 或
 *    长耗时工具调用）。满 `remindEveryMs`（默认 10 分钟）向父会话推送一次带增量
 *    进度摘要的提醒，引导父会话用 `list_agents({ agent })` 看详情并自主决定是否
 *    `interrupt_agent`；每次父会话检查或等待后重置提醒计时。
 * 2. `llm-stream`：流式输出已经开始，但中途超过 `streamStallMs`（默认 3 分钟）
 *    没有任何新 chunk/event 时，判定流/连接挂死，发起 `cancel({ kind: 'user' },
 *    { keepInbox: true })`、落 `plugin:kagari/turn-watchdog` 持久化记录并通知
 *    父会话；若 `escalateMs`（默认 1 分钟）后仍未关闭，上报一次 `cancel-ineffective`。
 */

import {
  attachChildProgress,
  inspectLiveChild,
  lastChildCheckedAt,
  liveChildProgress,
} from "../lib/child-progress.js";
import { formatDuration } from "../lib/duration.js";
import { isMnemonManagedAgent } from "../lib/mnemon.js";
import { isReviewChild } from "../lib/review-children.js";

export const name = "kagari-watchdog:stalled";

export const inject = ["agents"];

/** Durable record type written to the child's own session log on stream-stall cancel. */
const RECORD_TYPE = "plugin:kagari/turn-watchdog";

/** Notice source kind; the `plugin:` prefix marks a preset-originated message. */
const SOURCE_KIND = `plugin:${name}`;

/** Consecutive registry misses after which an entry is treated as gone. */
const MISS_LIMIT = 20;

const DEFAULTS = {
  /** Non-lethal parent check-in cadence for `llm-wait` and `tool:<name>` (10 min). */
  remindEveryMs: 600_000,
  /** Mid-stream freeze threshold for `llm-stream` auto-cancel (3 min). */
  streamStallMs: 180_000,
  /** Post-cancel escalation window (1 min). */
  escalateMs: 60_000,
  /** Only used when mounted standalone (`managedTimer` unset). */
  tickMs: 15_000,
};

/** Whole seconds, as the notices state durations. */
function seconds(ms) {
  return Math.floor(ms / 1000);
}

/** Compact delta summary line for the 10m parent check-in notice. */
function deltaSummary(inspection) {
  if (inspection === undefined) return "progress unavailable";
  const d = inspection.delta;
  const window = inspection.firstCheck
    ? "since turn start"
    : `since last check (${formatDuration(inspection.sinceLastCheckMs ?? 0)} ago)`;
  const parts = [
    `+${d.textChars} text chars`,
    ...(d.reasoningChars > 0 ? [`+${d.reasoningChars} reasoning chars`] : []),
    `+${d.toolCalls} tool calls`,
  ];
  return `${parts.join(", ")} ${window}`;
}

/**
 * @param ctx - preset context with the `agents` service.
 * @param {{ remindEveryMs?: number, streamStallMs?: number, stallMs?: number,
 *   escalateMs?: number, tickMs?: number, managedTimer?: boolean }} [config]
 * @returns {{ check: () => Promise<void> }} the tick the watchdog core drives.
 */
export function apply(ctx, config = {}) {
  // Explicit `stallMs: 0` disables the entire monitor (legacy off-switch).
  const disabled = config.stallMs === 0;
  const settings = {
    ...DEFAULTS,
    ...config,
    ...(disabled ? { remindEveryMs: 0, streamStallMs: 0 } : {}),
  };

  if (!(settings.remindEveryMs > 0) && !(settings.streamStallMs > 0)) {
    return { check: async () => {} };
  }

  attachChildProgress(ctx);

  /** Open turns by agent id; each entry is re-armed by the next `running` edge. */
  const turns = new Map();
  /** O(1) secondary index by session id to avoid O(N) scans on `session/event`. */
  const turnsBySession = new Map();

  const appendRecord = (agent, data) => {
    try {
      agent.session.append(RECORD_TYPE, data);
    } catch {
      // The host may close the session between observation and append.
    }
  };

  const notifyParent = (agent, text, summary) => {
    const parentId = agent.session?.header?.parentSession;
    if (typeof parentId !== "string" || parentId === "") return;
    const parent = ctx.agents.get(parentId);
    if (parent === undefined) return;
    const message = {
      role: "user",
      id: crypto.randomUUID(),
      content: [{ type: "text", text }],
      source: { kind: SOURCE_KIND, form: "notice", summary },
    };
    try {
      if (parent.status === "idle") parent.followup(message);
      else parent.inject(message);
    } catch {
      // A parent that rejects delivery already has the durable record.
    }
  };

  const watched = (agent) =>
    agent !== undefined &&
    agent.status === "running" &&
    !isMnemonManagedAgent(agent) &&
    !isReviewChild(agent.id) &&
    typeof agent.session?.header?.parentSession === "string" &&
    agent.session.header.parentSession !== "";

  const arm = (agent, at = Date.now()) => {
    const sessionId = agent.session?.id ?? agent.id;
    const record = {
      sessionId,
      startedAt: at,
      lastEventAt: at,
      lastRemindedAt: undefined,
      stalledMs: 0,
      misses: 0,
      cancelRequestedAt: undefined,
      escalatedAt: undefined,
    };
    turns.set(agent.id, record);
    turnsBySession.set(sessionId, record);
  };

  const disarm = (agentId) => {
    const record = turns.get(agentId);
    if (record === undefined) return;
    turns.delete(agentId);
    if (turnsBySession.get(record.sessionId) === record) {
      turnsBySession.delete(record.sessionId);
    }
  };

  const seededAt = Date.now();
  for (const agent of ctx.agents.list?.() ?? []) {
    if (watched(agent) && !turns.has(agent.id)) arm(agent, seededAt);
  }

  ctx.effect(
    () =>
      ctx.on("agent/status", ({ agent, status }) => {
        if (agent === undefined || typeof agent.id !== "string") return;
        if (status !== "running") {
          disarm(agent.id);
          return;
        }
        if (!watched(agent)) return;
        if (!turns.has(agent.id)) arm(agent);
      }),
    "kagari-watchdog:stalled.status",
  );

  ctx.effect(
    () =>
      ctx.on("session/event", (session, event) => {
        if (turns.size === 0) return;
        if (session === undefined || typeof session.id !== "string" || event === undefined) return;
        const turn = turnsBySession.get(session.id) ?? turns.get(session.id);
        if (turn === undefined) return;
        turn.lastEventAt = Date.now();
      }),
    "kagari-watchdog:stalled.event",
  );

  const check = async () => {
    const now = Date.now();
    for (const [agentId, turn] of turns) {
      const agent = ctx.agents.get(agentId);
      if (agent === undefined) {
        turn.misses += 1;
        if (turn.misses >= MISS_LIMIT) disarm(agentId);
        continue;
      }
      turn.misses = 0;
      if (agent.status !== "running") {
        disarm(agentId);
        continue;
      }
      const liveSessionId = agent.session?.id;
      if (typeof liveSessionId === "string" && liveSessionId !== turn.sessionId) {
        if (turnsBySession.get(turn.sessionId) === turn) turnsBySession.delete(turn.sessionId);
        turn.sessionId = liveSessionId;
        turnsBySession.set(liveSessionId, turn);
      }

      const progress = liveChildProgress(ctx, agentId);
      const phase = progress?.phase ?? "llm-wait";
      const lastActivityAt = Math.max(
        turn.lastEventAt,
        progress?.lastActivityAt ?? turn.lastEventAt,
      );

      // Post-cancel escalation path (only reached after an `llm-stream` freeze cancel).
      if (turn.cancelRequestedAt !== undefined) {
        if (turn.escalatedAt !== undefined) continue;
        if (now - turn.cancelRequestedAt < settings.escalateMs) continue;
        turn.escalatedAt = now;
        const waitedMs = now - turn.cancelRequestedAt;
        const resumedMs = lastActivityAt - turn.cancelRequestedAt;
        appendRecord(agent, {
          action: "cancel-ineffective",
          phase: "llm-stream",
          stalledMs: turn.stalledMs,
          waitedMs,
        });
        if (resumedMs > 0) {
          notifyParent(
            agent,
            [
              `kagari watchdog: child ${agentId} is still running ${seconds(waitedMs)}s after the stream-stall cancel request; activity resumed ${seconds(resumedMs)}s after it, so the turn is alive but stayed open.`,
              "",
              "This watchdog does not intercede again for this turn; inspect with `list_agents({ agent })` or call `interrupt_agent` if needed.",
            ].join("\n"),
            `kagari watchdog: ${agentId} resumed after cancel, turn still open`,
          );
        } else {
          notifyParent(
            agent,
            [
              `kagari watchdog: child ${agentId} is still running ${seconds(waitedMs)}s after the stream-stall cancel request (stream stall window ${seconds(settings.streamStallMs)}s); the cancel did not close the turn and the preset cannot force it.`,
              "",
              "Treat the child as lost. No further action is available from the preset; do not block on it again.",
            ].join("\n"),
            `kagari watchdog: ${agentId} still running after cancel`,
          );
        }
        continue;
      }

      // Phase 1: `llm-stream` mid-stream freeze -> cancel for BOTH Native and AgentPort.
      if (phase === "llm-stream" && settings.streamStallMs > 0) {
        const silentMs = now - lastActivityAt;
        if (silentMs >= settings.streamStallMs) {
          turn.cancelRequestedAt = now;
          turn.stalledMs = silentMs;
          try {
            agent.cancel({ kind: "user" }, { keepInbox: true });
          } catch {
            // Deliberately ignored: the record and notice report the attempt.
          }
          appendRecord(agent, {
            action: "cancel-requested",
            phase: "llm-stream",
            stalledMs: silentMs,
          });
          notifyParent(
            agent,
            [
              `kagari watchdog: child ${agentId} froze mid-stream (phase: llm-stream) with no output for ${seconds(silentMs)}s (limit ${seconds(settings.streamStallMs)}s); a cancel was requested with the inbox preserved.`,
              "",
              "Wait briefly for settlement or inspect with `list_agents({ agent })`; if it stays open past escalation, treat it as lost.",
            ].join("\n"),
            `kagari watchdog: ${agentId} froze in llm-stream (${seconds(silentMs)}s), cancel requested`,
          );
          continue;
        }
      }

      // Phase 2: `llm-wait` / `tool:<name>` -> non-lethal 10m periodic parent reminder.
      if (phase !== "llm-stream" && settings.remindEveryMs > 0) {
        const parentId = agent.session?.header?.parentSession;
        const checked =
          typeof parentId === "string" ? lastChildCheckedAt(ctx, parentId, agentId) : undefined;
        const baseline = Math.max(turn.startedAt, turn.lastRemindedAt ?? 0, checked ?? 0);
        if (now - baseline < settings.remindEveryMs) continue;
        turn.lastRemindedAt = now;
        const inspection =
          typeof parentId === "string"
            ? inspectLiveChild(ctx, parentId, agentId, { advanceWatermark: false })
            : undefined;
        const turnElapsed = formatDuration(now - (progress?.turnStartedAt ?? turn.startedAt));
        const phaseElapsed = formatDuration(now - (progress?.phaseStartedAt ?? turn.startedAt));
        const silentFor = formatDuration(Math.max(0, now - lastActivityAt));
        const carrier = progress?.carrier ?? "native";
        const noteLine =
          inspection?.lastNote === undefined
            ? []
            : [`- adapter note: ${inspection.lastNote.message}`];
        notifyParent(
          agent,
          [
            `kagari monitor: child ${agentId} (${carrier}) is still running after ${turnElapsed} — not cancelled.`,
            `- phase: ${phase} (${phaseElapsed}), last activity ${silentFor} ago`,
            `- progress: ${deltaSummary(inspection)}`,
            ...noteLine,
            "",
            `Call \`list_agents({ agent: "${agentId}" })\` to inspect its incremental progress and decide whether to let it continue or call \`interrupt_agent("${agentId}")\`.`,
          ].join("\n"),
          `kagari monitor: ${agentId} running ${turnElapsed} (${phase})`,
        );
      }
    }
  };

  if (settings.managedTimer !== false) {
    const timer = setInterval(() => void check(), settings.tickMs);
    timer.unref?.();
    ctx.effect(() => () => clearInterval(timer), "kagari-watchdog:stalled.timer");
  }
  return { check };
}
