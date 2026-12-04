/**
 * DOM decorator that appends a live elapsed timer to the Host's `job_output`
 * disclosure row while a blocking wait (`wait: true` or `match`) is active.
 * @module client/job-timers
 */

import { formatElapsed, translated } from "./i18n.ts";
import { STYLE_ID } from "./styles.ts";
import type {
  ClientContext,
  ClientDisposer,
  ClientSessionsService,
  SessionLogEvent,
  TranslateFn,
} from "./types.ts";

const WAIT_DEFAULT_MS = 120_000;
const WAIT_LIMIT_MS = 180_000;
const TIMER_ATTR = "data-kagari-wait-timer";
const JOB_TOOL = "job_output";

interface ActiveJobTimer {
  readonly el: HTMLElement;
  readonly startedAt: number;
  readonly limit: number | undefined;
}

/** Read the paired tool/call event from the Session's loaded window. */
function findJobCall(
  sessions: ClientSessionsService | undefined,
  sessionId: string,
  callId: string,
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
        event.data?.name === JOB_TOOL
      ) {
        return event;
      }
    }
  } catch {
    // A missing or replaced Session binding falls back to first observation.
  }
  return undefined;
}

function jobWaitArguments(call: SessionLogEvent | undefined): Record<string, unknown> | undefined {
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

function jobTimeout(args: Record<string, unknown>): number | null {
  const waiting = args.wait === true || (typeof args.match === "string" && args.match.length > 0);
  if (!waiting) return null;
  const timeout = args.timeout_ms;
  return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
    ? Math.min(timeout, WAIT_LIMIT_MS)
    : WAIT_DEFAULT_MS;
}

/**
 * Keep the Host's `job_output` card and append a timer to its row.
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
  const timers = new Map<string, ActiveJobTimer>();
  const callCache = new Map<string, SessionLogEvent>();
  const warned = new Set<string>();
  const scheduleFrame =
    typeof requestAnimationFrame === "function"
      ? (callback: () => void) => requestAnimationFrame(callback)
      : (callback: () => void) => setTimeout(callback, 0);

  function warnOnce(callId: string, message: string): void {
    if (warned.has(callId)) return;
    warned.add(callId);
    console.warn(`kagari wait timer: ${message}`);
  }

  function cachedCall(sessionId: string, callId: string): SessionLogEvent | undefined {
    const key = `${sessionId}\u0000${callId}`;
    if (callCache.has(key)) return callCache.get(key);
    const call = findJobCall(ctx.sessions, sessionId, callId);
    if (call !== undefined) callCache.set(key, call);
    return call;
  }

  function timerTarget(
    row: Element,
  ): { readonly tool: Element; readonly host: Element | null } | undefined {
    const tool = row.querySelector(`[data-tool="${JOB_TOOL}"]`);
    if (tool === null) return undefined;
    return { tool, host: tool.querySelector("[data-disclosure-header]") };
  }

  function appendTimer(host: Element, callId: string): HTMLElement | null {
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
      warnOnce(callId, "could not append the job_output timer; leaving the Host card unchanged");
      return null;
    }
  }

  function removeTimer(callId: string): void {
    const timer = timers.get(callId);
    if (timer === undefined) return;
    timer.el.remove();
    timers.delete(callId);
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
      const call = cachedCall(sessionId, callId);
      const args = jobWaitArguments(call);
      const resolvedLimit = args === undefined ? undefined : jobTimeout(args);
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
        limit = previous?.limit;
        warnOnce(
          callId,
          "call event is outside the loaded window; timing starts at first observation",
        );
      }
      if (!Number.isFinite(startedAt)) {
        warnOnce(callId, "call start time is unavailable; leaving the Host card unchanged");
        continue;
      }
      const timer = appendTimer(target.host, callId);
      if (timer === null) continue;
      timers.set(callId, { el: timer, startedAt, limit });
      present.add(callId);
      setTimerText(timer, startedAt, limit, Date.now());
    }
    for (const callId of timers.keys()) {
      if (!present.has(callId)) removeTimer(callId);
    }
  }

  function scan(): void {
    try {
      scanRows();
    } catch (error) {
      warnOnce("scan", `timer scan failed: ${String(error)}; leaving Host cards unchanged`);
    }
  }

  let scheduled = false;
  function schedule(): void {
    if (scheduled) return;
    scheduled = true;
    scheduleFrame(() => {
      scheduled = false;
      scan();
    });
  }

  const observer = new MutationObserver((mutations) => {
    const relevant = mutations.some((mutation) => {
      if (mutation.type === "attributes") return true;
      return [...mutation.addedNodes, ...mutation.removedNodes].some((node) => {
        if (node.nodeType !== 1) return false;
        const element = node as Element;
        const selector = '[data-chat-call-id],[data-tool="job_output"],[data-kagari-wait-timer]';
        return element.matches(selector) || element.querySelector(selector) !== null;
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
  const interval = setInterval(refresh, 1_000);
  scan();
  return () => {
    observer.disconnect();
    clearInterval(interval);
    for (const timer of timers.values()) timer.el.remove();
    timers.clear();
    document.getElementById(STYLE_ID)?.remove();
  };
}
