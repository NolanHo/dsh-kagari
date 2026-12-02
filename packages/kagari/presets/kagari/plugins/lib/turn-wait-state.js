/**
 * Scoped lightweight coordination state shared between `kagari-agent-wait`,
 * `kagari-spawn`, and `kagari-turn-guard`.
 *
 * Keyed per `ctx.agents` instance via a `WeakMap`, so reloads and parallel
 * compositions never leak or wipe each other's state.
 * @module lib/turn-wait-state
 */

/**
 * @typedef {object} ScopedState
 * @property {Map<string, number>} waitTimedOutAt - parentId -> epoch ms of the latest timed-out `wait_agent`.
 * @property {Map<string, number>} childStartedAt - childId -> epoch ms when the child was spawned/started.
 * @property {Map<string, number>} lastSpawnAt - parentId -> epoch ms of the latest child dispatch.
 */

/** @type {WeakMap<object, ScopedState>} */
const stores = new WeakMap();

/** @type {ScopedState} */
const fallbackStore = createStore();

/** @returns {ScopedState} */
function createStore() {
  return {
    waitTimedOutAt: new Map(),
    childStartedAt: new Map(),
    lastSpawnAt: new Map(),
  };
}

/**
 * Resolve the state bucket for one `ctx.agents` registry.
 * @param {object | undefined} scope
 * @returns {ScopedState}
 */
function storeFor(scope) {
  if (scope === undefined || scope === null || typeof scope !== "object") return fallbackStore;
  let store = stores.get(scope);
  if (store === undefined) {
    store = createStore();
    stores.set(scope, store);
  }
  return store;
}

/**
 * Record that a parent finished a `wait_agent` call by timing out.
 * @param {object | undefined} scope - `ctx.agents`.
 * @param {string} parentId - parent agent id.
 * @param {number} [at] - timestamp in ms.
 */
export function recordWaitTimedOut(scope, parentId, at = Date.now()) {
  if (typeof parentId !== "string" || parentId === "") return;
  storeFor(scope).waitTimedOutAt.set(parentId, at);
}

/**
 * Timestamp of the parent's latest timed-out `wait_agent` in this turn, if any.
 * @param {object | undefined} scope - `ctx.agents`.
 * @param {string} parentId - parent agent id.
 * @returns {number | undefined}
 */
export function getWaitTimedOutAt(scope, parentId) {
  if (typeof parentId !== "string" || parentId === "") return undefined;
  return storeFor(scope).waitTimedOutAt.get(parentId);
}

/**
 * Clear per-turn wait timeout tracking when the parent leaves `running`.
 * @param {object | undefined} scope - `ctx.agents`.
 * @param {string} parentId - parent agent id.
 */
export function clearWaitTimedOut(scope, parentId) {
  if (typeof parentId !== "string" || parentId === "") return;
  storeFor(scope).waitTimedOutAt.delete(parentId);
}

/**
 * Record when a child was started/spawned so the turn guard can report elapsed
 * runtime and detect long-running children.
 * @param {object | undefined} scope - `ctx.agents`.
 * @param {string | undefined} parentId - parent agent id, if known.
 * @param {string} childId - child session id.
 * @param {number} [at] - timestamp in ms.
 */
export function recordChildStarted(scope, parentId, childId, at = Date.now()) {
  const store = storeFor(scope);
  if (typeof childId === "string" && childId !== "") {
    store.childStartedAt.set(childId, at);
  }
  if (typeof parentId === "string" && parentId !== "") {
    store.lastSpawnAt.set(parentId, at);
    // A new dispatch invalidates any earlier timed-out wait in the same turn.
    store.waitTimedOutAt.delete(parentId);
  }
}

/**
 * Forget start timestamp once a child settles.
 * @param {object | undefined} scope - `ctx.agents`.
 * @param {string} childId - child session id.
 */
export function clearChildStarted(scope, childId) {
  if (typeof childId !== "string" || childId === "") return;
  storeFor(scope).childStartedAt.delete(childId);
}

/**
 * Start timestamp of one child if observed in this process.
 * @param {object | undefined} scope - `ctx.agents`.
 * @param {string} childId - child session id.
 * @returns {number | undefined}
 */
export function getChildStartedAt(scope, childId) {
  if (typeof childId !== "string" || childId === "") return undefined;
  return storeFor(scope).childStartedAt.get(childId);
}

/**
 * Timestamp of the parent's latest spawn in this process, if any.
 * @param {object | undefined} scope - `ctx.agents`.
 * @param {string} parentId - parent agent id.
 * @returns {number | undefined}
 */
export function getLastSpawnAt(scope, parentId) {
  if (typeof parentId !== "string" || parentId === "") return undefined;
  return storeFor(scope).lastSpawnAt.get(parentId);
}
