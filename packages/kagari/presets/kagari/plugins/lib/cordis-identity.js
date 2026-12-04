/**
 * Stable Cordis service and scope identity helpers for `WeakMap` registries.
 *
 * Cordis wraps every `Service` lookup (`ctx.agents`, `ctx.jobs`) in a fresh
 * per-access traceable `Proxy` (`createTraceable`), so `ctx.agents !== ctx.agents`
 * on real hosts. Unwrapping `Symbol.for("cordis.original")` yields the single
 * underlying host service instance while leaving plain test mocks untouched.
 *
 * 中文说明：Cordis 每次读取 `ctx.agents` / `ctx.jobs` 都会通过 `createTraceable`
 * 返回新的 `Proxy`，直接拿它做 `WeakMap` 键会每次 miss（状态丢失、监听器无法去重）。
 * 本模块沿 `Symbol.for("cordis.original")` 解包到底层单例，同时兼容测试里的普通对象 mock。
 * @module lib/cordis-identity
 */

const CORDIS_ORIGINAL = Symbol.for("cordis.original");
const MAX_UNWRAP_DEPTH = 8;

/**
 * Unwrap Cordis traceable service proxy wrapper(s) to obtain a stable `WeakMap` key.
 * Plain objects (unit-test mocks) are returned unchanged.
 * @param {unknown} value
 * @returns {object | undefined}
 */
export function unwrapService(value) {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return undefined;
  }
  /** @type {any} */
  let current = value;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth += 1) {
    const inner = current[CORDIS_ORIGINAL];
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
  return current;
}

/**
 * Resolve the stable host-level `WeakMap` key for a Cordis context (unwrapped
 * `ctx.agents`, falling back to `ctx.root` or `ctx`).
 * @param {any} ctx
 * @returns {object | undefined}
 */
export function hostKeyOf(ctx) {
  return unwrapService(ctx?.agents) ?? unwrapService(ctx?.root) ?? unwrapService(ctx);
}

/**
 * Resolve the Cordis `dsh.scope` key for `ctx` by walking its prototype chain,
 * falling back to `hostKeyOf(ctx) ?? ctx` when unscoped.
 * @param {any} ctx
 * @returns {object}
 */
export function scopeKeyOf(ctx) {
  /** @type {object | null} */
  let cursor = ctx;
  while (cursor !== null && cursor !== Object.prototype) {
    for (const sym of Object.getOwnPropertySymbols(cursor)) {
      if (sym.description === "dsh.scope") {
        const value = /** @type {any} */ (cursor)[sym];
        if (value !== null && (typeof value === "object" || typeof value === "function")) {
          return unwrapService(value) ?? value;
        }
      }
    }
    cursor = Object.getPrototypeOf(cursor);
  }
  return hostKeyOf(ctx) ?? ctx;
}
