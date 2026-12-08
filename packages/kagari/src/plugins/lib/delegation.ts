/**
 * Deployment-wide delegation posture shared by kagari's preset-local plugins.
 * @module plugins/lib/delegation
 */
import { unwrapService } from "./cordis-identity.ts";

const DEFAULT_WAIT_BY_DEFAULT = true;

const scopedPosture = new WeakMap<object, boolean>();
let fallbackWaitByDefault = DEFAULT_WAIT_BY_DEFAULT;

/** Whether the discipline should advise blocking after a spawn. */
export function getWaitByDefault(scope?: unknown): boolean {
  const key = unwrapService(scope);
  if (key !== undefined) return scopedPosture.get(key) ?? fallbackWaitByDefault;
  return fallbackWaitByDefault;
}

/** Set the documented default posture. */
export function setWaitByDefault(value: unknown, scope?: unknown): void {
  if (typeof value !== "boolean") {
    throw new Error('kagari: "delegation.waitByDefault" must be a boolean');
  }
  const key = unwrapService(scope);
  if (key !== undefined) {
    scopedPosture.set(key, value);
    return;
  }
  fallbackWaitByDefault = value;
}

/** Test seam: restore the deployment default between plugin mounts. */
export function resetWaitByDefault(scope?: unknown): void {
  const key = unwrapService(scope);
  if (key !== undefined) {
    scopedPosture.delete(key);
    return;
  }
  fallbackWaitByDefault = DEFAULT_WAIT_BY_DEFAULT;
}
