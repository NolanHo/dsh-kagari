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
 *
 * 反风暴与去重不变量：
 * 1. **未领取收件箱抑制（W13）**：每个父会话同时最多只有 1 条未领取的周期提醒留在
 *    inbox（通过 `agent/inbox/claimed` / `agent/inbox/discarded` 或 `markChildChecked`
 *    解除），父会话长时间卡顿或忙碌时绝不会堆叠几十条重复提醒；领取后同步刷新
 *    `remindEveryMs` 冷却窗口，避免刚读完 15 秒又回弹。
 * 2. **同父会话合并 + 节流**：同一 tick 到期的多个子会话合并为 1 条紧凑摘要消息
 *    （最多列 12 行 + 溢出计数），且每个父会话在 `remindEveryMs` 内最多收到 1 条
 *    周期提醒。
 * 3. **多 preset 宿主单主控（按 `unwrapService(ctx.agents)` 共享状态）**：`kagari` 与
 *    `kagari-ptc` 共挂同一宿主时，按 Cordis `dsh.scope` 各挂 1 套事件监听但全宿主仅
 *    1 个 leader 执行 `check()`，卸载时自动交接，彻底杜绝双倍提醒与双倍 cancel。
 * 4. **精确耗时防护**：`child-progress` 刚懒创建的空快照绝不覆盖真实 `turn.startedAt`
 *    / `turn.lastEventAt`，杜绝误报 `running 0s`。
 */

import {
  attachChildProgress,
  inspectLiveChild,
  lastChildCheckedAt,
  liveChildProgress,
} from "../lib/child-progress.js";
import { hostKeyOf, scopeKeyOf } from "../lib/cordis-identity.js";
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

/** Maximum per-child lines in a single coalesced parent reminder notice. */
const MAX_BATCH_LINES = 12;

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

/**
 * Host-shared watchdog state keyed by unwrapped `ctx.agents`, so multiple
 * preset scopes (`kagari` + `kagari-ptc`) share one turn table, one pending
 * inbox tracker, and one active `check()` leader.
 * @type {WeakMap<object, ReturnType<typeof createHostState>>}
 */
const HOST_STATES = new WeakMap();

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

function createHostState() {
  return {
    /** Open turns by agent id; each entry is re-armed by the next `running` edge. */
    turns: new Map(),
    /** O(1) secondary index by session id to avoid O(N) scans on `session/event`. */
    turnsBySession: new Map(),
    /** parentId -> `{ messageId, sentAt, childIds }` while an unread reminder sits in inbox. */
    pendingReminderByParent: new Map(),
    /** parentId -> epoch ms of the most recent periodic reminder send or claim. */
    lastRemindedAtByParent: new Map(),
    /** scopeKey -> `{ callers, owner, disposers }` for deduplicated per-scope listeners. */
    scopeBindings: new Map(),
    /** Mounted monitor instances sharing this host registry. */
    members: new Set(),
    /** Single active member authorized to execute `check()` on this host. */
    leader: undefined,
  };
}

function hostStateFor(ctx) {
  const key = hostKeyOf(ctx);
  if (key === undefined) return createHostState();
  let state = HOST_STATES.get(key);
  if (state === undefined) {
    state = createHostState();
    HOST_STATES.set(key, state);
  }
  return state;
}

function watched(agent) {
  return (
    agent !== undefined &&
    agent.status === "running" &&
    !isMnemonManagedAgent(agent) &&
    !isReviewChild(agent.id) &&
    typeof agent.session?.header?.parentSession === "string" &&
    agent.session.header.parentSession !== ""
  );
}

function arm(hostState, agent, at = Date.now()) {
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
  hostState.turns.set(agent.id, record);
  hostState.turnsBySession.set(sessionId, record);
}

function disarm(hostState, agentId) {
  const record = hostState.turns.get(agentId);
  if (record === undefined) return;
  hostState.turns.delete(agentId);
  if (hostState.turnsBySession.get(record.sessionId) === record) {
    hostState.turnsBySession.delete(record.sessionId);
  }
}

function mountScopeListeners(hostState, binding, ownerCtx) {
  binding.owner = ownerCtx;
  if (typeof ownerCtx.on !== "function") return;
  const disposers = [];
  const register = (eventName, handler) => {
    const off = ownerCtx.on(eventName, handler);
    if (typeof off === "function") disposers.push(off);
  };

  register("agent/status", ({ agent, status }) => {
    if (agent === undefined || typeof agent.id !== "string") return;
    if (status !== "running") {
      disarm(hostState, agent.id);
      if (status === "disposed") {
        hostState.pendingReminderByParent.delete(agent.id);
        hostState.lastRemindedAtByParent.delete(agent.id);
      }
      return;
    }
    if (!watched(agent)) return;
    if (!hostState.turns.has(agent.id)) arm(hostState, agent);
  });

  register("session/event", (session, event) => {
    if (hostState.turns.size === 0) return;
    if (session === undefined || typeof session.id !== "string" || event === undefined) return;
    const turn = hostState.turnsBySession.get(session.id) ?? hostState.turns.get(session.id);
    if (turn === undefined) return;
    turn.lastEventAt = Date.now();
  });

  register("agent/inbox/claimed", (payload) => {
    const parentId = payload?.agent?.id;
    const messageId = payload?.message?.id;
    if (typeof parentId !== "string" || typeof messageId !== "string") return;
    const pending = hostState.pendingReminderByParent.get(parentId);
    if (pending === undefined || pending.messageId !== messageId) return;
    hostState.pendingReminderByParent.delete(parentId);
    const claimedAt = Date.now();
    hostState.lastRemindedAtByParent.set(
      parentId,
      Math.max(hostState.lastRemindedAtByParent.get(parentId) ?? 0, claimedAt),
    );
    for (const childId of pending.childIds) {
      const turn = hostState.turns.get(childId);
      if (turn !== undefined) {
        turn.lastRemindedAt = Math.max(turn.lastRemindedAt ?? 0, claimedAt);
      }
    }
  });

  register("agent/inbox/discarded", (payload) => {
    const parentId = payload?.agent?.id;
    const messageId = payload?.message?.id;
    if (typeof parentId !== "string" || typeof messageId !== "string") return;
    const pending = hostState.pendingReminderByParent.get(parentId);
    if (pending === undefined || pending.messageId !== messageId) return;
    hostState.pendingReminderByParent.delete(parentId);
  });

  binding.disposers = disposers;
}

function unmountScopeListeners(binding) {
  for (const off of binding.disposers) {
    try {
      off();
    } catch {
      // Already disposed during scope teardown.
    }
  }
  binding.disposers = [];
  binding.owner = undefined;
}

/**
 * Resolve true elapsed timestamps without letting a lazily synthesized empty
 * `child-progress` snapshot overwrite `turn.startedAt` / `turn.lastEventAt`.
 */
function effectiveTimings(turn, progress, now) {
  const progressSynthesized =
    progress !== undefined && progress.eventCount === 0 && progress.turnStartedAt > turn.startedAt;
  if (progressSynthesized) {
    return {
      turnStartedAt: turn.startedAt,
      phaseStartedAt: turn.startedAt,
      lastActivityAt: turn.lastEventAt,
    };
  }
  const turnStartedAt = Math.min(turn.startedAt, progress?.turnStartedAt ?? turn.startedAt);
  const rawPhaseStart = progress?.phaseStartedAt ?? turnStartedAt;
  const phaseStartedAt = Math.max(turnStartedAt, Math.min(now, rawPhaseStart));
  const lastActivityAt = Math.max(turn.lastEventAt, progress?.lastActivityAt ?? turn.lastEventAt);
  return { turnStartedAt, phaseStartedAt, lastActivityAt };
}

/**
 * Format either a single-child reminder (preserving the detailed format) or a
 * coalesced multi-child reminder for one parent.
 */
function formatParentReminder(ctx, parentId, items, now) {
  if (items.length === 1) {
    const item = items[0];
    const inspection = inspectLiveChild(ctx, parentId, item.agentId, { advanceWatermark: false });
    const turnElapsed = formatDuration(Math.max(0, now - item.turnStartedAt));
    const phaseElapsed = formatDuration(Math.max(0, now - item.phaseStartedAt));
    const silentFor = formatDuration(Math.max(0, now - item.lastActivityAt));
    const carrier = item.progress?.carrier ?? "native";
    const noteLine =
      inspection?.lastNote === undefined ? [] : [`- adapter note: ${inspection.lastNote.message}`];
    return {
      text: [
        `kagari monitor: child ${item.agentId} (${carrier}) is still running after ${turnElapsed} — not cancelled.`,
        `- phase: ${item.phase} (${phaseElapsed}), last activity ${silentFor} ago`,
        `- progress: ${deltaSummary(inspection)}`,
        ...noteLine,
        "",
        `Call \`list_agents({ agent: "${item.agentId}" })\` to inspect its incremental progress and decide whether to let it continue or call \`interrupt_agent("${item.agentId}")\`.`,
      ].join("\n"),
      summary: `kagari monitor: ${item.agentId} running ${turnElapsed} (${item.phase})`,
    };
  }

  const ordered = [...items].sort(
    (a, b) => a.turnStartedAt - b.turnStartedAt || a.agentId.localeCompare(b.agentId),
  );
  const shown = ordered.slice(0, MAX_BATCH_LINES);
  const lines = [`kagari monitor: ${ordered.length} children are still running — not cancelled.`];
  for (const item of shown) {
    const inspection = inspectLiveChild(ctx, parentId, item.agentId, { advanceWatermark: false });
    const turnElapsed = formatDuration(Math.max(0, now - item.turnStartedAt));
    const phaseElapsed = formatDuration(Math.max(0, now - item.phaseStartedAt));
    const silentFor = formatDuration(Math.max(0, now - item.lastActivityAt));
    const carrier = item.progress?.carrier ?? "native";
    const noteSuffix =
      inspection?.lastNote === undefined ? "" : ` — ${inspection.lastNote.message}`;
    lines.push(
      `- ${item.agentId} (${carrier}): running ${turnElapsed}, phase ${item.phase} (${phaseElapsed}), last activity ${silentFor} ago; ${deltaSummary(inspection)}${noteSuffix}`,
    );
  }
  const hidden = ordered.length - shown.length;
  if (hidden > 0) {
    lines.push(`- ... and ${hidden} more running children`);
  }
  lines.push(
    "",
    "Call `list_agents` (or `list_agents({ agent })` for a specific child) to inspect incremental progress and decide whether to let them continue or call `interrupt_agent`.",
  );
  return {
    text: lines.join("\n"),
    summary: `kagari monitor: ${ordered.length} children still running`,
  };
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
  const hostState = hostStateFor(ctx);

  const appendRecord = (agent, data) => {
    try {
      agent.session.append(RECORD_TYPE, data);
    } catch {
      // The host may close the session between observation and append.
    }
  };

  const deliverToParent = (parent, text, summary) => {
    const message = {
      role: "user",
      id: crypto.randomUUID(),
      content: [{ type: "text", text }],
      source: { kind: SOURCE_KIND, form: "notice", summary },
    };
    try {
      if (parent.status === "idle") parent.followup(message);
      else parent.inject(message);
      return message.id;
    } catch {
      // A parent that rejects delivery already has the durable record.
      return undefined;
    }
  };

  const notifyParent = (agent, text, summary) => {
    const parentId = agent.session?.header?.parentSession;
    if (typeof parentId !== "string" || parentId === "") return;
    const parent = ctx.agents.get(parentId);
    if (parent === undefined) return;
    deliverToParent(parent, text, summary);
  };

  const seededAt = Date.now();
  for (const agent of ctx.agents.list?.() ?? []) {
    if (watched(agent) && !hostState.turns.has(agent.id)) arm(hostState, agent, seededAt);
  }

  const scopeKey = scopeKeyOf(ctx);
  let binding = hostState.scopeBindings.get(scopeKey);
  if (binding === undefined) {
    binding = { callers: new Set(), owner: undefined, disposers: [] };
    hostState.scopeBindings.set(scopeKey, binding);
  }
  binding.callers.add(ctx);
  if (binding.owner === undefined) {
    mountScopeListeners(hostState, binding, ctx);
  }

  const member = { ctx, settings };
  hostState.members.add(member);
  if (hostState.leader === undefined) {
    hostState.leader = member;
  }

  const activeBinding = binding;
  const cleanup = () => {
    activeBinding.callers.delete(ctx);
    if (activeBinding.owner === ctx) {
      unmountScopeListeners(activeBinding);
      const nextOwner = activeBinding.callers.values().next().value;
      if (nextOwner !== undefined) {
        mountScopeListeners(hostState, activeBinding, nextOwner);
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
  };
  if (typeof ctx.effect === "function") {
    ctx.effect(() => cleanup, "kagari-watchdog:stalled.lifecycle");
  }

  const check = async () => {
    if (hostState.leader !== member) return;
    const now = Date.now();
    /** @type {Map<string, Array<{ agentId: string, agent: any, turn: any, progress: any, phase: string, turnStartedAt: number, phaseStartedAt: number, lastActivityAt: number }>>} */
    const dueRemindersByParent = new Map();

    for (const [agentId, turn] of hostState.turns) {
      const agent = ctx.agents.get(agentId);
      if (agent === undefined) {
        turn.misses += 1;
        if (turn.misses >= MISS_LIMIT) disarm(hostState, agentId);
        continue;
      }
      turn.misses = 0;
      if (agent.status !== "running") {
        disarm(hostState, agentId);
        continue;
      }
      const liveSessionId = agent.session?.id;
      if (typeof liveSessionId === "string" && liveSessionId !== turn.sessionId) {
        if (hostState.turnsBySession.get(turn.sessionId) === turn) {
          hostState.turnsBySession.delete(turn.sessionId);
        }
        turn.sessionId = liveSessionId;
        hostState.turnsBySession.set(liveSessionId, turn);
      }

      const progress = liveChildProgress(ctx, agentId);
      const phase = progress?.phase ?? "llm-wait";
      const { turnStartedAt, phaseStartedAt, lastActivityAt } = effectiveTimings(
        turn,
        progress,
        now,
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

      // Phase 2: `llm-wait` / `tool:<name>` -> collect due children for per-parent coalescing.
      if (phase !== "llm-stream" && settings.remindEveryMs > 0) {
        const parentId = agent.session?.header?.parentSession;
        if (typeof parentId !== "string" || parentId === "") continue;
        const checked = lastChildCheckedAt(ctx, parentId, agentId);
        const baseline = Math.max(turn.startedAt, turn.lastRemindedAt ?? 0, checked ?? 0);
        if (now - baseline < settings.remindEveryMs) continue;
        let bucket = dueRemindersByParent.get(parentId);
        if (bucket === undefined) {
          bucket = [];
          dueRemindersByParent.set(parentId, bucket);
        }
        bucket.push({
          agentId,
          agent,
          turn,
          progress,
          phase,
          turnStartedAt,
          phaseStartedAt,
          lastActivityAt,
        });
      }
    }

    for (const [parentId, items] of dueRemindersByParent) {
      const parent = ctx.agents.get(parentId);
      if (parent === undefined) {
        hostState.pendingReminderByParent.delete(parentId);
        continue;
      }

      // W13 displacement suppression: never stack unread periodic reminders in a
      // busy/stalled parent's inbox. Cleared by `agent/inbox/claimed`,
      // `agent/inbox/discarded`, or an explicit `markChildChecked` since send.
      const pending = hostState.pendingReminderByParent.get(parentId);
      if (pending !== undefined) {
        const checkedSinceSent = pending.childIds.some(
          (cid) => (lastChildCheckedAt(ctx, parentId, cid) ?? 0) >= pending.sentAt,
        );
        if (checkedSinceSent) {
          hostState.pendingReminderByParent.delete(parentId);
        } else {
          continue;
        }
      }

      // Per-parent cadence cap: at most one periodic monitor notice per parent per `remindEveryMs`.
      const lastParentAt = hostState.lastRemindedAtByParent.get(parentId);
      if (lastParentAt !== undefined && now - lastParentAt < settings.remindEveryMs) {
        continue;
      }

      const { text, summary } = formatParentReminder(ctx, parentId, items, now);
      const message = {
        role: "user",
        id: crypto.randomUUID(),
        content: [{ type: "text", text }],
        source: { kind: SOURCE_KIND, form: "notice", summary },
      };
      const childIds = items.map((item) => item.agentId);

      // Record before handing off: an idle parent may claim synchronously inside `followup`.
      hostState.pendingReminderByParent.set(parentId, {
        messageId: message.id,
        sentAt: now,
        childIds,
      });
      try {
        if (parent.status === "idle") parent.followup(message);
        else parent.inject(message);
      } catch {
        if (hostState.pendingReminderByParent.get(parentId)?.messageId === message.id) {
          hostState.pendingReminderByParent.delete(parentId);
        }
        continue;
      }

      hostState.lastRemindedAtByParent.set(parentId, now);
      for (const item of items) {
        item.turn.lastRemindedAt = now;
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
