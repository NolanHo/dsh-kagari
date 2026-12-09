/**
 * Job id -> shellout run, scoped per `ctx.jobs` registry.
 * @module plugins/lib/pty-runs
 */
import { unwrapService } from "./cordis-identity.ts";

export interface PtyRunBinding {
  readonly runId: string;
  readonly host?: string;
  readonly owner?: string;
}

const scopedRuns = new WeakMap<object, Map<string, PtyRunBinding>>();
const defaultRuns = new Map<string, PtyRunBinding>();

function tableFor(scope?: unknown): Map<string, PtyRunBinding> {
  const key = unwrapService(scope);
  if (key === undefined) return defaultRuns;
  let table = scopedRuns.get(key);
  if (table === undefined) {
    table = new Map();
    scopedRuns.set(key, table);
  }
  return table;
}

export function rememberRun(
  jobId: string,
  runId: string,
  host?: string,
  scope?: unknown,
  owner?: string,
): void {
  tableFor(scope).set(jobId, {
    runId,
    ...(host === undefined ? {} : { host }),
    ...(owner === undefined ? {} : { owner }),
  });
}

export function runOf(jobId: string, scope?: unknown): PtyRunBinding | undefined {
  return tableFor(scope).get(jobId);
}

export function forgetRun(jobId: string, scope?: unknown): void {
  tableFor(scope).delete(jobId);
}

export function hasAnyRun(scope?: unknown): boolean {
  return tableFor(scope).size > 0;
}

export function hasRunForOwner(owner: string, scope?: unknown): boolean {
  for (const binding of tableFor(scope).values()) {
    if (binding.owner === owner) return true;
  }
  return false;
}

export function resetRuns(scope?: unknown): void {
  tableFor(scope).clear();
}
