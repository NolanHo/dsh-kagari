/**
 * Wire helpers for the /plugins/dsh-hub API: bounded body reading, response
 * writing, the shared error envelope, and constant-time bearer comparison.
 * Every route answers `{ok:true, value}` or `{ok:false, error:{code,message}}`.
 *
 * @module dsh-hub/wire
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { HubErrorCode, HubFailure, HubOk } from "./shared.ts";
import { HUB_REQUEST_MAX } from "./shared.ts";

/** One API failure with its wire code and HTTP status. */
export class HubError extends Error {
  /**
   * @param code - stable wire code.
   * @param message - human-readable message; safe to show in the panel.
   * @param status - HTTP status the route answers with.
   */
  constructor(
    readonly code: HubErrorCode,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "HubError";
  }
}

/** The request face {@link readJsonBody} consumes (node's IncomingMessage fits). */
export interface HubApiRequest {
  [Symbol.asyncIterator](): AsyncIterator<string | Uint8Array>;
}

/**
 * Read and parse a JSON request body.
 * @param request - the incoming request (async iterable of chunks).
 * @returns the parsed value, or `{}` for an empty body.
 * @throws HubError `bad-request` when the body is oversized or not JSON.
 */
export async function readJsonBody(request: HubApiRequest): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
    total += buffer.byteLength;
    if (total > HUB_REQUEST_MAX) throw new HubError("bad-request", "request body too large");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HubError("bad-request", "request body is not valid JSON");
  }
}

/**
 * Write one success response.
 * @param response - node response.
 * @param value - JSON-serializable payload.
 * @param status - HTTP status; defaults to 200.
 */
export function writeOk<T>(response: ServerResponse, value: T, status = 200): void {
  const body: HubOk<T> = { ok: true, value };
  writeJson(response, status, body);
}

/**
 * Write one failure response.
 * @param response - node response.
 * @param failure - code, message and status.
 */
export function writeError(response: ServerResponse, failure: HubError): void {
  const body: HubFailure = { ok: false, error: { code: failure.code, message: failure.message } };
  writeJson(response, failure.status, body);
}

/**
 * Write a JSON body with the common headers.
 * @param response - node response.
 * @param status - HTTP status.
 * @param body - serializable value.
 */
export function writeJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  response.end(text);
}

/**
 * Compare a presented bearer token against the configured one without leaking
 * length or prefix through timing.
 * @param presented - token from the Authorization header, or undefined.
 * @param expected - configured token.
 * @returns true only on an exact match.
 */
export function tokenMatches(presented: string | undefined, expected: string): boolean {
  if (presented === undefined) return false;
  const a = createHash("sha256").update(presented, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * Extract the bearer token of an Authorization header.
 * @param header - raw header value.
 * @returns the token, or undefined when the header is absent or not a bearer.
 */
export function bearerOf(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match === null ? undefined : match[1];
}
