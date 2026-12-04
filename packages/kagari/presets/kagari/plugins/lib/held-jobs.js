/**
 * Scoped registry of unexecuted `kagari-admission` held jobs.
 *
 * Keyed per `ctx.jobs` instance via a `WeakMap` so parallel compositions and
 * reloads stay isolated. Both hosts with native `job.held` and fallback hosts
 * without it register held job ids here, letting `kagari-turn-guard` ignore
 * unexecuted held commands instead of blocking turn closure on them.
 * @module lib/held-jobs
 */

/** @type {WeakMap<object, Set<string>>} */
const stores = new WeakMap();

/**
 * Resolve the held-job id set for one `ctx.jobs` instance.
 * @param {object | undefined} scope
 * @returns {Set<string> | undefined}
 */
function setFor(scope) {
  if (scope === undefined || scope === null || typeof scope !== "object") return undefined;
  let set = stores.get(scope);
  if (set === undefined) {
    set = new Set();
    stores.set(scope, set);
  }
  return set;
}

/**
 * Mark a job id as held (registered by admission, not yet released to run).
 * @param {object | undefined} scope - `ctx.jobs`.
 * @param {unknown} jobId
 */
export function markHeldJob(scope, jobId) {
  if (typeof jobId !== "string" || jobId === "") return;
  setFor(scope)?.add(jobId);
}

/**
 * Clear a job id from the held set once it is released, cancelled, or expired.
 * @param {object | undefined} scope - `ctx.jobs`.
 * @param {unknown} jobId
 */
export function clearHeldJob(scope, jobId) {
  if (typeof jobId !== "string" || jobId === "") return;
  if (scope === undefined || scope === null || typeof scope !== "object") return;
  stores.get(scope)?.delete(jobId);
}

/**
 * Whether `jobId` is currently held and unexecuted in this `ctx.jobs` scope.
 * @param {object | undefined} scope - `ctx.jobs`.
 * @param {unknown} jobId
 * @returns {boolean}
 */
export function isHeldJob(scope, jobId) {
  if (typeof jobId !== "string" || jobId === "") return false;
  if (scope === undefined || scope === null || typeof scope !== "object") return false;
  return stores.get(scope)?.has(jobId) === true;
}
