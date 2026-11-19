/**
 * `kagari-heartbeat` — periodic fact notices for long-running children.
 *
 * A running child gets one heartbeat per interval (first after 10min, then
 * every 30min) when the parent has not collected it recently (default quiet
 * window 10min). The notice is
 * facts only: elapsed time, last activity, last tool, last assistant line,
 * the last aborted turn's cause when one is recorded, and accumulated usage.
 * The first N notices wake the parent (followup when idle, steer when running);
 * after the wake budget they are injected without a wake.
 *
 * The plugin cannot suppress the framework's settlement notice; the heartbeat
 * covers the window before settlement. It reads the child's own session log
 * rather than the process-local agent registry: spawn delivers to the caller,
 * and a continuable child's later turns publish no manager lifecycle edge, so
 * the log is the only source every child shares (internal, AgentPort, resumed).
 * Because `last activity` folds every event time, the AgentPort
 * `plugin:agentport/activity` records emitted during a long reasoning turn keep
 * the reported activity current without a separate probe.
 */

import { lastTurnStart, readSuffix, settleTail } from "../lib/child-log.js";
import { lastReadAt } from "../lib/state.js";
import { sharedWatches, turnPhase } from "../lib/watch.js";

export const name = "kagari-heartbeat";

export const inject = ["agents", "sessionPersistence"];

/** Subagent watchdog horizon; longer observation belongs to a monitor policy. */
const WATCHDOG_MAX_GAP_MS = 10 * 60 * 1000;

const DEFAULTS = {
  firstIntervalMs: WATCHDOG_MAX_GAP_MS,
  intervalMs: WATCHDOG_MAX_GAP_MS,
  quietMs: WATCHDOG_MAX_GAP_MS,
  wakeBudget: 5,
  checkMs: 60 * 1000,
  /** Poll idle watches too; a new turn normally reopens the watch first. */
  observeIdle: false,
};

function textOf(blocks) {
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

function bound(text, max = 400) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/**
 * Cancellation cause of an aborted turn, as recorded by `turn/end`.
 * @param {object | undefined} reason - the turn-end reason.
 * @returns {string | undefined} `user`, `parent`, `hook[: reason]`, `disposed`, or `legacy`.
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

/** Fold the facts a heartbeat needs from a child session log. */
export function foldHeartbeat(events) {
  let lastTime;
  let lastTool;
  let lastAssistant = "";
  let usage;
  let lastEnd;
  for (const event of events) {
    if (typeof event.time === "number") lastTime = event.time;
    if (event.type === "tool/call" && typeof event.data?.name === "string")
      lastTool = event.data.name;
    if (event.type === "turn/end") lastEnd = event;
    if (event.type === "assistant/message") {
      const text = textOf(event.data?.message?.content);
      if (text !== "") lastAssistant = text;
      const record = event.data?.usage;
      if (record !== null && typeof record === "object") {
        usage = { ...usage };
        for (const [key, value] of Object.entries(record)) {
          if (typeof value === "number" && Number.isFinite(value))
            usage[key] = (usage[key] ?? 0) + value;
        }
      }
    }
  }
  const lastEndReason = lastEnd?.data?.reason;
  const lastEndKind =
    lastEnd === undefined
      ? undefined
      : typeof lastEndReason?.kind === "string"
        ? lastEndReason.kind
        : "unknown";
  const abortCause = abortCauseOf(lastEndReason);
  return {
    lastTime,
    lastTool,
    lastAssistant: bound(lastAssistant),
    usage,
    ...(lastEndKind === undefined ? {} : { lastEndKind }),
    ...(abortCause === undefined ? {} : { abortCause }),
  };
}

/** Whether this child is due for a heartbeat. */
export function heartbeatDue(record, now, config, readAt) {
  const first = !record.lastBeatAt;
  const threshold = first ? (config.firstIntervalMs ?? config.intervalMs) : config.intervalMs;
  if (now - record.startedAt < threshold) return false;
  if (!first && now - record.lastBeatAt < config.intervalMs) return false;
  if (readAt !== undefined && now - readAt < config.quietMs) return false;
  return true;
}

/** Build the parent-visible heartbeat message. */
export function buildHeartbeat(record, folded, now, randomId) {
  const elapsedMin = Math.max(1, Math.round((now - record.startedAt) / 60_000));
  const lines = [
    `kagari heartbeat: session ${record.childId} has been running for ${elapsedMin}m.`,
    "",
    ...(folded.lastTime === undefined
      ? []
      : [`- last activity: ${Math.max(0, Math.round((now - folded.lastTime) / 1000))}s ago`]),
    ...(folded.lastTool === undefined ? [] : [`- last tool: ${folded.lastTool}`]),
    ...(folded.lastAssistant === "" ? [] : [`- last assistant line: ${folded.lastAssistant}`]),
    ...(folded.abortCause === undefined ? [] : [`- last abort cause: ${folded.abortCause}`]),
    ...(folded.usage === undefined
      ? []
      : [
          `- usage: input=${folded.usage.inputTokens ?? 0} output=${folded.usage.outputTokens ?? 0}` +
            (folded.usage.totalTokens === undefined ? "" : ` total=${folded.usage.totalTokens}`),
        ]),
    "",
    "This is a progress fact, not a request. Continue with independent work, read the child, or interrupt it.",
  ];
  const text = lines.join("\n");
  const summary = `kagari heartbeat: ${record.childId} running ${elapsedMin}m`;
  return {
    role: "user",
    id: randomId,
    content: [{ type: "text", text }],
    source: { kind: "plugin:kagari-watchdog:progress", form: "notice", summary },
  };
}

/** Fold one observation window into the accumulated facts of a child. */
export function mergeFacts(previous, next) {
  const usage = { ...previous?.usage };
  for (const [key, value] of Object.entries(next?.usage ?? {})) {
    if (typeof value === "number" && Number.isFinite(value)) usage[key] = (usage[key] ?? 0) + value;
  }
  // A window that carries a turn end supersedes the previous abort cause: a
  // completed turn clears it, an aborted one replaces it. A window with no end
  // edge keeps whatever the earlier windows recorded.
  let abortCause;
  if (next?.lastEndKind !== undefined) {
    abortCause = next.abortCause;
  } else {
    abortCause = next?.abortCause ?? previous?.abortCause;
  }
  return {
    ...(next?.lastTime === undefined && previous?.lastTime === undefined
      ? {}
      : { lastTime: next?.lastTime ?? previous?.lastTime }),
    ...(next?.lastTool === undefined && previous?.lastTool === undefined
      ? {}
      : { lastTool: next?.lastTool ?? previous?.lastTool }),
    ...((next?.lastAssistant ?? "") === "" && (previous?.lastAssistant ?? "") === ""
      ? {}
      : {
          lastAssistant:
            (next?.lastAssistant ?? "") === "" ? previous.lastAssistant : next.lastAssistant,
        }),
    ...(abortCause === undefined ? {} : { abortCause }),
    ...(next?.lastEndKind === undefined ? {} : { lastEndKind: next.lastEndKind }),
    ...(Object.keys(usage).length === 0 ? {} : { usage }),
  };
}

/**
 * The settlement this observation window carries, if the child finished a turn.
 * @returns the settlement time, its turn, and the recorded stop reason.
 */
export const settlementOf = settleTail;

/** One check per process at a time: a second preset revision shares the registry. */
let checking = false;

export function apply(ctx, config = {}) {
  const bounded = (value, fallback) =>
    value === 0
      ? 0
      : Math.min(
          typeof value === "number" && Number.isFinite(value) ? value : fallback,
          WATCHDOG_MAX_GAP_MS,
        );
  const settings = {
    ...DEFAULTS,
    ...config,
    firstIntervalMs: bounded(config.firstIntervalMs, DEFAULTS.firstIntervalMs),
    intervalMs: bounded(config.intervalMs, DEFAULTS.intervalMs),
    quietMs: bounded(config.quietMs, DEFAULTS.quietMs),
  };
  const watches = sharedWatches();

  // A lifecycle start edge is a cheap hint, not the source of truth: it never
  // fires for every child and is absent for AgentPort children entirely. The
  // spawn tool registers the authoritative record.
  ctx.effect(
    () =>
      ctx.on("subagent/start", (info) => {
        const childId = info?.id;
        if (typeof childId !== "string") return;
        const child = ctx.agents.get(childId);
        const parentId = child?.session?.header?.parentSession;
        if (typeof parentId !== "string") return;
        try {
          watches.open({ parentId, childId, startedAt: Date.now(), provider: info?.provider });
        } catch {
          // Observation is best effort; the wake scan still covers settlements.
        }
      }),
    "kagari-heartbeat.start",
  );

  const check = async () => {
    if (checking) return;
    checking = true;
    let changed = false;
    try {
      // Retry a persist that failed on an earlier tick before reading again.
      try {
        watches.flush();
      } catch {
        return;
      }
      const now = Date.now();
      for (const record of watches.all()) {
        // A settled child is the wake tick's business, not the heartbeat's.
        if (record.settledAt !== undefined) continue;
        // An idle child has no running turn to report. A new turn reopens the
        // watch through spawn/send_message; reading every idle child's whole
        // log on every tick was the hot path on a large watch registry.
        if (!settings.observeIdle && record.phase === "idle") continue;
        let observed;
        try {
          observed = await readSuffix(ctx, record.childId, record.beatOffset);
        } catch {
          // The child log may not be listable yet; retry on the next tick.
          continue;
        }
        const events = observed.events;
        if (events.length > 0) {
          record.beatOffset = observed.next;
          record.lastSeenAt = now;
          const phase = turnPhase(events);
          if (phase === "running" && record.phase !== "running") {
            // A continued turn starts its own heartbeat clock: elapsed time and
            // the first interval count from this turn, not from the spawn.
            const started = lastTurnStart(events);
            if (started !== undefined) record.startedAt = started;
          }
          if (phase !== undefined) record.phase = phase;
          record.facts = mergeFacts(record.facts, foldHeartbeat(events));
          const settled = settlementOf(events, record.since ?? 0);
          if (settled !== undefined) {
            record.settledAt = settled.settledAt;
            if (settled.turn !== undefined) record.settledTurn = settled.turn;
            if (settled.stopReason !== undefined) record.settledStopReason = settled.stopReason;
            changed = true;
            continue;
          }
          changed = true;
        }
        // An idle child is never "running": a settlement ends the turn, and only
        // a later `turn/start` reopens it.
        if (record.phase !== "running") continue;
        // A parent that read the child recently is already watching it.
        const readAt = lastReadAt(record.childId);
        if (readAt !== undefined && readAt >= record.lastBeatAt) record.beats = 0;
        if (!heartbeatDue(record, now, settings, readAt)) continue;
        const parent = ctx.agents.get(record.parentId);
        if (parent === undefined) continue;
        const notice = buildHeartbeat(record, record.facts ?? {}, now, crypto.randomUUID());
        try {
          if (record.beats < settings.wakeBudget) {
            if (parent.status === "idle") parent.followup(notice);
            else parent.steer(notice);
          } else {
            parent.inject(notice);
          }
        } catch {
          // A parent that cannot take the notice now gets the next beat.
          continue;
        }
        record.lastBeatAt = now;
        record.beats += 1;
        changed = true;
      }
      if (changed) watches.save();
      // Only stragglers this observer never settled are retired here. A settled
      // record waits for the wake tick to record it; deleting it first would
      // drop the settlement.
      watches.pruneUnsettled(now);
    } catch {
      // A failed persist keeps the in-memory state; the next tick retries.
      watches.dirty = true;
    } finally {
      checking = false;
    }
  };

  if (settings.managedTimer !== false) {
    const timer = setInterval(() => {
      void check();
    }, settings.checkMs);
    timer.unref?.();
    ctx.effect(() => () => clearInterval(timer), "kagari-heartbeat.timer");
  }
  return { check };
}
