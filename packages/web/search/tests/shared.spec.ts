import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRateLimiter,
  fetchWithRetry,
  isAbortError,
  parseRetryAfterMs,
} from "../src/shared.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("isAbortError", () => {
  it("recognizes AbortError and TimeoutError DOMExceptions", () => {
    expect(isAbortError(new DOMException("aborted", "AbortError"))).toBe(true);
    expect(isAbortError(new DOMException("timed out", "TimeoutError"))).toBe(true);
    expect(isAbortError(new DOMException("other", "SyntaxError"))).toBe(false);
  });

  it("recognizes Error instances named AbortError or TimeoutError", () => {
    const abortErr = new Error("aborted");
    abortErr.name = "AbortError";
    const timeoutErr = new Error("timed out");
    timeoutErr.name = "TimeoutError";
    expect(isAbortError(abortErr)).toBe(true);
    expect(isAbortError(timeoutErr)).toBe(true);
    expect(isAbortError(new TypeError("network down"))).toBe(false);
  });

  it("returns true for any custom abort reason when signal is aborted", () => {
    const controller = new AbortController();
    controller.abort("custom cancel string");
    expect(isAbortError("custom cancel string", controller.signal)).toBe(true);
    expect(isAbortError(new Error("generic"), controller.signal)).toBe(true);
  });
});

describe("createRateLimiter", () => {
  it("serializes concurrent bursts without TOCTOU races", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const limiter = createRateLimiter(1000);
    const acquiredAt: number[] = [];

    const p1 = limiter.acquire().then(() => acquiredAt.push(Date.now()));
    const p2 = limiter.acquire().then(() => acquiredAt.push(Date.now()));
    const p3 = limiter.acquire().then(() => acquiredAt.push(Date.now()));

    await Promise.resolve();
    expect(acquiredAt).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(acquiredAt).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(acquiredAt).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([p1, p2, p3]);
    expect(acquiredAt).toHaveLength(3);
    expect(acquiredAt[1]! - acquiredAt[0]!).toBe(1000);
    expect(acquiredAt[2]! - acquiredAt[1]!).toBe(1000);
  });

  it("aborts a sleeping waiter promptly and skips pre-aborted callers without consuming a slot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const limiter = createRateLimiter(1000);

    const preAborted = AbortSignal.abort(new Error("already aborted"));
    await expect(limiter.acquire(preAborted)).rejects.toThrow("already aborted");

    // Pre-aborted call did not consume slot 0, so the next call acquires immediately.
    const t0 = Date.now();
    await limiter.acquire();
    expect(Date.now()).toBe(t0);

    const controller = new AbortController();
    const waiting = limiter.acquire(controller.signal);
    controller.abort(new Error("cancelled while waiting"));
    await expect(waiting).rejects.toThrow("cancelled while waiting");
  });
});

describe("parseRetryAfterMs", () => {
  it("parses numeric seconds, HTTP dates, and clamps to maxMs", () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(parseRetryAfterMs("2", now, 5000)).toBe(2000);
    expect(parseRetryAfterMs("0.5", now, 5000)).toBe(500);
    expect(parseRetryAfterMs("30", now, 5000)).toBe(5000);
    expect(parseRetryAfterMs("0", now, 5000)).toBe(0);
    expect(parseRetryAfterMs(new Date(now + 3000).toUTCString(), now, 5000)).toBe(3000);
    expect(parseRetryAfterMs(new Date(now + 60_000).toUTCString(), now, 5000)).toBe(5000);
    expect(parseRetryAfterMs(new Date(now - 5000).toUTCString(), now, 5000)).toBe(0);
    expect(parseRetryAfterMs("invalid", now, 5000)).toBeUndefined();
    expect(parseRetryAfterMs(null, now, 5000)).toBeUndefined();
  });
});

describe("fetchWithRetry", () => {
  it("retries 429 and 503 up to maxRetries honoring Retry-After", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 429, headers: { "retry-after": "1" } }))
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const pending = fetchWithRetry(
      "https://example.test",
      {},
      { maxRetries: 2, retryBaseDelayMs: 50 },
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(100);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry non-transient statuses", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await fetchWithRetry("https://example.test", {}, { maxRetries: 2 });
    expect(response.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
