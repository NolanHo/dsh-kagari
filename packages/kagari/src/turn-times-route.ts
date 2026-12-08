/**
 * Read-only host HTTP route `/plugins/dsh-kagari/turn-times` serving per-turn
 * send and final-reply timestamps for turns outside the browser's loaded window.
 *
 * Activated only when `webServer` and `sessionPersistence` exist on the host
 * context, so headless/SDK/unit runs carry zero overhead.
 * @module turn-times-route
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Disposer, KagariContext } from "./types/dsh.ts";

export const TURN_TIMES_ROUTE = "/plugins/dsh-kagari/turn-times";

const CACHE_MAX = 64;

export interface TurnTimeRecord {
  readonly sentAt?: number;
  readonly repliedAt?: number;
}

interface RawSessionEvent {
  readonly type?: string;
  readonly time?: unknown;
  readonly data?: Record<string, unknown>;
}

interface LiveSessionLike {
  readonly events?: readonly RawSessionEvent[];
  snapshot?(): { readonly events?: readonly RawSessionEvent[] };
}

interface SessionsServiceLike {
  get?(sessionId: string): LiveSessionLike | undefined;
}

interface PersistenceStatLike {
  readonly size?: number;
  readonly byteLength?: number;
  readonly mtimeMs?: number;
  readonly eventCount?: number;
}

interface OpenedSessionLike {
  readonly events?: readonly RawSessionEvent[];
  read?():
    | Promise<{ readonly events?: readonly RawSessionEvent[] } | readonly RawSessionEvent[]>
    | AsyncIterable<RawSessionEvent>
    | Iterable<RawSessionEvent>;
  close?(): Promise<void> | void;
  [Symbol.asyncIterator]?(): AsyncIterator<RawSessionEvent>;
  [Symbol.iterator]?(): Iterator<RawSessionEvent>;
}

interface PersistenceServiceLike {
  stat?(sessionId: string): Promise<PersistenceStatLike | undefined>;
  open?(
    sessionId: string,
    options?: { readonly access?: "read" | "write" },
  ): Promise<OpenedSessionLike | undefined>;
  read?(sessionId: string): Promise<readonly RawSessionEvent[] | undefined>;
}

interface WebServerServiceLike {
  register?(route: {
    readonly kind: "prefix" | "exact";
    readonly path: string;
    readonly handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void;
  }): Disposer;
}

interface WebStartupLike {
  readonly trustedHosts?: readonly string[];
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

function parseAuthority(authority: string): URL | undefined {
  try {
    return new URL(`http://${authority}`);
  } catch {
    return undefined;
  }
}

function isLoopbackHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const parts = hostname.split(".");
  return (
    parts.length === 4 &&
    parts[0] === "127" &&
    parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255)
  );
}

function isTrustedRequest(request: IncomingMessage, trustedHosts: readonly string[]): boolean {
  const host = headerValue(request.headers, "host");
  if (host === undefined) return false;
  const hostUrl = parseAuthority(host);
  if (hostUrl === undefined) return false;
  const trusted =
    isLoopbackHost(hostUrl.hostname) ||
    trustedHosts.some((entry) => {
      const parsed = parseAuthority(entry);
      if (parsed === undefined) return false;
      return entry.includes(":")
        ? parsed.host === hostUrl.host
        : parsed.hostname === hostUrl.hostname;
    });
  if (!trusted) return false;
  if (headerValue(request.headers, "sec-fetch-site") === "cross-site") return false;
  const origin = headerValue(request.headers, "origin");
  if (origin === undefined) return true;
  try {
    const originUrl = new URL(origin);
    return originUrl.hostname === hostUrl.hostname;
  } catch {
    return false;
  }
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
 * Fold raw session events into per-turn send & final-reply timestamps using
 * the same turn boundaries as DSH's `turnOutline` projection.
 */
export function collectTurnTimesFromEvents(
  events: Iterable<RawSessionEvent>,
): Record<string, TurnTimeRecord> {
  const byTurn = new Map<number, { sentAt?: number; hasUserPrompt: boolean; repliedAt?: number }>();
  let currentTurn: number | undefined;

  for (const event of events) {
    if (event === null || event === undefined || typeof event !== "object") continue;
    const time =
      typeof event.time === "number" && Number.isFinite(event.time) ? event.time : undefined;
    if (time === undefined) continue;
    const data = event.data;

    switch (event.type) {
      case "turn/start": {
        const turn = data?.turn;
        if (typeof turn !== "number" || !Number.isSafeInteger(turn) || turn < 0) break;
        currentTurn = turn;
        const existing = byTurn.get(turn);
        if (existing === undefined) {
          byTurn.set(turn, { sentAt: time, hasUserPrompt: false });
        } else if (existing.sentAt === undefined) {
          existing.sentAt = time;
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
          byTurn.set(turn, { sentAt: time, hasUserPrompt: true });
        } else if (!existing.hasUserPrompt) {
          existing.sentAt = time;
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
          byTurn.set(turn, { hasUserPrompt: false, repliedAt: time });
        } else {
          existing.repliedAt = time;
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
          existing.repliedAt = time;
        }
        break;
      }
      default:
        break;
    }
  }

  const out: Record<string, TurnTimeRecord> = {};
  for (const [turn, rec] of byTurn) {
    if (rec.sentAt === undefined && rec.repliedAt === undefined) continue;
    out[String(turn)] = {
      ...(rec.sentAt === undefined ? {} : { sentAt: rec.sentAt }),
      ...(rec.repliedAt === undefined ? {} : { repliedAt: rec.repliedAt }),
    };
  }
  return out;
}

async function readEventsFromOpened(
  opened: OpenedSessionLike,
): Promise<readonly RawSessionEvent[]> {
  try {
    if (Array.isArray(opened.events)) return opened.events;
    const source = typeof opened.read === "function" ? await opened.read() : opened;
    if (Array.isArray(source)) return source;
    if (source !== null && typeof source === "object") {
      const maybeResult = source as { readonly events?: unknown };
      if (Array.isArray(maybeResult.events)) {
        return maybeResult.events as readonly RawSessionEvent[];
      }
      if (Symbol.asyncIterator in source && typeof source[Symbol.asyncIterator] === "function") {
        const list: RawSessionEvent[] = [];
        for await (const item of source as AsyncIterable<RawSessionEvent>) {
          list.push(item);
        }
        return list;
      }
      if (Symbol.iterator in source && typeof source[Symbol.iterator] === "function") {
        return [...(source as Iterable<RawSessionEvent>)];
      }
    }
    return [];
  } finally {
    await opened.close?.();
  }
}

function writeJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(body);
}

/**
 * Mount the read-only `/plugins/dsh-kagari/turn-times` endpoint when the host
 * provides `webServer` and `sessionPersistence`.
 */
export function installTurnTimesRoute(ctx: KagariContext): void {
  if (typeof ctx.inject !== "function") return;
  const cache = new Map<
    string,
    { readonly stamp: string; readonly turns: Record<string, TurnTimeRecord> }
  >();

  ctx.inject(["webServer", "sessionPersistence"], (scoped) => {
    const web = scoped.get?.("webServer") as WebServerServiceLike | undefined;
    const persistence = scoped.get?.("sessionPersistence") as PersistenceServiceLike | undefined;
    if (typeof web?.register !== "function" || persistence === undefined) return;

    const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      if (request.method !== "GET") {
        writeJson(response, 405, { ok: false, error: "method not allowed" });
        return;
      }
      const trustedHosts =
        (scoped.get?.("webStartup") as WebStartupLike | undefined)?.trustedHosts ?? [];
      if (!isTrustedRequest(request, trustedHosts)) {
        writeJson(response, 403, { ok: false, error: "forbidden" });
        return;
      }
      let sessionId = "";
      try {
        const parsed = new URL(request.url ?? "", "http://localhost");
        sessionId = parsed.searchParams.get("sessionId")?.trim() ?? "";
      } catch {
        sessionId = "";
      }
      if (sessionId === "" || sessionId.length > 200 || /[/\\\0]/u.test(sessionId)) {
        writeJson(response, 400, { ok: false, error: "invalid sessionId" });
        return;
      }

      try {
        // Fast path: live in-memory session needs zero disk I/O.
        const sessions = scoped.get?.("sessions") as SessionsServiceLike | undefined;
        const live = sessions?.get?.(sessionId);
        const liveEvents = live?.snapshot?.()?.events ?? live?.events;
        if (Array.isArray(liveEvents)) {
          writeJson(response, 200, { ok: true, turns: collectTurnTimesFromEvents(liveEvents) });
          return;
        }

        // Cold path: stat-keyed LRU over persisted session log.
        const stat =
          typeof persistence.stat === "function" ? await persistence.stat(sessionId) : undefined;
        const stamp =
          stat === undefined
            ? ""
            : `${String(stat.size ?? stat.byteLength ?? "")}:${String(stat.mtimeMs ?? "")}:${String(stat.eventCount ?? "")}`;
        if (stamp !== "") {
          const cached = cache.get(sessionId);
          if (cached !== undefined && cached.stamp === stamp) {
            writeJson(response, 200, { ok: true, turns: cached.turns });
            return;
          }
        }

        let events: readonly RawSessionEvent[] = [];
        if (typeof persistence.open === "function") {
          const opened = await persistence.open(sessionId, { access: "read" });
          if (opened !== undefined) events = await readEventsFromOpened(opened);
        } else if (typeof persistence.read === "function") {
          const raw = await persistence.read(sessionId);
          if (Array.isArray(raw)) events = raw;
        }

        const turns = collectTurnTimesFromEvents(events);
        if (stamp !== "") {
          if (cache.size >= CACHE_MAX) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
          cache.set(sessionId, { stamp, turns });
        }
        writeJson(response, 200, { ok: true, turns });
      } catch {
        writeJson(response, 404, { ok: false, error: "session unavailable" });
      }
    };

    scoped.effect?.(
      () => web.register?.({ kind: "exact", path: TURN_TIMES_ROUTE, handler }),
      "kagari.turn-times-route",
    );
  });
}
