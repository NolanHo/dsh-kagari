/**
 * JSON request/response helpers for the plugin's routes, shaped like the ones
 * the other extension plugins use so a reader of either finds the same code.
 * @module dsh-pwa-push/wire
 */

import type { ApiRequest, ApiResponse } from "./shims.d.ts";

/** Bodies larger than this are refused rather than buffered. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * Read and parse a JSON request body.
 * @param req - the route request.
 * @returns the parsed body, or `undefined` for an empty body.
 */
export async function readJsonBody(req: ApiRequest): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") return undefined;
  return JSON.parse(text) as unknown;
}

/**
 * Write a JSON response.
 * @param res - the route response.
 * @param status - the HTTP status code.
 * @param payload - the JSON-serializable body.
 */
export function writeJson(res: ApiResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

/**
 * Write one JSON error body from a caught value.
 * @param res - the route response.
 * @param status - the HTTP status code.
 * @param error - the caught value.
 */
export function writeError(res: ApiResponse, status: number, error: unknown): void {
  writeJson(res, status, { error: error instanceof Error ? error.message : String(error) });
}
