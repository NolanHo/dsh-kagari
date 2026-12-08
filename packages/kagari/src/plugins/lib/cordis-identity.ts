/**
 * Stable Cordis service and scope identity helpers for `WeakMap` registries.
 *
 * Cordis wraps every `Service` lookup (`ctx.agents`, `ctx.jobs`) in a fresh
 * per-access traceable `Proxy` (`createTraceable`), so `ctx.agents !== ctx.agents`
 * on real hosts. Unwrapping `Symbol.for("cordis.original")` yields the single
 * underlying host service instance while leaving plain test mocks untouched.
 * @module plugins/lib/cordis-identity
 */

const CORDIS_ORIGINAL = Symbol.for("cordis.original");
const MAX_UNWRAP_DEPTH = 8;

/**
 * Unwrap Cordis traceable service proxy wrapper(s) to obtain a stable `WeakMap` key.
 * Plain objects (unit-test mocks) are returned unchanged.
 */
export function unwrapService(value: unknown): object | undefined {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return undefined;
  }
  let current: unknown = value;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth += 1) {
    const inner = (current as Record<symbol, unknown>)[CORDIS_ORIGINAL];
    if (
      inner === undefined ||
      inner === null ||
      inner === current ||
      (typeof inner !== "object" && typeof inner !== "function")
    ) {
      break;
    }
    current = inner;
  }
  return current as object;
}

/**
 * Resolve the stable host-level `WeakMap` key for a Cordis context (unwrapped
 * `ctx.agents`, falling back to `ctx.root` or `ctx`).
 */
export function hostKeyOf(ctx: unknown): object | undefined {
  if (ctx === null || typeof ctx !== "object") return undefined;
  const record = ctx as { get?: (name: string) => unknown; agents?: unknown; root?: unknown };
  const agents = typeof record.get === "function" ? record.get("agents") : record.agents;
  return unwrapService(agents) ?? unwrapService(record.root) ?? unwrapService(ctx);
}

/**
 * Resolve the Cordis `dsh.scope` key for `ctx` by walking its prototype chain,
 * falling back to `hostKeyOf(ctx) ?? ctx` when unscoped.
 */
export function scopeKeyOf(ctx: object): object {
  let cursor: object | null = ctx;
  while (cursor !== null && cursor !== Object.prototype) {
    for (const sym of Object.getOwnPropertySymbols(cursor)) {
      if (sym.description === "dsh.scope") {
        const value = (cursor as Record<symbol, unknown>)[sym];
        if (value !== null && (typeof value === "object" || typeof value === "function")) {
          return unwrapService(value) ?? (value as object);
        }
      }
    }
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
  return hostKeyOf(ctx) ?? ctx;
}
