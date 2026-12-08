/**
 * DOM decorator that appends a live elapsed timer to the Host's blocking wait
 * tool disclosure rows (`job_output` when waiting/matching and `wait_agent`)
 * while preserving the Host's native structured `DetailsRow` presentation.
 * @module client/job-timers
 */

import { formatElapsed, translated } from "./i18n.ts";
import type {
  ClientContext,
  ClientDisposer,
  ClientSessionsService,
  SessionLogEvent,
  TranslateFn,
} from "./types.ts";

const JOB_WAIT_DEFAULT_MS = 120_000;
const JOB_WAIT_LIMIT_MS = 180_000;
/**
 * `wait_agent`'s window, mirrored from `src/plugins/agent-wait/index.ts`:
 * 300_000 ms default, clamped to 10_000..600_000 ms (10s..10m).
 */
const AGENT_WAIT_DEFAULT_MS = 300_000;
const AGENT_WAIT_MIN_MS = 10_000;
const AGENT_WAIT_MAX_MS = 600_000;
const TIMER_ATTR = "data-kagari-wait-timer";
const JOB_TOOL = "job_output";
const WAIT_AGENT_TOOL = "wait_agent";
const DECORATED_TOOLS = [JOB_TOOL, WAIT_AGENT_TOOL] as const;
type DecoratedTool = (typeof DECORATED_TOOLS)[number];

interface ActiveJobTimer {
  readonly el: HTMLElement;
  readonly startedAt: number;
  readonly limit: number | undefined;
}

/** Read the paired tool/call event from the Session's loaded window. */
function findToolCall(
  sessions: ClientSessionsService | undefined,
  sessionId: string,
  callId: string,
  toolName: DecoratedTool,
): SessionLogEvent | undefined {
  try {
    const binding = sessions?.binding?.(sessionId);
    const entries = binding?.eventSource?.getSnapshot?.().entries;
    if (!Array.isArray(entries)) return undefined;
    for (const entry of entries) {
      if (entry?.type !== "event") continue;
      const event = entry.event;
      if (
        event?.type === "tool/call" &&
        String(event.data?.callId) === callId &&
        event.data?.name === toolName
      ) {
        return event;
      }
    }
  } catch {
    // A missing or replaced Session binding falls back to first observation.
  }
  return undefined;
}

function parseCallArguments(
  call: SessionLogEvent | undefined,
): Record<string, unknown> | undefined {
  if (call === undefined) return undefined;
  try {
    const raw = call.data?.arguments;
    if (typeof raw !== "string") return {};
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function waitTimeout(toolName: DecoratedTool, args: Record<string, unknown>): number | null {
  if (toolName === WAIT_AGENT_TOOL) {
    const requested = args.timeout_ms;
    if (typeof requested !== "number" || !Number.isFinite(requested)) {
      return AGENT_WAIT_DEFAULT_MS;
    }
    return Math.min(AGENT_WAIT_MAX_MS, Math.max(AGENT_WAIT_MIN_MS, Math.trunc(requested)));
  }
  const waiting = args.wait === true || (typeof args.match === "string" && args.match.length > 0);
  if (!waiting) return null;
  const timeout = args.timeout_ms;
  return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
    ? Math.min(timeout, JOB_WAIT_LIMIT_MS)
    : JOB_WAIT_DEFAULT_MS;
}

/**
 * Keep the Host's structured `job_output` and `wait_agent` cards and append a
 * live elapsed timer to each running row's disclosure header.
 * Any unavailable input leaves the card untouched and warns once per call.
 */
export function installJobTimers(ctx: ClientContext, t: TranslateFn): ClientDisposer {
  if (typeof document === "undefined" || document.body === null) return () => {};
  if (typeof MutationObserver !== "function") {
    console.warn(
      "kagari wait timer: MutationObserver is unavailable; leaving Host cards unchanged",
    );
    return () => {};
  }
  const CALL_CACHE_MAX = 500;
  const WARNED_MAX = 500;
  const TOOL_SELECTOR =
    '[data-chat-call-id],[data-tool="job_output"],[data-tool="wait_agent"],[data-kagari-wait-timer]';
  const timers = new Map<string, ActiveJobTimer>();
  const callCache = new Map<string, SessionLogEvent>();
  const warned = new Set<string>();
  let disposed = false;
  let interval: ReturnType<typeof setInterval> | undefined;

  function ensureInterval(): void {
    if (disposed || interval !== undefined || timers.size === 0) return;
    interval = setInterval(refresh, 1_000);
  }

  function stopIntervalIfIdle(): void {
    if (interval !== undefined && timers.size === 0) {
      clearInterval(interval);
      interval = undefined;
    }
  }

  function warnOnce(callId: string, message: string): void {
    if (warned.has(callId)) return;
    warned.add(callId);
    while (warned.size > WARNED_MAX) {
      const oldest = warned.values().next();
      if (oldest.done === true) break;
      warned.delete(oldest.value);
    }
    console.warn(`kagari wait timer: ${message}`);
  }

  function cachedCall(
    sessionId: string,
    callId: string,
    toolName: DecoratedTool,
  ): SessionLogEvent | undefined {
    const key = `${sessionId}\u0000${toolName}\u0000${callId}`;
    if (callCache.has(key)) return callCache.get(key);
    const call = findToolCall(ctx.sessions, sessionId, callId, toolName);
    if (call !== undefined) {
      callCache.set(key, call);
      while (callCache.size > CALL_CACHE_MAX) {
        const oldest = callCache.keys().next();
        if (oldest.done === true) break;
        callCache.delete(oldest.value);
      }
    }
    return call;
  }

  function timerTarget(
    row: Element,
  ):
    | { readonly toolName: DecoratedTool; readonly tool: Element; readonly host: Element | null }
    | undefined {
    for (const toolName of DECORATED_TOOLS) {
      const tool = row.querySelector(`[data-tool="${toolName}"]`);
      if (tool !== null) {
        return { toolName, tool, host: tool.querySelector("[data-disclosure-header]") };
      }
    }
    return undefined;
  }

  function appendTimer(host: Element, callId: string, toolName: DecoratedTool): HTMLElement | null {
    const existing = host.querySelector(`[${TIMER_ATTR}]`);
    if (existing !== null) return existing as HTMLElement;
    try {
      const timer = document.createElement("span");
      timer.setAttribute(TIMER_ATTR, "");
      timer.className = "kagari-wait-timer";
      timer.setAttribute("aria-label", translated(t, "waiting"));
      host.append(timer);
      return timer;
    } catch {
      warnOnce(callId, `could not append the ${toolName} timer; leaving the Host card unchanged`);
      return null;
    }
  }

  function removeTimer(callId: string): void {
    const timer = timers.get(callId);
    if (timer === undefined) return;
    timer.el.remove();
    timers.delete(callId);
    stopIntervalIfIdle();
  }

  function setTimerText(
    el: HTMLElement,
    startedAt: number,
    limit: number | undefined,
    now: number,
  ): void {
    const text = formatElapsed(now - startedAt, limit);
    if (el.textContent !== text) el.textContent = text;
  }

  function refresh(): void {
    const now = Date.now();
    for (const [callId, timer] of timers) {
      if (!timer.el.isConnected) {
        timers.delete(callId);
        continue;
      }
      setTimerText(timer.el, timer.startedAt, timer.limit, now);
    }
    stopIntervalIfIdle();
  }

  function scanRows(): void {
    const present = new Set<string>();
    for (const row of document.querySelectorAll("[data-chat-call-id]")) {
      const target = timerTarget(row);
      if (target === undefined) continue;
      const callId = row.getAttribute("data-chat-call-id");
      if (callId === null || callId === "") continue;
      if (target.host === null) {
        warnOnce(callId, "tool row header is unavailable; leaving the Host card unchanged");
        continue;
      }
      const state = target.tool.getAttribute("data-state");
      if (state !== "running" && state !== "preparing") {
        removeTimer(callId);
        continue;
      }
      const sessionId = row
        .closest("[data-conversation-session]")
        ?.getAttribute("data-conversation-session");
      if (sessionId === null || sessionId === undefined) {
        warnOnce(callId, "no conversation session marker; leaving the Host card unchanged");
        continue;
      }
      const call = cachedCall(sessionId, callId, target.toolName);
      const args = parseCallArguments(call);
      const resolvedLimit = args === undefined ? undefined : waitTimeout(target.toolName, args);
      if (resolvedLimit === null) {
        removeTimer(callId);
        continue;
      }
      let startedAt: number;
      let limit: number | undefined;
      if (call !== undefined) {
        startedAt = call.time;
        limit = resolvedLimit;
      } else {
        const previous = timers.get(callId);
        startedAt = previous?.startedAt ?? Date.now();
        limit =
          previous?.limit ??
          (target.toolName === WAIT_AGENT_TOOL ? AGENT_WAIT_DEFAULT_MS : undefined);
        warnOnce(
          callId,
          "call event is outside the loaded window; timing starts at first observation",
        );
      }
      if (!Number.isFinite(startedAt)) {
        warnOnce(callId, "call start time is unavailable; leaving the Host card unchanged");
        continue;
      }
      const timer = appendTimer(target.host, callId, target.toolName);
      if (timer === null) continue;
      timers.set(callId, { el: timer, startedAt, limit });
      present.add(callId);
      setTimerText(timer, startedAt, limit, Date.now());
    }
    for (const callId of timers.keys()) {
      if (!present.has(callId)) removeTimer(callId);
    }
    if (timers.size > 0) ensureInterval();
    else stopIntervalIfIdle();
  }

  function scan(): void {
    try {
      scanRows();
    } catch (error) {
      warnOnce("scan", `timer scan failed: ${String(error)}; leaving Host cards unchanged`);
    }
  }

  let scheduled = false;
  let rafId: number | undefined;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  function schedule(): void {
    if (scheduled || disposed) return;
    scheduled = true;
    const run = (): void => {
      scheduled = false;
      rafId = undefined;
      timerId = undefined;
      if (disposed) return;
      scan();
    };
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(run);
      if (scheduled) rafId = id;
    } else {
      const id = setTimeout(run, 0);
      if (scheduled) timerId = id;
    }
  }

  const observer = new MutationObserver((mutations) => {
    const relevant = mutations.some((mutation) => {
      const target = mutation.target as Element | null;
      const targetInConversation =
        target !== null &&
        target.nodeType === 1 &&
        typeof target.closest === "function" &&
        target.closest("[data-conversation-session]") !== null;
      if (mutation.type === "attributes") {
        if (!targetInConversation) return false;
        const tool = target.getAttribute("data-tool");
        return tool === JOB_TOOL || tool === WAIT_AGENT_TOOL;
      }
      const changedNodes: Node[] = [];
      for (const node of mutation.addedNodes) changedNodes.push(node);
      for (const node of mutation.removedNodes) changedNodes.push(node);
      if (
        changedNodes.length > 0 &&
        changedNodes.every(
          (node) =>
            node.nodeType === 1 &&
            typeof (node as Element).hasAttribute === "function" &&
            (node as Element).hasAttribute(TIMER_ATTR),
        )
      ) {
        return false;
      }
      return changedNodes.some((node) => {
        if (node.nodeType !== 1) return false;
        const element = node as Element;
        if (!targetInConversation) {
          const isConversationRoot =
            typeof element.matches === "function" && element.matches("[data-conversation-session]");
          const containsConversationRoot =
            !isConversationRoot &&
            element.childElementCount > 0 &&
            typeof element.querySelector === "function" &&
            element.querySelector("[data-conversation-session]") !== null;
          if (!isConversationRoot && !containsConversationRoot) return false;
        }
        return (
          (typeof element.matches === "function" && element.matches(TOOL_SELECTOR)) ||
          (typeof element.querySelector === "function" &&
            element.querySelector(TOOL_SELECTOR) !== null)
        );
      });
    });
    if (relevant) schedule();
  });
  try {
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state"],
    });
  } catch (error) {
    console.warn(
      `kagari wait timer: observer setup failed: ${String(error)}; leaving Host cards unchanged`,
    );
    observer.disconnect();
    return () => {};
  }
  scan();
  return () => {
    disposed = true;
    observer.disconnect();
    if (interval !== undefined) {
      clearInterval(interval);
      interval = undefined;
    }
    if (rafId !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = undefined;
    if (timerId !== undefined) {
      clearTimeout(timerId);
      timerId = undefined;
    }
    scheduled = false;
    for (const timer of timers.values()) timer.el.remove();
    timers.clear();
    callCache.clear();
    warned.clear();
  };
}
