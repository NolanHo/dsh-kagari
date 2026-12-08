/**
 * Scoped lightweight coordination state shared between `kagari-agent-wait`,
 * `kagari-spawn`, `kagari-jobs`, and `kagari-turn-guard`.
 * @module plugins/lib/turn-wait-state
 */
import { unwrapService } from "./cordis-identity.ts";

export interface ScopedState {
  readonly waitTimedOutAt: Map<string, number>;
  readonly childStartedAt: Map<string, number>;
  readonly lastSpawnAt: Map<string, number>;
  readonly jobWaitTimedOutAt: Map<string, number>;
  readonly lastJobStartedAt: Map<string, number>;
}

const MAX_ENTRIES_PER_MAP = 2_000;
const stores = new WeakMap<object, ScopedState>();
const fallbackStore = createStore();

function setBounded(map: Map<string, number>, key: string, value: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_ENTRIES_PER_MAP) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function createStore(): ScopedState {
  return {
    waitTimedOutAt: new Map(),
    childStartedAt: new Map(),
    lastSpawnAt: new Map(),
    jobWaitTimedOutAt: new Map(),
    lastJobStartedAt: new Map(),
  };
}

function storeFor(scope: unknown): ScopedState {
  const key = unwrapService(scope);
  if (key === undefined) return fallbackStore;
  let store = stores.get(key);
  if (store === undefined) {
    store = createStore();
    stores.set(key, store);
  }
  return store;
}

export function recordWaitTimedOut(scope: unknown, parentId: string, at = Date.now()): void {
  if (typeof parentId !== "string" || parentId === "") return;
  setBounded(storeFor(scope).waitTimedOutAt, parentId, at);
}

export function getWaitTimedOutAt(scope: unknown, parentId: string): number | undefined {
  if (typeof parentId !== "string" || parentId === "") return undefined;
  return storeFor(scope).waitTimedOutAt.get(parentId);
}

export function clearWaitTimedOut(scope: unknown, parentId: string): void {
  if (typeof parentId !== "string" || parentId === "") return;
  storeFor(scope).waitTimedOutAt.delete(parentId);
}

export function recordChildStarted(
  scope: unknown,
  parentId: string | undefined,
  childId: string,
  at = Date.now(),
): void {
  const store = storeFor(scope);
  if (typeof childId === "string" && childId !== "") {
    setBounded(store.childStartedAt, childId, at);
  }
  if (typeof parentId === "string" && parentId !== "") {
    setBounded(store.lastSpawnAt, parentId, at);
    store.waitTimedOutAt.delete(parentId);
  }
}

export function clearChildStarted(scope: unknown, childId: string): void {
  if (typeof childId !== "string" || childId === "") return;
  storeFor(scope).childStartedAt.delete(childId);
}

export function getChildStartedAt(scope: unknown, childId: string): number | undefined {
  if (typeof childId !== "string" || childId === "") return undefined;
  return storeFor(scope).childStartedAt.get(childId);
}

export function getLastSpawnAt(scope: unknown, parentId: string): number | undefined {
  if (typeof parentId !== "string" || parentId === "") return undefined;
  return storeFor(scope).lastSpawnAt.get(parentId);
}

export function recordJobWaitTimedOut(
  scope: unknown,
  ownerId: string | undefined,
  at = Date.now(),
): void {
  if (typeof ownerId !== "string" || ownerId === "") return;
  setBounded(storeFor(scope).jobWaitTimedOutAt, ownerId, at);
}

export function getJobWaitTimedOutAt(
  scope: unknown,
  ownerId: string | undefined,
): number | undefined {
  if (typeof ownerId !== "string" || ownerId === "") return undefined;
  return storeFor(scope).jobWaitTimedOutAt.get(ownerId);
}

export function clearJobWaitTimedOut(scope: unknown, ownerId: string | undefined): void {
  if (typeof ownerId !== "string" || ownerId === "") return;
  storeFor(scope).jobWaitTimedOutAt.delete(ownerId);
}

export function recordJobStarted(
  scope: unknown,
  ownerId: string | undefined,
  at = Date.now(),
): void {
  if (typeof ownerId !== "string" || ownerId === "") return;
  const store = storeFor(scope);
  setBounded(store.lastJobStartedAt, ownerId, at);
  store.jobWaitTimedOutAt.delete(ownerId);
}

export function getLastJobStartedAt(
  scope: unknown,
  ownerId: string | undefined,
): number | undefined {
  if (typeof ownerId !== "string" || ownerId === "") return undefined;
  return storeFor(scope).lastJobStartedAt.get(ownerId);
}

/** Evict every per-agent timestamp entry for a disposed agent. */
export function clearAgentWaitState(scope: unknown, agentId: string | undefined): void {
  if (typeof agentId !== "string" || agentId === "") return;
  const store = storeFor(scope);
  store.waitTimedOutAt.delete(agentId);
  store.childStartedAt.delete(agentId);
  store.lastSpawnAt.delete(agentId);
  store.jobWaitTimedOutAt.delete(agentId);
  store.lastJobStartedAt.delete(agentId);
}
