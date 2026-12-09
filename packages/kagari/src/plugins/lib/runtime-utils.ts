/**
 * Shared low-level runtime helpers used across `dsh-kagari` plugins.
 * @module plugins/lib/runtime-utils
 */

const utf8Encoder = new TextEncoder();

/**
 * Abort-aware `.unref()`'d sleep that always cleans up both timer and abort
 * listener immediately upon wake or abort.
 * @param ms - sleep duration in milliseconds.
 * @param signal - optional cancellation signal.
 */
export function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Return the UTF-8 byte length of `text`.
 * @param text - string to measure.
 */
export function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/**
 * Format a byte count as a compact human-readable size (`B`, `KB`, `MB`).
 * @param value - non-negative byte count.
 */
export function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}
