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
import { hubIngestSchema, hubMarkSchema, hubQuerySchema, HUB_PAGE_DEFAULT } from "./shared.ts";
import type { HubStore } from "./store.ts";
import { HubValidationError } from "./store.ts";
import { isTrustedApiRequest } from "./fence.ts";
import { bearerOf, HubError, readJsonBody, tokenMatches, writeError, writeOk } from "./wire.ts";

/** Route prefix every client and adapter addresses. */
export const API_PREFIX = "/plugins/dsh-hub/api";

/** Interval of the SSE heartbeat comment, in milliseconds. */
const STREAM_HEARTBEAT_MS = 15_000;

/**
 * Write one server-sent event.
 * @param response - the held response.
 * @param event - event name (`snapshot`, `item`, `update`, `removed`).
 * @param data - serializable payload.
 */
function writeEvent(response: ServerResponse, event: string, data: unknown): void {
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Hold the response open as an SSE stream: one snapshot frame, then every
 * durable change in write order, with a heartbeat comment so an idle stream
 * still proves itself alive.
 * @param response - the node response to take over.
 * @param store - the opened store.
 * @param since - replay entries with a sequence above this value.
 */
function openStream(response: ServerResponse, store: HubStore, since: number): void {
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  writeEvent(response, "snapshot", { items: store.list({ since }), newestSeq: store.newestSeq });
  const off = store.subscribe((change) => {
    if (change.type === "removed") writeEvent(response, "removed", { id: change.id });
    else writeEvent(response, change.type, change.item);
  });
  const heartbeat = setInterval(() => {
    response.write(": ping\n\n");
  }, STREAM_HEARTBEAT_MS);
  const close = (): void => {
    clearInterval(heartbeat);
    off();
  };
  response.on("close", close);
  response.on("error", close);
}

/** What the handler needs from its owner. */
export interface HubRouteOptions {
  /** The store, once the domain is open. */
  readonly store: () => Promise<HubStore>;
  /** Bearer token for adapter deliveries; absent disables the token path. */
  readonly token: () => string | undefined;
  /** Non-loopback authorities this deployment serves (read per request). */
  readonly trustedHosts: () => readonly string[];
}

/** Convert a thrown value into the wire failure the route answers with. */
function toHubError(error: unknown): HubError {
  if (error instanceof HubError) return error;
  if (error instanceof HubValidationError) return new HubError("bad-request", error.message);
  return new HubError("internal", error instanceof Error ? error.message : "internal error", 500);
}

/** Body of one request, parsed as JSON; `{}` when empty. */
async function bodyOf(request: IncomingMessage): Promise<unknown> {
  return readJsonBody(request);
}

/**
 * Build the request handler for the hub prefix route.
 * @param options - store accessor, token accessor, trusted authorities.
 * @returns a node request handler.
 */
export function createHubHandler(
  options: HubRouteOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  return async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const rest = url.pathname.startsWith(API_PREFIX)
      ? url.pathname.slice(API_PREFIX.length)
      : url.pathname;
    const path = rest.replace(/\/+$/, "") === "" ? "/" : rest.replace(/\/+$/, "");
    const method = request.method ?? "GET";
    try {
      const fenceOpen = isTrustedApiRequest(request, options.trustedHosts());
      const token = options.token();
      const bearer = bearerOf(request.headers.authorization);

      if (path === "/health" && method === "GET") {
        if (!fenceOpen) throw new HubError("forbidden", "untrusted request", 403);
        const store = await options.store();
        return writeOk(response, { entries: store.size(), newestSeq: store.newestSeq });
      }

      if (path === "/ingest" && method === "POST") {
        // Adapters present a bearer token; a browser page may also deliver
        // through the fence, which keeps local development token-free.
        const authorized = token !== undefined ? tokenMatches(bearer, token) : fenceOpen;
        if (!authorized) throw new HubError("forbidden", "ingest requires the hub token", 403);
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
        const store = await options.store();
        const result = await store.ingest(parsed.data);
        return writeOk(
          response,
          { id: result.item.id, seq: result.item.seq, deduped: result.deduped },
          result.deduped ? 200 : 201,
        );
      }

      if (path === "/items" && method === "GET") {
        if (!fenceOpen) throw new HubError("forbidden", "untrusted request", 403);
        const limitParam = url.searchParams.get("limit");
        const parsed = hubQuerySchema.safeParse({
          status: url.searchParams.get("status") ?? undefined,
          kind: url.searchParams.get("kind") ?? undefined,
          source: url.searchParams.get("source") ?? undefined,
          since: url.searchParams.get("since") ?? undefined,
          limit: limitParam ?? HUB_PAGE_DEFAULT,
        });
        if (!parsed.success) {
          throw new HubError(
            "bad-request",
            parsed.error.issues
              .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
              .join("; "),
          );
        }
        const store = await options.store();
        return writeOk(response, { items: store.list(parsed.data) });
      }

      if (path === "/mark" && method === "POST") {
        if (!fenceOpen) throw new HubError("forbidden", "untrusted request", 403);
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
        const store = await options.store();
        const updated = await store.mark(parsed.data.ids, parsed.data.status);
        return writeOk(response, { updated });
      }

      if (path === "/stream" && method === "GET") {
        if (!fenceOpen) throw new HubError("forbidden", "untrusted request", 403);
        const sinceParam = url.searchParams.get("since");
        const since = sinceParam === null ? 0 : Number.parseInt(sinceParam, 10);
        if (!Number.isFinite(since) || since < 0)
          throw new HubError("bad-request", "since: must be a non-negative integer");
        const store = await options.store();
        openStream(response, store, since);
        return;
      }

      throw new HubError("not-found", `no route for ${method} ${path}`, 404);
    } catch (error) {
      writeError(response, toHubError(error));
    }
  };
}
