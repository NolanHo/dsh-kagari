/**
 * Shared resilience primitives for `dsh-web-search` providers:
 * - Serialized, abortable rate-limit slot queue (no TOCTOU race under concurrent bursts)
 * - Abort/timeout classification supporting custom abort reasons and `TimeoutError`
 * - Bounded retry for transient HTTP 429/503 responses honoring `Retry-After`
 *
 * @module dsh-web-search/shared
 */

/** Default maximum retry attempts for transient HTTP 429 / 503 responses. */
export const DEFAULT_MAX_RETRIES = 2;

/** Default initial exponential backoff delay (ms) when `Retry-After` is absent. */
export const DEFAULT_RETRY_BASE_DELAY_MS = 200;

/** Upper bound (ms) on any single `Retry-After` or backoff sleep. */
export const MAX_RETRY_AFTER_MS = 5000;

/** Serialized rate limiter that spaces consecutive calls by at least `minIntervalMs`. */
export interface RateLimiter {
  /** Reserve the next slot and sleep until it opens, aborting promptly if `signal` aborts. */
  acquire(signal?: AbortSignal): Promise<void>;
}

/** Options controlling throttled, retry-capable fetches. */
export interface RetryFetchOptions {
  /** Optional serialized rate limiter shared across requests to the same backend. */
  readonly limiter?: RateLimiter;
  /** Maximum retries after the initial attempt on HTTP 429 or 503 (0 disables). */
  readonly maxRetries?: number;
  /** Base backoff delay (ms) doubled per retry when `Retry-After` is absent. */
  readonly retryBaseDelayMs?: number;
  /** Ceiling (ms) on any `Retry-After` or backoff delay. */
  readonly maxRetryAfterMs?: number;
  /** Cancellation signal forwarded to both sleeps and `fetch`. */
  readonly signal?: AbortSignal;
}

/**
 * True when an error represents cancellation or timeout, or when the caller's
 * `AbortSignal` is already aborted (covering custom non-DOMException abort reasons).
 */
export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  if (error instanceof DOMException) {
    return error.name === "AbortError" || error.name === "TimeoutError";
  }
  if (error instanceof Error) {
    return error.name === "AbortError" || error.name === "TimeoutError";
  }
  return false;
}

/**
 * True for either a raw abort/timeout or a `WebError` already carrying `WEB_ABORTED`.
 */
export function isWebAbort(error: unknown, signal?: AbortSignal): boolean {
  return (
    isAbortError(error, signal) ||
    (typeof error === "object" && error !== null && "code" in error && error.code === "WEB_ABORTED")
  );
}

/** Resolve the abort reason from `signal`, falling back to a standard `AbortError`. */
export function abortReasonOf(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/**
 * Sleep for `ms` milliseconds, rejecting immediately if `signal` is already
 * aborted or aborts mid-sleep, and always cleaning up both timer and listener.
 */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    return Promise.reject(abortReasonOf(signal));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReasonOf(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Create a serialized rate-limit slot queue.
 *
 * Each call reserves `slot = Math.max(now, nextSlotAt); nextSlotAt = slot + minIntervalMs`
 * synchronously BEFORE awaiting, eliminating TOCTOU races when concurrent requests
 * arrive in a burst.
 */
export function createRateLimiter(minIntervalMs: number): RateLimiter {
  let nextSlotAt = 0;
  return {
    async acquire(signal?: AbortSignal): Promise<void> {
      if (signal?.aborted === true) {
        throw abortReasonOf(signal);
      }
      if (minIntervalMs <= 0) return;
      const now = Date.now();
      const slot = Math.max(now, nextSlotAt);
      nextSlotAt = slot + minIntervalMs;
      const waitMs = slot - now;
      if (waitMs <= 0) return;
      await sleepAbortable(waitMs, signal);
    },
  };
}

/**
 * Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into milliseconds,
 * clamped to `[0, maxMs]`. Returns `undefined` when absent or unparseable.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  now: number = Date.now(),
  maxMs: number = MAX_RETRY_AFTER_MS,
): number | undefined {
  if (headerValue === null || headerValue === undefined) return undefined;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(Math.ceil(seconds * 1000), maxMs);
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.min(Math.max(0, timestamp - now), maxMs);
}

/**
 * Execute `fetch` through an optional serialized `RateLimiter`, retrying transient
 * HTTP 429 and 503 responses up to `maxRetries` times while honoring `Retry-After`
 * and `AbortSignal`.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: RetryFetchOptions = {},
): Promise<Response> {
  const {
    limiter,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    maxRetryAfterMs = MAX_RETRY_AFTER_MS,
    signal,
  } = options;

  for (let attempt = 0; ; attempt += 1) {
    if (limiter !== undefined) {
      await limiter.acquire(signal);
    } else if (signal?.aborted === true) {
      throw abortReasonOf(signal);
    }

    const response = await fetch(url, {
      ...init,
      ...(signal !== undefined ? { signal } : {}),
    });

    if ((response.status !== 429 && response.status !== 503) || attempt >= maxRetries) {
      return response;
    }

    const retryAfterHeader =
      typeof response.headers?.get === "function" ? response.headers.get("retry-after") : null;
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader, Date.now(), maxRetryAfterMs);
    const backoffMs = Math.min(retryBaseDelayMs * 2 ** attempt, maxRetryAfterMs);
    const delayMs = retryAfterMs ?? backoffMs;

    if (typeof response.body?.cancel === "function") {
      void response.body.cancel().catch(() => undefined);
    }
    await sleepAbortable(delayMs, signal);
  }
}

/** Strip trailing slashes so endpoint paths join without double slashes. */
export function trimTrailingSlash(baseURL: string): string {
  return baseURL.replace(/\/+$/, "");
}

/** True for a positive integer (`>= 1`). */
export function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

/** True for a non-negative integer (`>= 0`). */
export function isNonNegativeInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

/** Extract a concise human-readable error message from an unknown thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
}
