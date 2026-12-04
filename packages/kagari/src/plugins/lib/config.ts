/**
 * Typed configuration and timeout parsing helpers shared across plugins.
 * @module plugins/lib/config
 */

/**
 * Read a positive finite integer (clamped to `[min, max]`) or return `fallback`.
 */
export function positiveInt(
  value: unknown,
  fallback: number,
  bounds: { readonly min?: number; readonly max?: number } = {},
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  let n = Math.trunc(value);
  if (bounds.min !== undefined && n < bounds.min) n = bounds.min;
  if (bounds.max !== undefined && n > bounds.max) n = bounds.max;
  return n;
}

/**
 * Read a non-empty trimmed string or return `fallback`.
 */
export function nonEmptyString(value: unknown): string | undefined;
export function nonEmptyString(value: unknown, fallback: string): string;
export function nonEmptyString(value: unknown, fallback?: string): string | undefined {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed === "" ? fallback : trimmed;
}

/**
 * Validate a caller-supplied timeout in milliseconds against explicit bounds.
 * Throws a descriptive `Error` on non-finite or out-of-range values.
 */
export function resolveTimeoutMs(
  raw: unknown,
  spec: {
    readonly defaultMs: number;
    readonly minMs: number;
    readonly maxMs: number;
    readonly fieldName?: string;
    readonly toolPrefix?: string;
  },
): number {
  if (raw === undefined) return spec.defaultMs;
  const prefix = spec.toolPrefix === undefined ? "" : `${spec.toolPrefix}: `;
  const field = spec.fieldName ?? "timeout_ms";
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error(`${prefix}${field} must be a finite number`);
  }
  const value = Math.trunc(raw);
  if (value < spec.minMs || value > spec.maxMs) {
    throw new Error(`${prefix}${field} must be between ${spec.minMs} and ${spec.maxMs} ms`);
  }
  return value;
}
