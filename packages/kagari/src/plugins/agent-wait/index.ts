/**
 * `kagari-agent-wait` — the scheduler's wait operation.
 *
 * `wait_agent` blocks until one or more of the caller's direct children reach a
 * state worth reporting — OR new next-step input arrives in the caller's own
 * inbox (for example a child's `send_message("parent", "QUESTION: ...")`, a
 * settlement notice, or user steering) — then reports one status line per ready
 * child. It never returns the child's text: the closing message belongs to the
 * framework settlement notice, which is the only content channel.
 *
 * Event-driven by default: `subagent/start`, `subagent/end`, `agent/status`,
 * and `agent/inbox/inserted` wake waiters immediately without repeatedly opening
 * child logs on disk. A low-frequency fallback tick exists only for the initial
 * start-grace timeout and external children without a live local Agent.
 *
 * Derived from omdsh-dev/dsh-better-dsh `packages/dsh-better-subagent`
 * (`wait_subagent`): status lines, runId pairing, durable-log fold, the
 * `unconfirmed` state. Apache-2.0; see NOTICE.
 * @module plugins/agent-wait
 */

import type {
  AgentLike,
  CancellationSignal,
  KagariContext,
  SessionEventLike,
  SessionPersistenceHandleLike,
  SubagentEntry,
  ToolExecLike,
} from "../../types/dsh.ts";
import { markChildChecked } from "../lib/child-progress.ts";
import { resolveTimeoutMs } from "../lib/config.ts";
import { formatShortDuration } from "../lib/duration.ts";
import { errorMessage } from "../lib/errors.ts";
import {
  type AgentTeamsServiceLike,
  type ExtendedToolsService,
  requireService,
} from "../lib/host-services.ts";
import { registerPtcDeadlineExemption } from "../lib/ptc-exempt.ts";
import { withSessionRead } from "../lib/session-read.ts";
import { childStatus, directChildren, resolveChildRef } from "../lib/subagents.ts";
import {
  clearChildStarted,
  recordChildStarted,
  recordWaitTimedOut,
} from "../lib/turn-wait-state.ts";

export const name = "kagari-agent-wait";

export const inject = ["tools", "subagents", "agents", "sessionPersistence"];

/** Default wait window when the caller omits one (5 minutes). */
export const DEFAULT_TIMEOUT_MS = 300_000;
/** Floor for a caller-supplied window (10 seconds); smaller values are refused. */
export const MIN_TIMEOUT_MS = 10_000;
/**
 * Longest blocking window (10 minutes).
 *
 * Ten minutes, not an hour: a longer wait is a turn spent doing nothing, while
 * the settlement notice already starts the parent's next turn on its own.
 */
export const MAX_TIMEOUT_MS = 600_000;

/** Grace for a just-dispatched child that has not started running yet. */
export const START_GRACE_MS = 30_000;

/** Low-frequency fallback tick; lifecycle and inbox events wake waiters immediately. */
const FALLBACK_POLL_MS = 5_000;

/** Longest reason a status line carries before it is cut; a log line, not a report. */
const DETAIL_CHARS = 240;

/** Status words the tool reports, plus internal "keep waiting" states. */
const DONE = "done";
const NOT_STARTED = "not_started";
const ENDED_EARLIER = "ended_earlier";
const UNCONFIRMED = "unconfirmed";

export interface SessionTurnHandleLike {
  readonly inheritedEventCount?: number;
  read(
    from?: number,
    limit?: number,
    options?: { readonly signal?: CancellationSignal },
  ): Promise<{ readonly events: readonly SessionEventLike[] }>;
}

export interface FoldedTurns {
  readonly pending: boolean;
  readonly lastTurnEnd: number;
  readonly lastReason?: unknown;
}

interface StartedRecord {
  readonly runId?: unknown;
}

interface SettledRecord {
  readonly runId?: unknown;
  readonly stopReason?: string;
  readonly local?: boolean;
}

interface EvaluatedFact {
  readonly state: string;
  readonly stopReason?: string;
  readonly detail?: string;
}

interface WaitResultEntry {
  readonly id: string;
  readonly ref: string;
  readonly state: string;
  readonly stopReason?: string;
  readonly detail?: string;
}

interface WaitAgentOutput {
  readonly timedOut: boolean;
  readonly inboxArrived?: boolean;
  readonly results: readonly WaitResultEntry[];
}

type TeamTasksQueryLike = AgentTeamsServiceLike;

/**
 * Validate and resolve the caller's wait window, refusing out-of-range values
 * instead of silently clamping them.
 * @param requested - `timeout_ms` from the tool call.
 * @returns validated timeout in milliseconds.
 */
export function resolveTimeout(requested: unknown): number {
  try {
    return resolveTimeoutMs(requested, {
      defaultMs: DEFAULT_TIMEOUT_MS,
      minMs: MIN_TIMEOUT_MS,
      maxMs: MAX_TIMEOUT_MS,
      toolPrefix: "wait_agent",
    });
  } catch {
    if (typeof requested !== "number" || !Number.isFinite(requested)) {
      throw new Error(
        `wait_agent: "timeout_ms" must be an integer in [${MIN_TIMEOUT_MS}, ${MAX_TIMEOUT_MS}], got ${String(requested)}`,
      );
    }
    const value = Math.trunc(requested);
    if (value < MIN_TIMEOUT_MS) {
      throw new Error(
        `wait_agent: "timeout_ms" ${value} is below the ${MIN_TIMEOUT_MS}ms floor; pass at least ${MIN_TIMEOUT_MS}`,
      );
    }
    throw new Error(
      `wait_agent: "timeout_ms" ${value} exceeds the ${MAX_TIMEOUT_MS}ms cap (ten minutes); pass at most ${MAX_TIMEOUT_MS} or end the turn to let the settlement notice wake you`,
    );
  }
}

/** Detect when a caller passed a JSON-encoded array string like `'["id-1"]'` instead of a native array. */
function looksLikeStringifiedArray(ref: string): boolean {
  if (!ref.startsWith("[") || !ref.endsWith("]")) return false;
  try {
    const parsed: unknown = JSON.parse(ref);
    return (
      Array.isArray(parsed) && parsed.length > 0 && parsed.every((item) => typeof item === "string")
    );
  } catch {
    return false;
  }
}

/** Format a compact summary of the caller's live direct children for actionable error messages. */
function formatDirectChildrenHint(entries: readonly SubagentEntry[]): string {
  if (entries.length === 0) return "this agent currently has no direct children";
  const maxShown = 8;
  const labels = entries.slice(0, maxShown).map((entry) => {
    const childName =
      typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name.trim() : undefined;
    return childName !== undefined && childName !== entry.id
      ? `${childName} (${entry.id})`
      : entry.id;
  });
  const more = entries.length > maxShown ? `, … +${entries.length - maxShown} more` : "";
  return `direct children: ${labels.join(", ")}${more}`;
}

/**
 * Normalize the `agent` argument into an ordered, de-duplicated reference list.
 * @param raw - a string, or an array of strings.
 * @returns deduplicated trimmed references.
 */
export function normalizeRefs(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  const refs: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed !== "" && !refs.includes(trimmed)) refs.push(trimmed);
  }
  return refs;
}

/**
 * Fold a child's durable log into the facts that decide "is a turn still owed".
 *
 * `agent/inbox/spliced` records insertions and removals: a turn claims input by
 * removing it, and a cancellation removes it with an outcome, so folding queue
 * lengths per target clears claimed or canceled input instead of leaving a
 * stale "queued after the last turn end" forever.
 * @param handle - opaque session handle from `sessionPersistence`.
 * @returns folded turn state, or undefined if unreadable.
 */
export async function foldTurns(handle: SessionTurnHandleLike): Promise<FoldedTurns | undefined> {
  const { events } = await handle.read(0, undefined, {});
  if (!Array.isArray(events)) return undefined;
  const inherited =
    typeof handle.inheritedEventCount === "number" && handle.inheritedEventCount > 0
      ? handle.inheritedEventCount
      : 0;
  const own = events.slice(inherited);
  const queue = { "next-turn": 0, "next-step": 0 };
  let lastTurnEnd = -1;
  let lastReason: unknown;
  for (let index = 0; index < own.length; index += 1) {
    const event = own[index];
    const seq = typeof event?.seq === "number" ? event.seq : index;
    if (event?.type === "turn/end") {
      lastTurnEnd = seq;
      lastReason = event.data?.reason;
      continue;
    }
    if (event?.type !== "agent/inbox/spliced") continue;
    const data = event.data ?? {};
    const target = data.target === "next-step" ? "next-step" : "next-turn";
    const inserted = Array.isArray(data.inserted) ? data.inserted.length : 0;
    const removed =
      typeof data.removedCount === "number" && Number.isSafeInteger(data.removedCount)
        ? data.removedCount
        : 0;
    if (inserted > 0) queue[target] += inserted;
    if (removed > 0) queue[target] = Math.max(0, queue[target] - removed);
  }
  return { pending: queue["next-turn"] + queue["next-step"] > 0, lastTurnEnd, lastReason };
}

/**
 * Say why a child's last turn ended, in one short line.
 * @param reason - the `turn/end` reason object.
 * @returns concise description, or undefined.
 */
export function describeReason(reason: unknown): string | undefined {
  if (reason === null || typeof reason !== "object") return undefined;
  const record = reason as {
    readonly kind?: unknown;
    readonly error?: unknown;
    readonly reason?: { readonly kind?: unknown };
  };
  const kind = typeof record.kind === "string" ? record.kind : undefined;
  if (kind === "error") {
    const err = record.error;
    const message =
      err instanceof Error
        ? errorMessage(err)
        : typeof err === "object" && err !== null && "message" in err
          ? (err as { readonly message?: unknown }).message
          : undefined;
    if (typeof message !== "string" || message.trim() === "") return "failed with no message";
    return firstLine(message);
  }
  if (kind === "aborted") {
    const why = record.reason?.kind;
    return typeof why === "string" ? `aborted: ${why}` : "aborted";
  }
  return undefined;
}

/**
 * Collapse a multi-line error into the one line a status row can carry.
 * @param text - the raw message.
 * @returns single truncated line.
 */
function firstLine(text: string): string {
  const line =
    text
      .split("\n")
      .map((part) => part.trim())
      .find((part) => part !== "") ?? text.trim();
  return line.length > DETAIL_CHARS ? `${line.slice(0, DETAIL_CHARS - 1)}…` : line;
}

/**
 * Read one child's durable turn account via {@link withSessionRead}, normalizing
 * handles that expose either `close()` or `dispose()`.
 * @returns folded turns, or undefined when the log cannot be read.
 */
async function readTurns(
  ctx: KagariContext,
  id: string,
  signal: AbortSignal | undefined,
): Promise<FoldedTurns | undefined> {
  const persistence = ctx.sessionPersistence;
  if (persistence === undefined) return undefined;
  const normalizedCtx = {
    sessionPersistence: {
      async open(
        sessionId: string,
        mode: "read" | "write",
        options?: { readonly signal?: CancellationSignal },
      ): Promise<SessionPersistenceHandleLike> {
        const raw = (await persistence.open(sessionId, mode, options)) as
          | (SessionPersistenceHandleLike & {
              dispose?: () => Promise<void> | void;
              close?: () => Promise<void> | void;
            })
          | undefined;
        if (raw === undefined) throw new Error(`no session ${sessionId}`);
        return {
          inheritedEventCount: raw.inheritedEventCount,
          session: raw.session,
          read: (from, limit, readOptions) => raw.read(from, limit, readOptions),
          async close(): Promise<void> {
            try {
              if (typeof raw.close === "function") await raw.close();
              else await raw.dispose?.();
            } catch {
              // A handle that already closed is not worth surfacing.
            }
          },
        };
      },
    },
  };
  return withSessionRead(normalizedCtx, id, signal, (handle) => foldTurns(handle));
}

/**
 * Find any `in_progress` Team task currently owned by one failed/aborted child,
 * so the Lead does not leave downstream `blockedBy` tasks stuck forever.
 */
function openTeamTaskHint(
  ctx: KagariContext,
  caller: AgentLike,
  childId: string,
): string | undefined {
  const teams =
    typeof ctx.get === "function"
      ? (ctx.get("agentTeams") as TeamTasksQueryLike | undefined)
      : undefined;
  if (teams === undefined || typeof teams.listTasks !== "function") return undefined;
  try {
    if (typeof teams.isEnabled === "function" && teams.isEnabled(caller) !== true) return undefined;
    const tasks = teams.listTasks(caller);
    if (!Array.isArray(tasks)) return undefined;
    const owned = tasks.filter(
      (task) => task?.ownerId === childId && task?.status === "in_progress",
    );
    if (owned.length === 0) return undefined;
    const ids = owned.map((task) => String(task.id)).join(", ");
    return `Team task ${ids} still in_progress — release or retry`;
  } catch {
    return undefined;
  }
}

/** Whether an inbox message is a routine kagari watchdog notice that must not abort `wait_agent`. */
function isWatchdogNotice(
  message: { readonly source?: { readonly kind?: unknown } } | undefined,
): boolean {
  const kind = message?.source?.kind;
  return typeof kind === "string" && kind.startsWith("plugin:kagari-watchdog:");
}

interface InboxInsertedPayload {
  readonly agent?: AgentLike;
  readonly target?: string;
  readonly message?: {
    readonly id?: unknown;
    readonly source?: { readonly kind?: unknown };
  };
}

/**
 * Determine whether an `agent/inbox/inserted` event landed in `nextStep`.
 * Real DSH omits `payload.target` and exposes `recipient.inbox.nextStep`;
 * fall back to `payload.target` only for minimal mocks lacking `inbox.nextStep`.
 */
function isNextStepInsertion(payload: InboxInsertedPayload): boolean {
  const recipient = payload.agent;
  if (recipient === undefined) return false;
  const nextStep = recipient.inbox?.nextStep;
  if (Array.isArray(nextStep)) {
    const messageId = payload.message?.id;
    if (typeof messageId === "string" && messageId !== "") {
      return nextStep.some((item) => item?.id === messageId);
    }
    if (payload.target !== undefined) return payload.target === "next-step";
    return nextStep.length > 0;
  }
  return payload.target === undefined || payload.target === "next-step";
}

/** Snapshot non-watchdog message ids currently queued in `caller.inbox.nextStep`. */
function nextStepIds(caller: AgentLike): Set<string> {
  const pending = caller.inbox?.nextStep;
  const ids = new Set<string>();
  if (!Array.isArray(pending)) return ids;
  for (const item of pending) {
    if (typeof item?.id === "string" && !isWatchdogNotice(item)) ids.add(item.id);
  }
  return ids;
}

/** Convert a host abort reason (Error, structured `{ kind }`, or string) into a readable Error. */
function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  let detail: string | undefined;
  if (typeof reason === "string" && reason.trim() !== "") {
    detail = reason.trim();
  } else if (reason !== null && typeof reason === "object") {
    const rec = reason as { readonly kind?: unknown; readonly message?: unknown };
    if (typeof rec.message === "string" && rec.message.trim() !== "") {
      detail = rec.message.trim();
    } else if (typeof rec.kind === "string" && rec.kind.trim() !== "") {
      detail = rec.kind.trim();
    }
  }
  const err = new Error(
    detail === undefined ? "wait_agent aborted" : `wait_agent aborted (${detail})`,
  );
  err.name = "AbortError";
  return err;
}

/**
 * Wait until `decide` reports readiness, a new next-step inbox message arrives
 * for the caller, the deadline passes, or the caller aborts.
 */
function waitUntil(
  decide: () => Promise<boolean> | boolean,
  wakeups: Set<() => void>,
  inboxWakeups: Map<string, Set<() => void>>,
  callerId: string,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<"ready" | "inbox" | "timeout"> {
  return new Promise((resolve, reject) => {
    let done = false;
    let checking = false;
    let queued = false;
    const cleanup = (): void => {
      done = true;
      wakeups.delete(check);
      const set = inboxWakeups.get(callerId);
      if (set !== undefined) {
        set.delete(onInbox);
        if (set.size === 0) inboxWakeups.delete(callerId);
      }
      clearInterval(poll);
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const settle = (value: "ready" | "inbox" | "timeout"): void => {
      if (done) return;
      cleanup();
      resolve(value);
    };
    const onAbort = (): void => {
      if (done) return;
      cleanup();
      reject(toAbortError(signal?.reason));
    };
    const onInbox = (): void => {
      if (done) return;
      // Re-evaluate once so any child that settled alongside this message is
      // reported in the same result.
      void Promise.resolve(decide()).then(
        () => settle("inbox"),
        () => settle("inbox"),
      );
    };
    const check = (): void => {
      if (done) return;
      if (checking) {
        queued = true;
        return;
      }
      checking = true;
      void Promise.resolve(decide())
        .then(
          (ready) => {
            if (ready) settle("ready");
          },
          () => undefined,
        )
        .finally(() => {
          checking = false;
          if (!done && queued) {
            queued = false;
            check();
          }
        });
    };
    const poll = setInterval(check, FALLBACK_POLL_MS);
    poll.unref?.();
    const timer = setTimeout(() => settle("timeout"), Math.max(0, deadline - Date.now()));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
    wakeups.add(check);
    const set = inboxWakeups.get(callerId) ?? new Set();
    set.add(onInbox);
    inboxWakeups.set(callerId, set);
    check();
  });
}

/**
 * Mount `wait_agent` onto the Cordis context.
 * @param ctx - plugin context.
 */
export function apply(ctx: KagariContext): void {
  /** childId -> { runId } of the most recent activation start observed since mount. */
  const started = new Map<string, StartedRecord>();
  /** childId -> { runId, stopReason, local } of the most recent activation end. */
  const settled = new Map<string, SettledRecord>();
  /** Live waiters woken on lifecycle events. */
  const wakeups = new Set<() => void>();
  /** callerId -> Set<() => void> woken when new next-step input hits the caller's inbox. */
  const inboxWakeups = new Map<string, Set<() => void>>();

  ctx.effect?.(() => {
    if (typeof ctx.on !== "function") return;
    const offStart = ctx.on(
      "subagent/start",
      (info?: {
        readonly id?: string;
        readonly parentSessionId?: string;
        readonly parentId?: string;
        readonly runId?: unknown;
      }) => {
        if (typeof info?.id !== "string") return;
        started.set(info.id, { runId: info.runId });
        recordChildStarted(ctx.agents, info.parentSessionId ?? info.parentId, info.id);
        for (const wake of Array.from(wakeups)) wake();
      },
    );
    const offEnd = ctx.on(
      "subagent/end",
      (info?: {
        readonly id?: string;
        readonly runId?: unknown;
        readonly stopReason?: string;
        readonly local?: boolean;
      }) => {
        if (typeof info?.id !== "string") return;
        settled.set(info.id, {
          runId: info.runId,
          stopReason: info.stopReason,
          local: info.local,
        });
        clearChildStarted(ctx.agents, info.id);
        for (const wake of Array.from(wakeups)) wake();
      },
    );
    const offStatus = ctx.on(
      "agent/status",
      ({ agent, status }: { readonly agent?: AgentLike; readonly status?: string } = {}) => {
        if (agent === undefined || typeof agent.id !== "string") return;
        if (status !== "running") {
          for (const wake of Array.from(wakeups)) wake();
        }
      },
    );
    const offInbox = ctx.on("agent/inbox/inserted", (payload: InboxInsertedPayload = {}) => {
      const recipient = payload.agent;
      if (recipient === undefined || typeof recipient.id !== "string") return;
      // Only next-step input (steer / child send_message / settlement inject)
      // interrupts an active wait; next-turn input waits for a later turn.
      if (!isNextStepInsertion(payload)) return;
      // Routine watchdog notices must never prematurely abort an active wait.
      if (isWatchdogNotice(payload.message)) return;
      if (
        payload.message?.source === undefined &&
        typeof payload.message?.id === "string" &&
        Array.isArray(recipient.inbox?.nextStep)
      ) {
        const queued = recipient.inbox.nextStep.find((item) => item?.id === payload.message?.id);
        if (isWatchdogNotice(queued)) return;
      }
      const listeners = inboxWakeups.get(recipient.id);
      if (listeners === undefined) return;
      for (const notify of Array.from(listeners)) notify();
    });
    const offDisposed = ctx.on("agent/disposed", (rawPayload: unknown) => {
      const rec =
        rawPayload !== undefined && rawPayload !== null && typeof rawPayload === "object"
          ? (rawPayload as { readonly agent?: { readonly id?: unknown }; readonly id?: unknown })
          : undefined;
      const disposedId =
        typeof rec?.agent?.id === "string"
          ? rec.agent.id
          : typeof rec?.id === "string"
            ? rec.id
            : undefined;
      if (disposedId !== undefined) {
        started.delete(disposedId);
        settled.delete(disposedId);
      }
    });
    return () => {
      offStart?.();
      offEnd?.();
      offStatus?.();
      offInbox?.();
      offDisposed?.();
    };
  }, "kagari-agent-wait.lifecycle");

  const statusOf = (
    id: string,
    entries: readonly SubagentEntry[] | undefined,
  ): "running" | "ready" => {
    const entry = entries?.find((candidate) => candidate.id === id);
    if (entry !== undefined) return childStatus(ctx, entry) === "running" ? "running" : "ready";
    const agent = ctx.agents?.get?.(id);
    return agent === undefined ? "ready" : agent.status === "running" ? "running" : "ready";
  };

  const detailOf = (
    turns: FoldedTurns | undefined,
    caller: AgentLike,
    id: string,
    stopReason: string,
  ): { readonly detail?: string } => {
    const parts: string[] = [];
    const line = describeReason(turns?.lastReason);
    if (line !== undefined) parts.push(line);
    if (stopReason === "error" || stopReason === "aborted") {
      const hint = openTeamTaskHint(ctx, caller, id);
      if (hint !== undefined) parts.push(hint);
    }
    return parts.length === 0 ? {} : { detail: parts.join("; ") };
  };

  async function evaluate(
    id: string,
    signal: AbortSignal | undefined,
    entries: readonly SubagentEntry[],
    caller: AgentLike,
  ): Promise<EvaluatedFact> {
    // Fast path: a live running child needs zero disk reads.
    if (statusOf(id, entries) === "running") return { state: "running" };
    const end = settled.get(id);
    const start = started.get(id);
    const turns = await readTurns(ctx, id, signal);
    if (statusOf(id, entries) === "running") return { state: "running" };
    const endMatchesStart = end !== undefined && (start === undefined || end.runId === start.runId);
    if (end !== undefined && endMatchesStart) {
      const stopReason = end.stopReason ?? "completed";
      if (turns !== undefined) {
        return turns.pending
          ? { state: "pending" }
          : {
              state: DONE,
              stopReason,
              ...detailOf(turns, caller, id, stopReason),
            };
      }
      return end.local === false
        ? { state: DONE, stopReason, ...detailOf(undefined, caller, id, stopReason) }
        : { state: UNCONFIRMED };
    }
    if (end !== undefined) return { state: "running" };
    if (turns === undefined) return { state: UNCONFIRMED };
    if (turns.pending) return { state: "pending" };
    if (turns.lastTurnEnd >= 0) return { state: ENDED_EARLIER };
    return { state: "awaiting" };
  }

  const tools: ExtendedToolsService = requireService(ctx.tools, name, "tools");

  tools.register({
    name: "wait_agent",
    // 中文：事件驱动等待直属子代理结束，或在父会话 next-step inbox 收到新消息
    // （如子代理的 QUESTION:/CONFLICT:、结算通知或用户插话）时立刻返回，防止死锁。
    // 只回状态，不回子代理原文；多目标同时就绪时一次全部返回；超时窗口 10s–10m，
    // 越界直接报错不静默篡改。
    description:
      "Block until one or more direct children finish their current turn — or new next-step input arrives in your inbox (such as a child's `QUESTION:` / `CONFLICT:` via `send_message`, a settlement notice, or user steering) — then report one status line per ready child. Pass every id or name in `agent` (a string or an array); all targets ready at that moment are returned together. This tool never returns the child's text: the closing message arrives as the settlement notice. `timeout_ms` defaults to 300000 (5m), accepts 10000–600000 (10s–10m), and refuses values outside that range. Not for background jobs (use `job_output`).",
    parameters: {
      type: "object",
      properties: {
        agent: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description:
            "A direct child's name from `list_agents`, or its durable session id. A string or an array of them.",
        },
        timeout_ms: {
          type: "integer",
          description:
            "Shared wait window in milliseconds: default 300000 (5m), accepted range 10000–600000 (10s–10m). Values outside this range are refused rather than clamped. Omit for the default.",
        },
      },
      required: ["agent"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["timedOut"],
        properties: {
          timedOut: { type: "boolean" },
          inboxArrived: { type: "boolean" },
          results: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "string" },
                ref: { type: "string" },
                state: { type: "string" },
                stopReason: { type: "string" },
                detail: { type: "string" },
              },
            },
          },
        },
      },
      render: (_args: Record<string, unknown> | undefined, value: WaitAgentOutput) => {
        const lines = (value.results ?? []).map((entry) => {
          const status =
            entry.stopReason === undefined
              ? `- ${entry.ref}: ${entry.state}`
              : `- ${entry.ref}: ${entry.state} (${entry.stopReason})`;
          // 中文：失败原因与残留 Team 任务提示放在状态行里，便于父会话决定重试、释放还是升级。
          return entry.detail === undefined ? status : `${status} — ${entry.detail}`;
        });
        const head = value.inboxArrived
          ? "wait_agent: new inbox message arrived (child message, notice, or user steer); handle it on the next step."
          : value.timedOut
            ? "wait_agent: timed out; these children are still running."
            : "wait_agent: ready.";
        return [{ type: "text", text: [head, ...lines].join("\n") }];
      },
    },
    // 中文：卡片头部与展开体，避免把参数原样当 JSON 打印。
    presentCall(args: Record<string, unknown> | undefined) {
      const refs = normalizeRefs(args?.agent);
      const who =
        refs.length === 0 ? "a child" : refs.length === 1 ? refs[0] : `${refs.length} children`;
      let budget = DEFAULT_TIMEOUT_MS;
      try {
        budget = resolveTimeout(args?.timeout_ms);
      } catch {
        // Card rendering must not throw on invalid args; execute() reports the error.
      }
      return {
        card: "generic",
        title: `Wait for ${who} (${formatShortDuration(budget)} cap)`,
        ...(refs.length === 0 ? {} : { content: [{ type: "text", text: refs.join("\n") }] }),
      };
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>, exec: ToolExecLike): Promise<WaitAgentOutput> {
      const caller = exec.agent;
      if (caller === undefined) throw new Error("wait_agent requires a calling agent");
      const refs = normalizeRefs(args.agent);
      if (refs.length === 0) {
        throw new Error('wait_agent: "agent" must be a non-empty string or an array of strings');
      }
      const timeoutMs = resolveTimeout(args.timeout_ms);
      const entries = await directChildren(ctx, caller.id, exec.signal);
      const targets: { readonly ref: string; readonly id: string }[] = [];
      const unknown: string[] = [];
      for (const ref of refs) {
        const id = await resolveChildRef(ctx, caller, ref, entries, exec.signal);
        if (id === undefined) {
          unknown.push(ref);
          continue;
        }
        if (!targets.some((target) => target.id === id)) targets.push({ ref, id });
      }
      if (unknown.length > 0) {
        const stringifiedHint = unknown.some(looksLikeStringifiedArray)
          ? '; received a JSON-stringified array — pass a JSON array of strings (e.g. ["id1", "id2"]) instead of a quoted string'
          : "";
        throw new Error(
          `wait_agent: ${unknown.map((ref) => `"${ref}"`).join(", ")} ` +
            `not a direct child of this agent (${formatDirectChildrenHint(entries)}${stringifiedHint}; only depth-1 children can be awaited)`,
        );
      }

      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;
      const initialInbox = nextStepIds(caller);
      /** Terminal outcomes decided so far, keyed by child id. */
      const outcomes = new Map<string, EvaluatedFact>();

      // Scan every requested target in one pass so all children that are ready
      // at the same moment are reported together rather than one by one.
      const decide = async (): Promise<boolean> => {
        for (const target of targets) {
          if (outcomes.has(target.id)) continue;
          const fact = await evaluate(target.id, exec.signal, entries, caller);
          if (fact.state === "running" || fact.state === "pending" || fact.state === "awaiting") {
            if (
              fact.state === "awaiting" &&
              Date.now() - startedAt >= START_GRACE_MS &&
              !started.has(target.id) &&
              !settled.has(target.id)
            ) {
              outcomes.set(target.id, { state: NOT_STARTED });
            }
            continue;
          }
          outcomes.set(target.id, fact);
        }
        return outcomes.size > 0;
      };

      const build = (timedOut: boolean, inboxArrived = false): WaitAgentOutput => {
        for (const target of targets) markChildChecked(ctx, caller.id, target.id);
        const results: WaitResultEntry[] = [];
        for (const target of targets) {
          const fact = outcomes.get(target.id);
          if (fact === undefined) {
            if (timedOut) {
              results.push({ id: target.id, ref: target.ref, state: "running" });
            }
            continue;
          }
          results.push({
            id: target.id,
            ref: target.ref,
            state: fact.state,
            ...(fact.stopReason === undefined ? {} : { stopReason: fact.stopReason }),
            ...(fact.detail === undefined ? {} : { detail: fact.detail }),
          });
        }
        return {
          timedOut,
          ...(inboxArrived ? { inboxArrived: true } : {}),
          results,
        };
      };

      if (await decide()) return build(false);
      // If new next-step input arrived while we were scanning, surface it now.
      for (const id of nextStepIds(caller)) {
        if (!initialInbox.has(id)) return build(false, true);
      }
      const outcome = await waitUntil(
        decide,
        wakeups,
        inboxWakeups,
        caller.id,
        deadline,
        exec.signal,
      );
      if (outcome === "timeout") {
        recordWaitTimedOut(ctx.agents, caller.id);
        return build(true);
      }
      return build(false, outcome === "inbox");
    },
  });

  registerPtcDeadlineExemption(ctx, "wait_agent");
}
