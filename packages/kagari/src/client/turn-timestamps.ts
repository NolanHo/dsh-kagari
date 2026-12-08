/**
 * DOM decorator that prepends send & final-reply timestamps into the Host's
 * `TurnNavigator` hover preview card. Reads loaded turns directly from
 * `ctx.sessions.binding(sessionId).eventSource` (0ms) and lazily queries
 * `/plugins/dsh-kagari/turn-times` once per session for unloaded earlier turns.
 * @module client/turn-timestamps
 */

import { translated } from "./i18n.ts";
import type { ClientContext, ClientDisposer, SessionWindowEntry, TranslateFn } from "./types.ts";

export interface TurnTimeEntry {
  readonly sentAt?: number;
  readonly repliedAt?: number;
}

const PREVIEW_ATTR = "data-kagari-turn-preview";
const TIME_ATTR = "data-kagari-turn-time";
const TURN_TIMES_ENDPOINT = "plugins/dsh-kagari/turn-times";

const entriesCache = new WeakMap<
  readonly SessionWindowEntry[],
  ReadonlyMap<number, TurnTimeEntry>
>();

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function hasTextBlock(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (
      block !== null &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string" &&
      (block as { text: string }).text.trim() !== ""
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Extract per-turn send & final-reply timestamps from loaded `eventSource` entries.
 * Memoized on the immutable entries array reference so repeated hovers are O(1).
 */
export function extractTurnTimes(
  entries: readonly SessionWindowEntry[] | undefined,
): ReadonlyMap<number, TurnTimeEntry> {
  if (!Array.isArray(entries) || entries.length === 0) return new Map();
  const cached = entriesCache.get(entries);
  if (cached !== undefined) return cached;

  const byTurn = new Map<number, { sentAt?: number; hasUserPrompt: boolean; repliedAt?: number }>();
  let currentTurn: number | undefined;

  for (const entry of entries) {
    if (entry?.type !== "event") continue;
    const event = entry.event;
    if (event === undefined || typeof event.time !== "number" || !Number.isFinite(event.time)) {
      continue;
    }
    const data = event.data;

    switch (event.type) {
      case "turn/start": {
        const turn = data?.turn;
        if (typeof turn !== "number" || !Number.isSafeInteger(turn) || turn < 0) break;
        currentTurn = turn;
        const existing = byTurn.get(turn);
        if (existing === undefined) {
          byTurn.set(turn, { sentAt: event.time, hasUserPrompt: false });
        } else if (existing.sentAt === undefined) {
          existing.sentAt = event.time;
        }
        break;
      }
      case "user/message": {
        const source = data?.source as { kind?: unknown } | undefined;
        if (source?.kind !== "user") break;
        const turn =
          typeof data?.turn === "number" && Number.isSafeInteger(data.turn)
            ? data.turn
            : currentTurn;
        if (turn === undefined) break;
        const existing = byTurn.get(turn);
        if (existing === undefined) {
          byTurn.set(turn, { sentAt: event.time, hasUserPrompt: true });
        } else if (!existing.hasUserPrompt) {
          existing.sentAt = event.time;
          existing.hasUserPrompt = true;
        }
        break;
      }
      case "assistant/message": {
        const turn =
          typeof data?.turn === "number" && Number.isSafeInteger(data.turn)
            ? data.turn
            : currentTurn;
        if (turn === undefined) break;
        const message = data?.message as { content?: unknown } | undefined;
        if (!hasTextBlock(message?.content)) break;
        const existing = byTurn.get(turn);
        if (existing === undefined) {
          byTurn.set(turn, { hasUserPrompt: false, repliedAt: event.time });
        } else {
          existing.repliedAt = event.time;
        }
        break;
      }
      case "turn/end": {
        const turn =
          typeof data?.turn === "number" && Number.isSafeInteger(data.turn)
            ? data.turn
            : currentTurn;
        if (turn === undefined) break;
        const existing = byTurn.get(turn);
        if (existing !== undefined && existing.repliedAt === undefined) {
          existing.repliedAt = event.time;
        }
        break;
      }
      default:
        break;
    }
  }

  const result = new Map<number, TurnTimeEntry>();
  for (const [turn, rec] of byTurn) {
    if (rec.sentAt === undefined && rec.repliedAt === undefined) continue;
    result.set(turn, {
      ...(rec.sentAt === undefined ? {} : { sentAt: rec.sentAt }),
      ...(rec.repliedAt === undefined ? {} : { repliedAt: rec.repliedAt }),
    });
  }
  entriesCache.set(entries, result);
  return result;
}

function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * Format a Unix epoch ms timestamp matching DSH's `formatMessageClock`:
 * same calendar day -> `HH:mm`, same year -> `M月D日 HH:mm` (zh) or `M/D HH:mm`,
 * other years -> `YYYY年M月D日 HH:mm` (zh) or `YYYY-MM-DD HH:mm`.
 */
export function formatTurnClock(
  time: number,
  lang: string,
  referenceNow: number = Date.now(),
): string {
  const d = new Date(time);
  const n = new Date(referenceNow);
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (isSameDay(d, n)) return clock;
  const zh = lang.toLowerCase().startsWith("zh");
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  if (y === n.getFullYear()) {
    return zh ? `${m}月${day}日 ${clock}` : `${m}/${day} ${clock}`;
  }
  return zh ? `${y}年${m}月${day}日 ${clock}` : `${y}-${pad2(m)}-${pad2(day)} ${clock}`;
}

/**
 * Format the compact preview metadata line (`发送 17:52 · 回复 17:54` / `Sent 17:52 · Reply 17:54`).
 * When send and reply fall on the same calendar day, the reply omits the repeated date.
 */
export function formatTurnPreviewMeta(
  record: TurnTimeEntry | undefined,
  t: TranslateFn,
  lang: string,
  referenceNow: number = Date.now(),
): string {
  if (record === undefined) return "";
  const parts: string[] = [];
  if (record.sentAt !== undefined) {
    parts.push(`${translated(t, "sent")} ${formatTurnClock(record.sentAt, lang, referenceNow)}`);
  }
  if (record.repliedAt !== undefined) {
    const replyText =
      record.sentAt !== undefined && isSameDay(new Date(record.sentAt), new Date(record.repliedAt))
        ? formatTurnClock(record.repliedAt, lang, record.repliedAt)
        : formatTurnClock(record.repliedAt, lang, referenceNow);
    parts.push(`${translated(t, "reply")} ${replyText}`);
  }
  return parts.join(" · ");
}

/** Parse the turn number from `TurnMark`'s localized `aria-label` (e.g. `跳转到第 12 轮` / `Jump to turn 12`). */
export function parseTurnNumberFromLabel(label: string | null | undefined): number | undefined {
  if (typeof label !== "string" || label === "") return undefined;
  const match = /(\d+)/u.exec(label);
  if (match === null) return undefined;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num >= 0 ? num : undefined;
}

function documentLang(): string {
  try {
    const lang = document.documentElement?.lang;
    if (typeof lang === "string" && lang !== "") return lang;
  } catch {
    // Non-browser environment fallback.
  }
  return "zh";
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

/**
 * Attach a MutationObserver that decorates `TurnNavigator`'s hover preview card
 * with send & final-reply timestamps.
 */
export function installTurnNavigatorTimestamps(ctx: ClientContext, t: TranslateFn): ClientDisposer {
  if (typeof document === "undefined" || document.body === null) return () => {};
  if (typeof MutationObserver !== "function") return () => {};

  const REMOTE_CACHE_MAX = 200;
  const TOOLTIP_SELECTOR = '[role="tooltip"][style*="--turn-preview-center"]';
  interface CachedRemoteTurnTimes {
    readonly turns: ReadonlyMap<number, TurnTimeEntry>;
    readonly entriesLen: number;
    readonly outlineLen: number;
  }
  const remoteCache = new Map<string, CachedRemoteTurnTimes>();
  const inflight = new Set<string>();
  let disposed = false;
  let scheduled = false;
  let pendingAllowRefresh = false;
  let rafId: number | undefined;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  function fetchRemoteTurnTimes(
    sessionId: string,
    entriesLen: number,
    outlineLen: number,
    force: boolean,
  ): void {
    if (disposed || inflight.has(sessionId)) return;
    if (!force && remoteCache.has(sessionId)) return;
    if (typeof fetch !== "function") return;
    inflight.add(sessionId);
    const base =
      typeof document.baseURI === "string" && document.baseURI !== ""
        ? document.baseURI
        : undefined;
    const url =
      base !== undefined
        ? new URL(`${TURN_TIMES_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`, base).href
        : `/${TURN_TIMES_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`;
    void fetch(url, { credentials: "same-origin" })
      .then(async (resp) => {
        if (!resp.ok) return undefined;
        const json = (await resp.json()) as {
          readonly ok?: boolean;
          readonly turns?: Record<string, TurnTimeEntry>;
        };
        if (json?.ok !== true || json.turns === undefined || typeof json.turns !== "object") {
          return undefined;
        }
        const map = new Map<number, TurnTimeEntry>();
        for (const [key, value] of Object.entries(json.turns)) {
          const turn = Number(key);
          if (
            !Number.isSafeInteger(turn) ||
            turn < 0 ||
            value === null ||
            typeof value !== "object"
          ) {
            continue;
          }
          const sentAt =
            typeof value.sentAt === "number" && Number.isFinite(value.sentAt)
              ? value.sentAt
              : undefined;
          const repliedAt =
            typeof value.repliedAt === "number" && Number.isFinite(value.repliedAt)
              ? value.repliedAt
              : undefined;
          if (sentAt !== undefined || repliedAt !== undefined) {
            map.set(turn, {
              ...(sentAt === undefined ? {} : { sentAt }),
              ...(repliedAt === undefined ? {} : { repliedAt }),
            });
          }
        }
        return map;
      })
      .then((map) => {
        if (map !== undefined && !disposed) {
          remoteCache.delete(sessionId);
          remoteCache.set(sessionId, { turns: map, entriesLen, outlineLen });
          while (remoteCache.size > REMOTE_CACHE_MAX) {
            const oldest = remoteCache.keys().next();
            if (oldest.done === true) break;
            remoteCache.delete(oldest.value);
          }
          scheduleScan(false);
        }
      })
      .catch(() => {
        // Leave unloaded turn preview without timestamp on network failure.
      })
      .finally(() => {
        inflight.delete(sessionId);
      });
  }

  function resolveTurnForTooltip(tooltip: Element, sessionId: string): number | undefined {
    const nav = tooltip.closest("nav");
    if (nav === null) return undefined;
    const id = tooltip.getAttribute("id");
    if (id === null || id === "") return undefined;
    const button = nav.querySelector(
      `button[data-index][aria-describedby="${escapeAttrValue(id)}"]`,
    );
    if (button === null) return undefined;

    const fromLabel = parseTurnNumberFromLabel(button.getAttribute("aria-label"));
    if (fromLabel !== undefined) return fromLabel;

    const idxRaw = button.getAttribute("data-index");
    const idx = idxRaw === null ? Number.NaN : Number(idxRaw);
    if (!Number.isSafeInteger(idx) || idx < 0) return undefined;
    const outline =
      ctx.sessions?.list?.getSnapshot?.()?.projectionsBySession?.[sessionId]?.values?.turnOutline;
    const entry = Array.isArray(outline) ? outline[idx] : undefined;
    return typeof entry?.turn === "number" ? entry.turn : undefined;
  }

  function decorateTooltip(tooltip: HTMLElement, allowRemoteRefresh: boolean): void {
    const sessionId = tooltip
      .closest("[data-conversation-session]")
      ?.getAttribute("data-conversation-session");
    if (sessionId === null || sessionId === undefined || sessionId === "") return;

    const turn = resolveTurnForTooltip(tooltip, sessionId);
    if (turn === undefined) return;

    const entries = ctx.sessions?.binding?.(sessionId)?.eventSource?.getSnapshot?.()?.entries;
    const entriesLen = Array.isArray(entries) ? entries.length : 0;
    const outline =
      ctx.sessions?.list?.getSnapshot?.()?.projectionsBySession?.[sessionId]?.values?.turnOutline;
    const outlineLen = Array.isArray(outline) ? outline.length : 0;
    const localTimes = extractTurnTimes(entries);
    let record = localTimes.get(turn);
    if (record === undefined) {
      const remote = remoteCache.get(sessionId);
      if (remote !== undefined) {
        record = remote.turns.get(turn);
        const sessionGrew = entriesLen > remote.entriesLen || outlineLen > remote.outlineLen;
        if (
          allowRemoteRefresh &&
          (sessionGrew || record === undefined || record.repliedAt === undefined)
        ) {
          if (sessionGrew) remoteCache.delete(sessionId);
          fetchRemoteTurnTimes(sessionId, entriesLen, outlineLen, true);
        }
      } else if (allowRemoteRefresh) {
        fetchRemoteTurnTimes(sessionId, entriesLen, outlineLen, false);
      }
    }

    const existing = tooltip.querySelector(`[${TIME_ATTR}]`) as HTMLElement | null;
    if (record === undefined) {
      if (existing !== null) existing.remove();
      tooltip.removeAttribute(PREVIEW_ATTR);
      return;
    }

    const text = formatTurnPreviewMeta(record, t, documentLang());
    if (text === "") {
      if (existing !== null) existing.remove();
      tooltip.removeAttribute(PREVIEW_ATTR);
      return;
    }

    if (!tooltip.hasAttribute(PREVIEW_ATTR)) {
      tooltip.setAttribute(PREVIEW_ATTR, "");
    }
    if (existing !== null) {
      if (existing.textContent !== text) existing.textContent = text;
      return;
    }
    const header = document.createElement("div");
    header.setAttribute(TIME_ATTR, "");
    header.className = "kagari-turn-preview-time";
    header.textContent = text;
    tooltip.prepend(header);
  }

  function scan(allowRemoteRefresh = true): void {
    if (disposed) return;
    try {
      const tooltips = document.querySelectorAll(TOOLTIP_SELECTOR);
      for (const el of tooltips) {
        decorateTooltip(el as HTMLElement, allowRemoteRefresh);
      }
    } catch {
      // Never disturb Host rendering.
    }
  }

  function scheduleScan(allowRemoteRefresh = true): void {
    if (disposed) return;
    if (allowRemoteRefresh) pendingAllowRefresh = true;
    if (scheduled) return;
    scheduled = true;
    const run = (): void => {
      scheduled = false;
      rafId = undefined;
      timerId = undefined;
      const shouldRefresh = pendingAllowRefresh;
      pendingAllowRefresh = false;
      scan(shouldRefresh);
    };
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(run);
      if (scheduled) rafId = id;
    } else {
      const id = setTimeout(run, 0);
      if (scheduled) timerId = id;
    }
  }

  function isRelevantTooltipNode(node: Node, insideNav: boolean): boolean {
    if (node.nodeType !== 1) return false;
    const el = node as Element;
    if (typeof el.getAttribute === "function" && el.getAttribute("role") === "tooltip") {
      return (el.getAttribute("style") ?? "").includes("--turn-preview-center");
    }
    if (insideNav || el.tagName === "NAV") {
      return typeof el.querySelector === "function" && el.querySelector(TOOLTIP_SELECTOR) !== null;
    }
    return false;
  }

  const observer = new MutationObserver((mutations) => {
    const relevant =
      !Array.isArray(mutations) ||
      mutations.length === 0 ||
      mutations.some((mutation) => {
        const target = mutation.target as Element | null;
        if (mutation.type === "attributes") {
          if (target === null || target.nodeType !== 1) return false;
          if (mutation.attributeName === "aria-describedby") return target.tagName === "BUTTON";
          if (mutation.attributeName === "style") {
            return (
              target.getAttribute("role") === "tooltip" &&
              (target.getAttribute("style") ?? "").includes("--turn-preview-center")
            );
          }
          return false;
        }
        const insideNav =
          target !== null &&
          target.nodeType === 1 &&
          typeof target.closest === "function" &&
          target.closest("nav") !== null;
        for (const node of mutation.addedNodes) {
          if (isRelevantTooltipNode(node, insideNav)) return true;
        }
        for (const node of mutation.removedNodes) {
          if (isRelevantTooltipNode(node, insideNav)) return true;
        }
        return false;
      });
    if (relevant) scheduleScan(true);
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-describedby", "style"],
  });
  scan(true);

  return () => {
    disposed = true;
    observer.disconnect();
    if (rafId !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = undefined;
    if (timerId !== undefined) {
      clearTimeout(timerId);
      timerId = undefined;
    }
    scheduled = false;
    pendingAllowRefresh = false;
    remoteCache.clear();
    inflight.clear();
    try {
      for (const el of document.querySelectorAll(`[${TIME_ATTR}]`)) {
        const parent = el.parentElement;
        el.remove();
        parent?.removeAttribute(PREVIEW_ATTR);
      }
    } catch {
      // Document may already be tearing down.
    }
  };
}
