/**
 * Scoped registry of unexecuted `kagari-admission` held jobs.
 *
 * Keyed per `ctx.jobs` instance via a `WeakMap` so parallel compositions and
 * reloads stay isolated. Both hosts with native `job.held` and fallback hosts
 * without it register held job ids here, letting `kagari-turn-guard` ignore
 * unexecuted held commands instead of blocking turn closure on them.
 * @module lib/held-jobs
 */

import { unwrapService } from "./cordis-identity.js";

/** @type {WeakMap<object, Set<string>>} */
const stores = new WeakMap();

/**
 * Resolve the held-job id set for one `ctx.jobs` instance.
 * @param {object | undefined} scope
 * @returns {Set<string> | undefined}
 */
function setFor(scope) {
  const key = unwrapService(scope);
  if (key === undefined) return undefined;
  let set = stores.get(key);
  if (set === undefined) {
    set = new Set();
    stores.set(key, set);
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
  const key = unwrapService(scope);
  if (key === undefined) return;
  stores.get(key)?.delete(jobId);
}

/**
 * Whether `jobId` is currently held and unexecuted in this `ctx.jobs` scope.
 * @param {object | undefined} scope - `ctx.jobs`.
 * @param {unknown} jobId
 * @returns {boolean}
 */
export function isHeldJob(scope, jobId) {
  if (typeof jobId !== "string" || jobId === "") return false;
  const key = unwrapService(scope);
  if (key === undefined) return false;
  return stores.get(key)?.has(jobId) === true;
}
