/**
 * Scoped registry of unexecuted `kagari-admission` held jobs.
 * @module plugins/lib/held-jobs
 */
import { unwrapService } from "./cordis-identity.ts";

const stores = new WeakMap<object, Set<string>>();

function setFor(scope: unknown): Set<string> | undefined {
  const key = unwrapService(scope);
  if (key === undefined) return undefined;
  let set = stores.get(key);
  if (set === undefined) {
    set = new Set();
    stores.set(key, set);
  }
  return set;
}

export function markHeldJob(scope: unknown, jobId: unknown): void {
  if (typeof jobId !== "string" || jobId === "") return;
  setFor(scope)?.add(jobId);
}

export function clearHeldJob(scope: unknown, jobId: unknown): void {
  if (typeof jobId !== "string" || jobId === "") return;
  const key = unwrapService(scope);
  if (key === undefined) return;
  stores.get(key)?.delete(jobId);
}

export function isHeldJob(scope: unknown, jobId: unknown): boolean {
  if (typeof jobId !== "string" || jobId === "") return false;
  const key = unwrapService(scope);
  if (key === undefined) return false;
  return stores.get(key)?.has(jobId) === true;
}
