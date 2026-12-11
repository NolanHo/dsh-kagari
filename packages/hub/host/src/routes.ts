/**
 * HTTP surface of the hub, mounted at `/plugins/dsh-hub/api` on the host's
 * webserver row:
 *
 *   POST /ingest   adapter delivery (bearer token, or the browser fence)
 *   GET  /items    query the durable list (browser fence)
 *   POST /mark     read / done / archived transitions (browser fence)
 *   GET  /health   counters for probes and the isolation checks
 *
 * Every response uses the shared envelope: `{ok:true,value}` or
 * `{ok:false,error:{code,message}}`.
 *
 * @module dsh-hub/routes
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  hubIngestSchema,
  hubMarkSchema,
  hubQuerySchema,
  HUB_PAGE_DEFAULT,
  HUB_PAGE_MAX,
} from "./shared.ts";
import type { HubStore } from "./store.ts";
import { HubValidationError } from "./store.ts";
import { isTrustedApiRequest } from "./fence.ts";
import { bearerOf, HubError, readJsonBody, tokenMatches, writeError, writeOk } from "./wire.ts";

/** Route prefix every client and adapter addresses. */
export const API_PREFIX = "/plugins/dsh-hub/api";

/** Interval of the SSE heartbeat comment, in milliseconds. */
const STREAM_HEARTBEAT_MS = 15_000;

/**
 * Most events one stream may queue while the socket is backed up. A client that
 * falls further behind than this is dropped instead of buffered without bound:
 * it reconnects and rebuilds from the snapshot frame.
 */
const STREAM_BACKLOG_MAX = 500;

/** Default maximum concurrent SSE connections served by one hub instance. */
export const STREAM_MAX_CONCURRENT = 64;

/** Maximum number of entries carried in an initial SSE snapshot frame. */
export const STREAM_SNAPSHOT_LIMIT = HUB_PAGE_MAX;

/**
 * Encode one server-sent event.
 * @param event - event name (`snapshot`, `item`, `update`, `removed`).
 * @param data - serializable payload.
 * @returns the frame as it goes on the wire.
 */
function eventChunk(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Hold the response open as an SSE stream: one snapshot frame, then every
 * durable change in write order, with a heartbeat comment so an idle stream
 * still proves itself alive.
 * @param response - the node response to take over.
 * @param store - the opened store.
 * @param since - replay entries with a sequence above this value.
 * @param includeArchived - whether the snapshot carries archived entries too.
 */
function openStream(
  response: ServerResponse,
  store: HubStore,
  since: number,
  includeArchived: boolean,
  activeStreams: Set<() => void>,
): void {
  if (response.destroyed || response.writableEnded) return;
  let closed = false;
  let blocked = false;
  const queue: string[] = [];
  let off = (): void => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stop = (): void => {
    if (closed) return;
    closed = true;
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    off();
    off = (): void => {};
    activeStreams.delete(close);
  };
  const close = (): void => {
    stop();
    if (!response.destroyed && !response.writableEnded) response.end();
  };
  const pump = (): void => {
    if (closed) return;
    while (queue.length > 0) {
      const chunk = queue.shift() as string;
      if (response.write(chunk) === false) {
        blocked = true;
        return;
      }
    }
    blocked = false;
  };
  const push = (chunk: string): void => {
    if (closed) return;
    queue.push(chunk);
    if (queue.length > STREAM_BACKLOG_MAX) {
      stop();
      response.destroy();
      return;
    }
    if (!blocked) pump();
  };
  // Attach close/error/drain listeners before starting timers or subscribing
  // so a premature socket teardown cannot leak the heartbeat or listener.
  response.on("drain", pump);
  response.on("close", stop);
  response.on("error", stop);
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  if (closed || response.destroyed || response.writableEnded) {
    stop();
    return;
  }
  heartbeat = setInterval(() => {
    push(": ping\n\n");
  }, STREAM_HEARTBEAT_MS);
  heartbeat.unref?.();
  activeStreams.add(close);
  push(
    eventChunk("snapshot", {
      items: store.list(
        includeArchived
          ? { since, includeArchived: true, limit: STREAM_SNAPSHOT_LIMIT }
          : { since, limit: STREAM_SNAPSHOT_LIMIT },
      ),
      newestSeq: store.newestSeq,
    }),
  );
  if (!closed) {
    off = store.subscribe((change) => {
      if (change.type === "removed") push(eventChunk("removed", { id: change.id }));
      else push(eventChunk(change.type, change.item));
    });
  }
}

/** Request facts supplied to WebServer's per-route `auth` callback. */
export interface HubWebAuthRequest {
  readonly method?: string | undefined;
  readonly url: URL;
}

/** Normalize a pathname under {@link API_PREFIX} into its sub-route path. */
function routeSubpath(pathname: string): string {
  const rest = pathname.startsWith(API_PREFIX) ? pathname.slice(API_PREFIX.length) : pathname;
  const trimmed = rest.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/**
 * Build the WebServer `auth` policy selector for the hub prefix route:
 * - `POST /ingest` returns `"anonymous"` when a hub bearer token is configured
 *   so external adapters with `Authorization: Bearer <token>` reach the handler
 *   (WebServer still enforces its Host/Origin fence) and are validated there;
 *   when no token is configured, it requires WebServer authentication.
 * - Every other route under {@link API_PREFIX} requires WebServer authentication.
 * @param token - accessor returning the configured bearer token, if any.
 * @returns synchronous WebServer auth policy selector.
 */
export function createHubAuthRule(
  token: () => string | undefined,
): (request: HubWebAuthRequest) => "anonymous" | "required" {
  return (request) => {
    if (request.method === "POST" && routeSubpath(request.url.pathname) === "/ingest") {
      return token() !== undefined ? "anonymous" : "required";
    }
    return "required";
  };
}

/** What the handler needs from its owner. */
export interface HubRouteOptions {
  /** The store, once the domain is open. */
  readonly store: () => Promise<HubStore>;
  /** Bearer token for adapter deliveries; absent disables the token path. */
  readonly token: () => string | undefined;
  /**
   * Optional Host/Origin trust list for standalone callers outside WebServer.
   * When omitted, WebServer owns Host/Origin and authentication enforcement.
   */
  readonly trustedHosts?: () => readonly string[];
  /** Maximum concurrent SSE streams; defaults to {@link STREAM_MAX_CONCURRENT}. */
  readonly maxStreams?: number;
}

/** Convert a thrown value into the wire failure the route answers with. */
function toHubError(error: unknown): HubError {
  if (error instanceof HubError) return error;
  if (error instanceof HubValidationError) return new HubError("bad-request", error.message);
  return new HubError("internal", error instanceof Error ? error.message : "internal error", 500);
}

/**
 * The store, or `unavailable` when the domain never opened. A route must say
 * "not yet" instead of reporting an internal failure for a store that a later
 * request may still find open.
 * @param options - route options holding the store accessor.
 * @returns the opened store.
 */
async function storeReady(options: HubRouteOptions): Promise<HubStore> {
  try {
    return await options.store();
  } catch (error) {
    throw new HubError(
      "unavailable",
      error instanceof Error ? error.message : "the hub store is not open",
      503,
    );
  }
}

/** Body of one request, parsed as JSON; `{}` when empty. */
async function bodyOf(request: IncomingMessage): Promise<unknown> {
  return readJsonBody(request);
}

/** Request handler returned by {@link createHubHandler}, with SSE teardown. */
export type HubHandler = ((request: IncomingMessage, response: ServerResponse) => Promise<void>) & {
  /** Close every open SSE stream and release its heartbeat timer and listener. */
  closeStreams(): void;
};

/**
 * Build the request handler for the hub prefix route.
 * @param options - store accessor, token accessor, trusted authorities.
 * @returns a node request handler with `closeStreams()` for plugin disposal.
 */
export function createHubHandler(options: HubRouteOptions): HubHandler {
  const activeStreams = new Set<() => void>();
  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = routeSubpath(url.pathname);
    const method = request.method ?? "GET";
    try {
      const assertAdmitted = (): void => {
        if (options.trustedHosts === undefined) return;
        if (!isTrustedApiRequest(request, options.trustedHosts())) {
          throw new HubError("forbidden", "untrusted request", 403);
        }
      };
      const token = options.token();
      const bearer = bearerOf(request.headers.authorization);

      if (path === "/health" && method === "GET") {
        assertAdmitted();
        const store = await storeReady(options);
        return writeOk(response, { entries: store.size(), newestSeq: store.newestSeq });
      }

      if (path === "/ingest" && method === "POST") {
        // When a hub token is configured, ingest requires that exact bearer token.
        // When no token is configured, ingest delegates to the host connection fence.
        if (token !== undefined) {
          if (!tokenMatches(bearer, token)) {
            throw new HubError("forbidden", "ingest requires the hub token", 403);
          }
        } else {
          assertAdmitted();
        }
        const body = await bodyOf(request);
        const parsed = hubIngestSchema.safeParse(body);
        if (!parsed.success) {
          throw new HubError(
            "bad-request",
            parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          );
        }
        const store = await storeReady(options);
        const result = await store.ingest(parsed.data);
        return writeOk(
          response,
          { id: result.item.id, seq: result.item.seq, deduped: result.deduped },
          result.deduped ? 200 : 201,
        );
      }

      if (path === "/items" && method === "GET") {
        assertAdmitted();
        const limitParam = url.searchParams.get("limit");
        const parsed = hubQuerySchema.safeParse({
          status: url.searchParams.get("status") ?? undefined,
          kind: url.searchParams.get("kind") ?? undefined,
          source: url.searchParams.get("source") ?? undefined,
          since: url.searchParams.get("since") ?? undefined,
          limit: limitParam ?? HUB_PAGE_DEFAULT,
          includeArchived: url.searchParams.get("includeArchived") ?? undefined,
        });
        if (!parsed.success) {
          throw new HubError(
            "bad-request",
            parsed.error.issues
              .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
              .join("; "),
          );
        }
        const store = await storeReady(options);
        return writeOk(response, { items: store.list(parsed.data) });
      }

      if (path === "/mark" && method === "POST") {
        assertAdmitted();
        const body = await bodyOf(request);
        const parsed = hubMarkSchema.safeParse(body);
        if (!parsed.success) {
          throw new HubError(
            "bad-request",
            parsed.error.issues
              .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
              .join("; "),
          );
        }
        const store = await storeReady(options);
        const updated = await store.mark(parsed.data.ids, parsed.data.status);
        return writeOk(response, { updated });
      }

      if (path === "/stream" && method === "GET") {
        assertAdmitted();
        // Validate both parameters through the shared schema, so a cursor that
        // is not a whole number is refused instead of silently truncated by
        // `parseInt` — a cursor read as a smaller number replays the list.
        const parsed = hubQuerySchema.safeParse({
          since: url.searchParams.get("since") ?? undefined,
          includeArchived: url.searchParams.get("includeArchived") ?? undefined,
        });
        if (!parsed.success) {
          throw new HubError(
            "bad-request",
            parsed.error.issues
              .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
              .join("; "),
          );
        }
        const store = await storeReady(options);
        const maxStreams = options.maxStreams ?? STREAM_MAX_CONCURRENT;
        if (activeStreams.size >= maxStreams) {
          throw new HubError("unavailable", "too many open event streams", 503);
        }
        openStream(
          response,
          store,
          parsed.data.since ?? 0,
          parsed.data.includeArchived === true,
          activeStreams,
        );
        return;
      }

      throw new HubError("not-found", `no route for ${method} ${path}`, 404);
    } catch (error) {
      writeError(response, toHubError(error));
    }
  };
  return Object.assign(handler, {
    closeStreams(): void {
      for (const close of activeStreams) close();
    },
  });
}
