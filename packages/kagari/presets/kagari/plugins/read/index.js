/**
 * `kagari-read` — the scheduler's read operation.
 *
 * Waits on one or more direct child sessions and returns the first terminal
 * fact plus the child's own verbatim closing message. A child that already
 * settled is read from its session log; a live child is observed through the
 * scoped `subagent/end` event. One call is bounded (default and maximum
 * 600000 ms) and returns the ids still running.
 *
 * Spawn uses parent delivery, so the manager pushes one settlement notice per
 * final state. This tool is the explicit harvest: it returns a child's terminal
 * fact and verbatim closing output when the caller needs them, and it is also
 * the blocking wait. External terminal facts and labels come from the AgentPort
 * catalog; the AgentPort tools remain available for raw send/wait. The host's
 * notice remains independent; the wake plugin removes the duplicate notice when
 * this call returns the same child.
 *
 * Idle and stall facts fold every session event's time, so the AgentPort
 * `plugin:agentport/activity` records emitted while Codex reasons, streams, or
 * runs tools reset the clock exactly like a tool call does. There is no
 * separate liveness probe. The same record names the kind of work in progress,
 * so a peek reports what a running external child is doing. AgentPort flushes
 * that log only at settlement, so an external child's catalog row also carries
 * the live activity facts; they win over the fold, and the fold remains the
 * fallback for every row that carries none.
 */

import { newestAgentPortActivity, rowActivity } from "../lib/activity.js";
import { KAGARI_NAME_EVENT, readChildName } from "../lib/name.js";
import { briefAudit, getBrief } from "../lib/brief.js";
import { lastSnapshotAt, markRead, markSnapshot } from "../lib/state.js";
import { sharedLedger } from "../lib/wake-ledger.js";
import { directChildren } from "../lib/subagents.js";

export const name = "kagari-read";

export const inject = ["tools", "subagents", "agents", "sessionPersistence"];

const MAX_WAIT_MS = 600_000;
/** Idle threshold applied when the caller does not pass `stall_after_ms`. */
const DEFAULT_STALL_MS = 300_000;
/** Upper bound on unread settlement observations held by this plugin. */
const MAX_SETTLED = 256;

/** Text blocks of one message, in order. */
/** Injected notices are not the child's task brief. */
function isNotice(event) {
  const source = event?.data?.source;
  if (source === undefined || source === null) return false;
  return (
    source.form === "notice" ||
    (typeof source.kind === "string" && source.kind.startsWith("plugin:"))
  );
}

export function textOf(blocks) {
  if (!Array.isArray(blocks)) return "";
  const parts = [];
  for (const block of blocks) {
    if (
      block !== null &&
      typeof block === "object" &&
      block.type === "text" &&
      typeof block.text === "string"
    ) {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

/** Map a dsh turn-end reason to the terminal stop reason vocabulary. */
function stopReasonOf(kind) {
  if (kind === "completed" || kind === "error" || kind === "max-tokens") return kind;
  if (kind === "aborted" || kind === "interrupted") return "aborted";
  if (kind === "blocked") return "refusal";
  if (kind === "forked") return "completed";
  return "error";
}

/** Normalize turn/end.reason.error (LlmFailure) into a TerminalFact failure. */
function failureOf(reason) {
  const error = reason?.error;
  if (error === null || typeof error !== "object") return undefined;
  const failure = { message: typeof error.message === "string" ? error.message : String(error) };
  if (typeof error.code === "string" && error.code !== "") failure.code = error.code;
  if (typeof error.status === "number") failure.status = error.status;
  if (typeof error.requestId === "string" && error.requestId !== "")
    failure.requestId = error.requestId;
  return failure;
}

/**
 * Cancellation cause of an aborted turn (`user`, `parent`, `hook`, `disposed`,
 * or `legacy`). The durable turn/end records it under `reason.reason`; a
 * `hook` cause may add its own reason text.
 * @param {object | undefined} reason - `turn/end.data.reason`.
 * @returns {string | undefined} the cause, when the log recorded one.
 */
function abortCauseOf(reason) {
  if (reason?.kind !== "aborted") return undefined;
  const cause = reason.reason;
  if (cause === null || typeof cause !== "object" || typeof cause.kind !== "string") {
    return undefined;
  }
  if (cause.kind === "") return undefined;
  if (cause.kind === "hook" && typeof cause.reason === "string" && cause.reason !== "") {
    return `${cause.kind}: ${cause.reason}`;
  }
  return cause.kind;
}

/** Sum TokenUsage fields across one epoch. */
function mergeUsage(total, usage) {
  if (usage === null || typeof usage !== "object") return total;
  const next = { ...total };
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === "number" && Number.isFinite(value)) next[key] = (next[key] ?? 0) + value;
  }
  return next;
}

/** Terminal fact derived from one `subagent/end` observation (no usage/failure). */
export function factOfEnd(info) {
  const stopReason = typeof info?.stopReason === "string" ? info.stopReason : "unknown";
  const output = textOf(info?.lastAssistantMessage);
  return {
    sessionId: String(info?.id ?? ""),
    outcome: stopReason === "completed" && output !== "" ? "success" : "failure",
    stopReason,
    output,
    ...(typeof info?.turn === "number" ? { turn: info.turn } : {}),
  };
}

const RECENT_LIMIT = 4;

/** One line of a Tool call's arguments, for a peek summary. */
function condenseArguments(raw) {
  if (typeof raw !== "string" || raw === "") return "";
  let text = raw;
  try {
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object") {
      const hint = parsed.command ?? parsed.description ?? parsed.path ?? parsed.file_path;
      if (typeof hint === "string") text = hint;
    }
  } catch {
    // Not JSON: the first line of the raw text still describes the call.
  }
  const line = text.split("\\n").find((part) => part.trim() !== "") ?? "";
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
}

/**
 * Read a child's durable log for its latest terminal turn.
 * @returns `{ found, fact }`; `found` is false when no turn has ended yet.
 */
export async function readTerminal(ctx, id, signal, options = {}) {
  const since = typeof options.since === "number" ? options.since : undefined;
  const handle = await ctx.sessionPersistence.open(id, "read", { signal });
  try {
    const { events } = await handle.read(0, undefined, { signal });
    let currentStart;
    let currentOutput = "";
    let currentUsage;
    let lastEnd;
    let lastStart;
    let lastOutput = "";
    let lastUsage;
    let name;
    let lastActivityAt;
    let firstUserText;
    let sawAssistant = false;
    let toolCallsSinceLastRead = 0;
    /** Last few things this child did, so a peek says what it is doing. */
    const recent = [];
    let toolCalls = 0;
    let contextPeak = 0;
    let contextSum = 0;
    let contextCount = 0;
    let lastContextPeak = 0;
    let lastContextSum = 0;
    let lastContextCount = 0;
    let lastToolCalls = 0;
    const inherited =
      typeof handle.inheritedEventCount === "number"
        ? handle.inheritedEventCount
        : typeof handle.session?.inheritedEventCount === "number"
          ? handle.session.inheritedEventCount
          : 0;
    let index = -1;
    for (const event of events) {
      index += 1;
      if (
        typeof event.time === "number" &&
        (lastActivityAt === undefined || event.time > lastActivityAt)
      ) {
        lastActivityAt = event.time;
      }
      // Forked children inherit the parent's history. Only the child's own
      // suffix can produce its terminal fact, usage, or brief.
      if (index < inherited) continue;
      if (event.type === "tool/call") {
        if (since === undefined || (typeof event.time === "number" && event.time > since)) {
          toolCallsSinceLastRead += 1;
        }
        toolCalls += 1;
        if (index >= inherited) {
          recent.push({
            ...(typeof event.time === "number" ? { at: event.time } : {}),
            kind: "tool",
            ...(typeof event.data?.name === "string" ? { name: event.data.name } : {}),
            text: condenseArguments(event.data?.arguments),
          });
          if (recent.length > RECENT_LIMIT) recent.shift();
        }
      }
      if (typeof event.type === "string" && event.type.startsWith("user/")) {
        if (
          index >= inherited &&
          !sawAssistant &&
          firstUserText === undefined &&
          !isNotice(event)
        ) {
          const text = textOf(event.data?.content ?? event.data?.message?.content);
          if (text !== "") firstUserText = text;
        }
      }
      if (event.type === KAGARI_NAME_EVENT) {
        if (typeof event.data?.title === "string") name = event.data.title;
        continue;
      }
      if (event.type === "turn/start") {
        currentStart = event;
        currentOutput = "";
        currentUsage = undefined;
        // Context/tool accounting is per epoch: the terminal fact reports the
        // latest turn only, never a mix of earlier turns.
        toolCalls = 0;
        contextPeak = 0;
        contextSum = 0;
        contextCount = 0;
        continue;
      }
      if (event.type === "assistant/message") {
        if (index >= inherited) sawAssistant = true;
        const text = textOf(event.data?.message?.content);
        if (text !== "") currentOutput = text;
        if (index >= inherited && text !== "") {
          recent.push({
            ...(typeof event.time === "number" ? { at: event.time } : {}),
            kind: "assistant",
            text: text.length > 240 ? `${text.slice(0, 240)}…` : text,
          });
          if (recent.length > RECENT_LIMIT) recent.shift();
        }
        currentUsage = mergeUsage(currentUsage, event.data?.usage);
        const record = event.data?.usage;
        if (record !== null && typeof record === "object") {
          const context = (record.cacheReadTokens ?? 0) + (record.inputTokens ?? 0);
          if (context > 0) {
            contextPeak = Math.max(contextPeak, context);
            contextSum += context;
            contextCount += 1;
          }
        }
        continue;
      }
      if (event.type === "turn/end") {
        lastEnd = event;
        lastStart = currentStart;
        lastOutput = currentOutput;
        lastUsage = currentUsage;
        // Freeze this epoch's accounting; a later unfinished turn must not
        // bleed into the terminal fact of the completed one.
        lastContextPeak = contextPeak;
        lastContextSum = contextSum;
        lastContextCount = contextCount;
        lastToolCalls = toolCalls;
      }
    }
    // Mid-turn the child log holds AgentPort activity records only: they say
    // what the child is doing before its transcript lands at turn end.
    const agentPortActivity = newestAgentPortActivity(events, inherited);
    const activity = {
      ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
      ...(agentPortActivity === undefined ? {} : { lastActivityKind: agentPortActivity.kind }),
      toolCallsSinceLastRead,
      recent,
    };
    if (lastEnd === undefined) return { found: false, fact: undefined, activity };
    const reason = lastEnd.data?.reason ?? {};
    const stopReason = stopReasonOf(typeof reason.kind === "string" ? reason.kind : "unknown");
    const fact = {
      sessionId: id,
      outcome: lastOutput !== "" && stopReason === "completed" ? "success" : "failure",
      stopReason,
      output: lastOutput,
    };
    if (name !== undefined) fact.name = name;
    if (typeof lastEnd.data?.turn === "number") fact.turn = lastEnd.data.turn;
    const failure = failureOf(reason);
    if (failure !== undefined) fact.failure = failure;
    else {
      // An aborted turn has no LlmFailure; the existing `failure` slot is the
      // only fact channel the schema exposes for its cancellation cause.
      const abortCause = abortCauseOf(reason);
      if (abortCause !== undefined) fact.failure = { message: `aborted by ${abortCause}` };
    }
    if (lastUsage !== undefined) {
      fact.usage = { ...lastUsage };
      if (lastContextCount > 0) {
        fact.usage.contextPeak = lastContextPeak;
        fact.usage.contextMean = Math.round(lastContextSum / lastContextCount);
      }
      fact.usage.toolCalls = lastToolCalls;
      if (
        lastStart !== undefined &&
        typeof lastStart.time === "number" &&
        typeof lastEnd.time === "number"
      ) {
        fact.usage.wallMs = Math.max(0, lastEnd.time - lastStart.time);
      }
    }
    if (firstUserText !== undefined) fact.briefComplete = briefAudit(firstUserText);
    if (
      lastStart !== undefined &&
      typeof lastStart.time === "number" &&
      typeof lastEnd.time === "number"
    ) {
      fact.wallClockMs = Math.max(0, lastEnd.time - lastStart.time);
    }
    if (lastActivityAt !== undefined) {
      fact.lastActivityAt = lastActivityAt;
      fact.idleMs = Math.max(0, Date.now() - lastActivityAt);
    }
    fact.toolCallsSinceLastRead = toolCallsSinceLastRead;
    return { found: true, fact, activity };
  } finally {
    await handle.close();
  }
}

/** Convert an AgentPort catalog terminal fact into the read result shape. */
function terminalFact(terminal, id) {
  return {
    sessionId: terminal.sessionId ?? id,
    outcome: terminal.outcome,
    stopReason: terminal.stopReason,
    output: terminal.output,
    ...(terminal.failure === undefined ? {} : { failure: terminal.failure }),
    ...(terminal.turn === undefined ? {} : { turn: terminal.turn }),
    ...(terminal.usage === undefined ? {} : { usage: terminal.usage }),
    ...(terminal.wallClockMs === undefined ? {} : { wallClockMs: terminal.wallClockMs }),
  };
}

/** Marks facts synthesized from an unreadable log; they must not confirm collection. */
const SYNTHETIC = Symbol("kagari.synthetic");

/** Remove the internal marker before a fact crosses the tool's lossless-JSON output. */
function stripSynthetic(results) {
  for (const result of results) delete result[SYNTHETIC];
  return results;
}

/** Terminal fact for a non-running child whose log has no readable completed turn. */
function noTerminalFact(id, error) {
  return {
    sessionId: id,
    outcome: "failure",
    stopReason: "error",
    output: "",
    [SYNTHETIC]: true,
    failure: {
      message:
        error === undefined
          ? "no terminal turn in the session log"
          : `session log unreadable: ${error instanceof Error ? error.message : String(error)}`,
    },
  };
}

function statusOf(ctx, id) {
  const agent = ctx.agents.get(id);
  if (agent === undefined) return "absent";
  return agent.status === "running" ? "running" : "idle";
}

function render(value) {
  const lines = [];
  for (const result of value.results) {
    lines.push(
      `${result.sessionId}${result.name === undefined ? "" : ` (${result.name})`}: ${result.outcome} (${result.stopReason})`,
    );
    if (result.wallClockMs !== undefined) lines.push(`wall clock: ${result.wallClockMs}ms`);
    if (result.idleMs !== undefined) {
      lines.push(
        `idle ${Math.round(result.idleMs / 1000)}s; tool calls since last read: ${result.toolCallsSinceLastRead ?? 0}`,
      );
    }
    if (result.usage?.contextPeak !== undefined) {
      lines.push(
        `context peak ${Math.round(result.usage.contextPeak / 1000)}k; mean ${Math.round((result.usage.contextMean ?? 0) / 1000)}k`,
      );
    }
    if (result.failure !== undefined) {
      const code = result.failure.code === undefined ? "" : ` [${result.failure.code}]`;
      lines.push(`failure${code}: ${result.failure.message}`);
    }
    if (result.output !== "") lines.push("", result.output);
  }
  for (const child of value.pending ?? []) {
    const kind = child.lastActivityKind === undefined ? "" : ` (${child.lastActivityKind})`;
    lines.push(
      `  running: ${child.sessionId} idle ${Math.round((child.idleMs ?? 0) / 1000)}s${kind}; tool calls since last read: ${child.toolCallsSinceLastRead ?? 0}`,
    );
  }
  if (value.waitMs !== undefined) lines.push("", `read waited ${Math.round(value.waitMs / 1000)}s`);
  if (value.stalled)
    lines.push(
      "",
      "read returned early: every running session has been idle past the stall threshold",
    );
  if (value.timedOut) lines.push("", "read timed out; the listed sessions are still running");
  return lines.length === 0 ? "nothing settled" : lines.join("\n");
}

export function apply(ctx) {
  /** Latest terminal observation received while this plugin has been mounted. */
  const settled = new Map();
  /**
   * Terminal fact -> the child session id the caller asked for. An AgentPort
   * child reports its remote transcript path as `sessionId`, while the wake
   * ledger and the watch registry are keyed by the child session id, so
   * collection must use the id the caller named.
   */
  const requestedIds = new WeakMap();
  const remember = (value, id) => {
    requestedIds.set(value, id);
    return value;
  };
  /** Mark only the children whose terminal fact this call actually returns. */
  const collected = (value) => {
    for (const result of value.results) {
      markRead(result.sessionId, result.lastActivityAt ?? Date.now());
      if (result.lastActivityAt !== undefined)
        markSnapshot(result.sessionId, result.lastActivityAt);
    }
    for (const child of value.pending ?? []) {
      markRead(child.sessionId, child.lastActivityAt ?? Date.now());
      if (child.lastActivityAt !== undefined) markSnapshot(child.sessionId, child.lastActivityAt);
    }
    return value;
  };

  ctx.effect(
    () =>
      ctx.on("subagent/end", (info) => {
        const id = info?.id;
        if (typeof id !== "string") return;
        settled.set(id, factOfEnd(info));
        while (settled.size > MAX_SETTLED) {
          const oldest = settled.keys().next().value;
          if (oldest === undefined) break;
          settled.delete(oldest);
        }
      }),
    "kagari-read.settlement",
  );

  ctx.tools.register({
    name: "subagent_read",
    description:
      "Read one or more direct child sessions. Waits until ANY target settles, then returns the terminal reason and the child's own verbatim closing message; ids still running are listed so another call can wait for them. A target that is running a later turn is waited on rather than returning its previous settlement. One call is bounded (default and maximum 600000 ms); a larger timeout_ms is rejected. Spawn pushes one settlement notice at a final state; call this tool for the child's verbatim terminal fact or when you must block. When this call returns a child, its duplicate notice is suppressed. Pass peek: true to return at once with what each running child is doing instead of waiting.",
    parameters: {
      type: "object",
      properties: {
        subagent_ids: {
          type: "array",
          items: { type: "string" },
          description:
            "Direct child session ids to read (at least one); watched concurrently, first settlement returns.",
        },
        timeout_ms: {
          type: "integer",
          description:
            "Optional maximum wait in milliseconds, default and maximum 600000; omit for the ceiling.",
        },
        stall_after_ms: {
          type: "integer",
          description:
            "Optional idle threshold in milliseconds (default 300000): when every still-running target has been idle at least this long, return early with stalled=true and per-target idle facts.",
        },
        peek: {
          type: "boolean",
          // 中文：peek 立即返回每个运行中子会话正在做什么——最近的工具调用与助手文本，
          // 或（AgentPort 子会话在回合进行中还没有这两样时）它最新的活动类型
          // （text/thinking/tool）；总之不等待结算。
          description:
            "Return immediately with what each running child is doing — its recent tool calls and assistant text, or for an AgentPort child mid-turn its newest activity kind (text, thinking, or tool) — instead of waiting for it to settle.",
        },
      },
      required: ["subagent_ids"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["results", "running", "pending", "stalled", "timedOut"],
        properties: {
          results: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["sessionId", "outcome", "stopReason", "output"],
              properties: {
                sessionId: { type: "string" },
                name: { type: "string" },
                turn: { type: "integer" },
                outcome: { type: "string" },
                stopReason: { type: "string" },
                output: { type: "string" },
                failure: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    message: { type: "string" },
                    code: { type: "string" },
                    status: { type: "number" },
                    requestId: { type: "string" },
                  },
                },
                usage: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    inputTokens: { type: "number" },
                    outputTokens: { type: "number" },
                    totalTokens: { type: "number" },
                    cacheReadTokens: { type: "number" },
                    cacheWriteTokens: { type: "number" },
                    reasoningTokens: { type: "number" },
                    contextPeak: { type: "number" },
                    contextMean: { type: "number" },
                    toolCalls: { type: "number" },
                    wallMs: { type: "number" },
                  },
                },
                wallClockMs: { type: "integer" },
                lastActivityAt: { type: "number" },
                idleMs: { type: "integer" },
                toolCallsSinceLastRead: { type: "integer" },
                settled: { type: "boolean" },
                briefComplete: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    goal: { type: "boolean" },
                    acceptance: { type: "boolean" },
                    constraints: { type: "boolean" },
                    scope: { type: "boolean" },
                    interaction: { type: "boolean" },
                  },
                },
              },
            },
          },
          pending: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["sessionId", "toolCallsSinceLastRead", "settled"],
              properties: {
                sessionId: { type: "string" },
                lastActivityAt: { type: "number" },
                idleMs: { type: "integer" },
                lastActivityKind: { type: "string" },
                toolCallsSinceLastRead: { type: "integer" },
                settled: { type: "boolean" },
                recentActivity: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      at: { type: "number" },
                      kind: { type: "string" },
                      name: { type: "string" },
                      text: { type: "string" },
                    },
                  },
                },
              },
            },
          },
          stalled: { type: "boolean" },
          waitMs: { type: "integer" },
          running: { type: "array", items: { type: "string" } },
          timedOut: { type: "boolean" },
        },
      },
      render: (_args, value) => [{ type: "text", text: render(value) }],
    },
    presentCall(args) {
      return {
        card: "generic",
        title: `Read ${Array.isArray(args?.subagent_ids) ? args.subagent_ids.length : 0} subagent(s)`,
      };
    },
    presentResult(_args, result) {
      if (result.isError) return undefined;
      return { card: "generic", title: "Subagent results", content: result.content };
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const waitStartedAt = Date.now();
      const ids = [...new Set(Array.isArray(args.subagent_ids) ? args.subagent_ids : [])];
      if (ids.length === 0)
        throw new Error("subagent_read requires a non-empty subagent_ids array");
      const parent = exec.agent;
      if (parent === undefined) throw new Error("subagent_read requires a calling agent");

      const children = await directChildren(ctx, parent.id, exec.signal);
      const entries = new Map(children.map((entry) => [entry.id, entry]));
      const known = new Set(entries.keys());
      const unknown = ids.filter((id) => !known.has(id));
      if (unknown.length > 0) {
        throw new Error(`subagent_read: not a direct child of this agent: ${unknown.join(", ")}`);
      }
      /** Catalog terminal fact for an external AgentPort child, if present. */
      const catalogFact = (id) => {
        const terminal = entries.get(id)?.terminal;
        return terminal === undefined ? undefined : terminalFact(terminal, id);
      };
      /**
       * Activity facts for a still-running child, used by pending/stall reporting.
       * An AgentPort child's catalog row is fresher than its session log, which
       * the service flushes only at settlement; every other child folds the log.
       */
      const activityOf = async (id) => {
        const row = rowActivity(entries.get(id));
        const terminal = await readTerminal(ctx, id, exec.signal, {
          since: lastSnapshotAt(id),
        }).catch(() => ({ found: false }));
        const activity = terminal.activity ?? {};
        const lastActivityAt = row.lastActivityAt ?? activity.lastActivityAt;
        const lastActivityKind = row.lastActivityKind ?? activity.lastActivityKind;
        return {
          sessionId: id,
          settled: false,
          ...(lastActivityAt === undefined
            ? {}
            : { lastActivityAt, idleMs: Math.max(0, Date.now() - lastActivityAt) }),
          toolCallsSinceLastRead: activity.toolCallsSinceLastRead ?? 0,
          ...(lastActivityKind === undefined ? {} : { lastActivityKind }),
          ...(Array.isArray(activity.recent) && activity.recent.length > 0
            ? { recentActivity: activity.recent }
            : {}),
        };
      };
      const pendingList = async (pending) => Promise.all([...pending].map(activityOf));
      const bounded = (promise, ms) => {
        let timer;
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve(undefined), ms);
        });
        return Promise.race([promise.finally(() => clearTimeout(timer)), timeout]);
      };
      const collect = async (results, pending, extra = {}, waited = false) => {
        const ids = [...pending];
        let facts = extra.pendingFacts;
        if (facts === undefined && extra.skipActivity !== true) {
          const activityBudget = Math.max(0, Math.min(150, budgetLeft));
          if (activityBudget >= 10) {
            const started = Date.now();
            facts = await bounded(pendingList(pending), activityBudget);
            budgetLeft -= Date.now() - started;
          }
        }
        const value = {
          results,
          running: ids,
          pending:
            facts ??
            ids.map((sessionId) => ({ sessionId, toolCallsSinceLastRead: 0, settled: false })),
          stalled: false,
          timedOut: false,
          ...extra,
        };
        delete value.skipActivity;
        delete value.pendingFacts;
        const elapsed = Date.now() - waitStartedAt;
        if (waited || elapsed >= 50) value.waitMs = elapsed;
        const collectedValue = collected(value);
        const ledger = sharedLedger();
        for (const result of collectedValue.results) {
          if (result[SYNTHETIC] === true) continue;
          // An external child reports its remote transcript path as the fact
          // id; the ledger is keyed by the child session the caller asked for.
          ledger.markCollected(
            parent.id,
            requestedIds.get(result) ?? result.sessionId,
            result.turn,
          );
        }
        stripSynthetic(collectedValue.results);
        return collectedValue;
      };
      const enrichNames = async (results) => {
        for (const result of results) {
          if (result.name === undefined) {
            const name =
              entries.get(result.sessionId)?.label ??
              (await readChildName(ctx, result.sessionId, exec.signal));
            if (name !== undefined) result.name = name;
          }
        }
        return results;
      };

      const withBrief = async (fact) => {
        if (fact.briefComplete !== undefined) return fact;
        const audit = getBrief(fact.sessionId);
        if (audit !== undefined) return { ...fact, briefComplete: audit };
        if (typeof fact.sessionId !== "string") return fact;
        if (budgetLeft < 10) return fact;
        const terminal = await take(readTerminal(ctx, fact.sessionId, exec.signal, {})).catch(
          () => undefined,
        );
        const durable = terminal?.found ? terminal.fact?.briefComplete : undefined;
        return durable === undefined ? fact : { ...fact, briefComplete: durable };
      };
      if (typeof args.timeout_ms === "number" && args.timeout_ms > MAX_WAIT_MS) {
        throw new Error(
          `subagent_read: "timeout_ms" ${args.timeout_ms} exceeds the maximum ${MAX_WAIT_MS}ms; ` +
            `the wait was not started because it would be truncated. ` +
            `Retry with timeout_ms <= ${MAX_WAIT_MS}.`,
        );
      }
      const timeoutMs =
        typeof args.timeout_ms === "number" && args.timeout_ms > 0
          ? Math.min(args.timeout_ms, MAX_WAIT_MS)
          : MAX_WAIT_MS;
      const scanBudget = Math.max(20, Math.min(300, timeoutMs));
      let budgetLeft = timeoutMs;
      if (args.peek === true) {
        // No waiting: answer with what each child is doing right now.
        return await collect([], new Set(ids));
      }
      const take = async (promise) => {
        const started = Date.now();
        const value = await bounded(promise, Math.max(10, Math.min(scanBudget, budgetLeft)));
        budgetLeft -= Date.now() - started;
        return value;
      };
      const results = [];
      const pending = new Set();
      const unresolved = new Set();
      for (const id of ids) {
        if (budgetLeft <= 0) {
          unresolved.add(id);
          continue;
        }
        if (statusOf(ctx, id) === "running") {
          pending.add(id);
          continue;
        }
        const catalog = catalogFact(id);
        if (catalog !== undefined) {
          results.push(remember(await withBrief({ ...catalog, settled: true }), id));
          settled.delete(id);
          continue;
        }
        const observed = settled.get(id);
        if (observed !== undefined) {
          const scan = await take(
            readTerminal(ctx, id, exec.signal, { since: lastSnapshotAt(id) }).catch(() => ({
              found: false,
            })),
          );
          if (scan === undefined) {
            unresolved.add(id);
            continue;
          }
          const terminal = scan ?? { found: false };
          results.push(
            remember(
              await withBrief({ ...(terminal.found ? terminal.fact : observed), settled: true }),
              id,
            ),
          );
          settled.delete(id);
          continue;
        }
        const scan = await take(
          readTerminal(ctx, id, exec.signal, { since: lastSnapshotAt(id) }).catch((error) => ({
            found: false,
            error,
          })),
        );
        if (scan === undefined) {
          unresolved.add(id);
          continue;
        }
        const terminal = scan ?? { found: false };
        if (terminal.found)
          results.push(remember(await withBrief({ ...terminal.fact, settled: true }), id));
        else if (terminal.error === undefined) {
          // spawn registers the child before its first turn starts; an idle
          // or not-yet-registered child without a terminal is starting or
          // between turns, not a settled failure. Wait for the next terminal.
          pending.add(id);
        } else results.push(remember({ ...noTerminalFact(id, terminal.error), settled: true }, id));
      }

      if (budgetLeft <= 0 || unresolved.size > 0) {
        for (const id of unresolved) pending.add(id);
        for (const id of ids) {
          if (!results.some((r) => r.sessionId === id)) pending.add(id);
        }
        return await collect(results, pending, { timedOut: true, skipActivity: true });
      }
      if (results.length > 0 || pending.size === 0) {
        if (budgetLeft > 10) {
          const started = Date.now();
          await bounded(enrichNames(results), Math.min(200, budgetLeft));
          budgetLeft -= Date.now() - started;
        }
        return await collect(results, pending);
      }

      const stallAfterMs =
        typeof args.stall_after_ms === "number" && args.stall_after_ms > 0
          ? Math.min(args.stall_after_ms, MAX_WAIT_MS)
          : DEFAULT_STALL_MS;

      return await new Promise((resolve) => {
        let finished = false;
        let timer;
        let stallTimer;
        let off;
        const inFlight = new Set();
        const finish = (resultsNow, pendingNow, extra = {}) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          clearInterval(stallTimer);
          off?.();
          exec.signal?.removeEventListener("abort", onAbort);
          // Deadline respect: timeout returns immediately without log reads;
          // settlement paths bound their own reads below.
          bounded(collect(resultsNow, pendingNow, extra, true), 400).then((value) => {
            if (value !== undefined) {
              resolve(value);
              return;
            }
            const ids = [...pendingNow];
            resolve(
              collected({
                results: stripSynthetic(resultsNow),
                running: ids,
                pending: ids.map((sessionId) => ({
                  sessionId,
                  toolCallsSinceLastRead: 0,
                  settled: false,
                })),
                stalled: false,
                timedOut: extra.timedOut === true,
                ...(extra.stalled === true ? { stalled: true } : {}),
                waitMs: Date.now() - waitStartedAt,
              }),
            );
          }, resolve);
        };
        const onAbort = () => finish([], pending, { timedOut: false });
        const onEnd = (info) => {
          const id = info?.id;
          if (typeof id !== "string" || !pending.has(id) || inFlight.has(id)) return;
          inFlight.add(id);
          clearTimeout(timer);
          const catalog = catalogFact(id);
          const factPromise =
            catalog === undefined
              ? bounded(readTerminal(ctx, id, exec.signal, { since: lastSnapshotAt(id) }), 800)
                  .then((terminal) => (terminal?.found ? terminal.fact : factOfEnd(info)))
                  .catch(() => factOfEnd(info))
              : Promise.resolve(catalog);
          factPromise.then(
            async (fact) => {
              const withSettled = remember(await withBrief({ ...fact, settled: true }), id);
              settled.delete(id);
              pending.delete(id);
              inFlight.delete(id);
              results.push(withSettled);
              await bounded(enrichNames([withSettled]), 200);
              finish([...results], pending);
            },
            () => {
              inFlight.delete(id);
            },
          );
        };

        // The event may have landed between the initial scan and this listener.
        // A running child has started another turn, so its previous settlement
        // is stale and must not be returned.
        const reconcile = async () => {
          for (const id of Array.from(pending)) {
            if (statusOf(ctx, id) === "running") continue;
            const catalog = catalogFact(id);
            if (catalog !== undefined) {
              pending.delete(id);
              settled.delete(id);
              results.push(remember(await withBrief({ ...catalog, settled: true }), id));
              continue;
            }
            const observed = settled.get(id);
            const terminal = (await bounded(
              readTerminal(ctx, id, exec.signal, { since: lastSnapshotAt(id) }),
              500,
            ).catch(() => ({ found: false }))) ?? { found: false };
            const fact = terminal.found ? terminal.fact : observed;
            if (fact === undefined) continue;
            pending.delete(id);
            settled.delete(id);
            results.push(remember(await withBrief({ ...fact, settled: true }), id));
          }
        };

        timer = setTimeout(
          () => finish([], pending, { timedOut: true, skipActivity: true }),
          timeoutMs,
        );
        reconcile().then(() => {
          if (finished) return;
          if (results.length > 0 || pending.size === 0) {
            enrichNames(results).then(() => finish(results, pending));
            return;
          }
          off = ctx.on("subagent/end", onEnd);
          let checking = false;
          stallTimer = setInterval(
            () => {
              if (finished || checking) return;
              checking = true;
              (async () => {
                // A settlement is being materialized: it must win over stall.
                if (inFlight.size > 0) return;
                await reconcile();
                if (results.length > 0) {
                  await bounded(enrichNames(results), 200);
                  finish(results, pending);
                  return;
                }
                if (pending.size === 0) {
                  finish(results, pending);
                  return;
                }
                // Read activity AFTER reconcile so a child that just settled or
                // produced new events cannot be judged stale by an old snapshot.
                const facts = (await bounded(pendingList(pending), 800)) ?? [];
                // A settlement may have started while we were reading: it wins.
                if (inFlight.size > 0) return;
                const changed = [...pending].some((id) => statusOf(ctx, id) !== "running");
                if (changed) {
                  await reconcile();
                  if (results.length > 0) {
                    await bounded(enrichNames(results), 200);
                    finish(results, pending);
                  }
                  return;
                }
                const current = facts.filter((f) => pending.has(f.sessionId));
                const fresh = current.filter((f) => (f.idleMs ?? 0) < stallAfterMs);
                if (current.length === pending.size && fresh.length === 0) {
                  finish(results, pending, { stalled: true, pendingFacts: current });
                }
              })()
                .catch(() => {})
                .finally(() => {
                  checking = false;
                });
            },
            Math.min(30_000, Math.max(250, Math.floor(stallAfterMs / 4))),
          );
          if (exec.signal !== undefined) {
            if (exec.signal.aborted) {
              onAbort();
              return;
            }
            exec.signal.addEventListener("abort", onAbort, { once: true });
          }
        });
      });
    },
  });
}
