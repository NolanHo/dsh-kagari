/**
 * The store engine behind the deferral records: a React-free snapshot source
 * with a baked write set and best-effort `localStorage` persistence.
 *
 * This replicates the DSH client store seat (`spec` + `create()` returning
 * `{ actions, getSnapshot, subscribe, clearPersisted }`) in self-contained
 * form, so the plugin's client bundle stays inside the platform module table
 * instead of drifting against the published packages' types. One handle may
 * serve several callers: every `create()` hands its caller an independent
 * instance over the same key.
 *
 * A commit is a read-modify-write: it re-reads the key and merges only the ids
 * the action touched over the records found there, so a second writer over the
 * same key (another tab, another handle) neither loses its own records nor has
 * them resurrected.
 */
import type { SnoozeRecord, SnoozeRecords } from "./records.ts";

/** The persisted store state: every session's record. */
export interface SnoozeState {
  records: SnoozeRecords;
}

/** The store's complete write set, bound to the instance that owns it. */
export interface SnoozeActions {
  /**
   * Defer a session, replacing any deadline it already carried.
   * @param id - the session id.
   * @param until - the deferral deadline (epoch ms).
   * @param activityAt - the session's `updatedAt` observed at write time.
   */
  snooze(id: string, until: number, activityAt: number): void;
  /**
   * Drop a session's deferral.
   * @param id - the session id.
   */
  unsnooze(id: string): void;
}

/** The slice of the Web Storage API this store persists through. */
export interface StorageLike {
  /**
   * @param key - the storage key.
   * @returns the stored value, or null when the key is absent.
   */
  getItem(key: string): string | null;
  /**
   * @param key - the storage key.
   * @param value - the value to store.
   */
  setItem(key: string, value: string): void;
  /**
   * @param key - the storage key.
   */
  removeItem(key: string): void;
}

/** The slice of `StorageEvent` read during cross-tab synchronization. */
export interface StorageEventLike {
  readonly key: string | null;
  readonly storageArea?: StorageLike | null;
}

/** Event target dispatching cross-tab `storage` notifications (typically `window`). */
export interface StorageEventTargetLike {
  addEventListener(type: "storage", listener: (event: StorageEventLike) => void): void;
  removeEventListener(type: "storage", listener: (event: StorageEventLike) => void): void;
}

/** Session-activity slice used to prune records superseded by newer input. */
export type SessionActivityMap = Readonly<
  Record<string, { readonly updatedAt: number } | undefined>
>;

/** Optional clock, retention, session-list, and cross-tab sync hooks. */
export interface SnoozeStoreOptions {
  /** Current epoch-ms clock; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Maximum age past `snoozedUntil` before an expired record is pruned, in ms. Defaults to 30 days. */
  readonly maxExpiredAgeMs?: number;
  /** Optional reader for current session `updatedAt` timestamps used to prune superseded records. */
  readonly getSessionList?: () => SessionActivityMap | undefined;
  /** Cross-tab `storage` event target; defaults to `window` when available. Pass `null` to disable. */
  readonly storageEvents?: StorageEventTargetLike | null;
}

/** A live store instance: the snapshot source and its write set. */
export interface SnoozeStoreInstance {
  readonly actions: SnoozeActions;
  /**
   * @returns the current state; the same reference until the next write.
   */
  getSnapshot(): SnoozeState;
  /**
   * @param fn - the change callback.
   * @returns the unsubscribe function.
   */
  subscribe(fn: () => void): () => void;
  /**
   * Drop records that are long past due or superseded by newer session activity
   * (`updatedAt > record.activityAt`), persisting only when anything was removed.
   * @param sessionById - optional session-activity map overriding `options.getSessionList`.
   */
  prune(sessionById?: SessionActivityMap): void;
  /**
   * Subscribe to cross-tab `storage` events for this instance's key.
   * @param target - optional event target overriding `options.storageEvents` / `window`.
   * @returns disposer that removes the listener.
   */
  connectStorageSync(target?: StorageEventTargetLike): () => void;
  /** Drop the persisted state, leaving live instances untouched. */
  clearPersisted(): void;
}

/** The seat declaration plus the instance factory, cached by handle identity. */
export interface SnoozeStoreHandle {
  readonly spec: { init: () => SnoozeState; persist: string; actions: Record<string, unknown> };
  /**
   * @param scopeKey - session-scope key; it suffixes the storage key so per-session seats persist independently.
   * @returns a fresh instance seeded from storage, or from `spec.init()` when nothing usable is stored.
   */
  create(scopeKey?: string): SnoozeStoreInstance;
}

/** The `localStorage` key the records live under. */
export const STORAGE_KEY: string = "dsh-session-snooze:v1";

/** Default retention window past `snoozedUntil` before pruning expired records (30 days). */
export const DEFAULT_MAX_EXPIRED_AGE_MS: number = 30 * 86_400_000;

/**
 * Whether a parsed value is a plain object: an array or `null` is not one.
 * @param value - the parsed value.
 * @returns whether the value is a non-null, non-array object.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a serialized timestamp is usable as a marker.
 * @param value - the parsed marker.
 * @returns whether the value is a positive finite number.
 */
function isMarker(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Sanitize one parsed entry into a record.
 * @param value - the parsed entry.
 * @returns the record, or undefined when the entry carries no usable deadline.
 */
function sanitizeRecord(value: unknown): SnoozeRecord | undefined {
  if (!isPlainObject(value)) return undefined;
  const activityAt = value.activityAt;
  if (typeof activityAt !== "number" || !Number.isFinite(activityAt)) return undefined;

  // A v1 payload's `doneAt` is not read: v2 has no handled state, and an entry
  // without a deadline is not a deferral.
  if (!isMarker(value.snoozedUntil)) return undefined;
  return { snoozedUntil: value.snoozedUntil, activityAt };
}

/**
 * Sanitize a parsed payload into state, dropping malformed entries on their
 * own so one bad record cannot discard the rest.
 * @param value - the parsed payload.
 * @returns the state, or undefined when the payload is not a records object.
 */
function sanitizeState(value: unknown): SnoozeState | undefined {
  if (!isPlainObject(value)) return undefined;
  const raw = value.records;
  if (!isPlainObject(raw)) return undefined;

  const records: Record<string, SnoozeRecord> = {};
  for (const [id, entry] of Object.entries(raw)) {
    const record = sanitizeRecord(entry);
    if (record !== undefined) records[id] = record;
  }
  return { records };
}

/**
 * Whether two records carry the same values — tells a payload this instance
 * already deleted from one another writer has since replaced.
 * @param left - the persisted record, possibly absent.
 * @param right - the record this instance removed.
 * @returns whether both hold the same two fields.
 */
function sameRecord(left: SnoozeRecord | undefined, right: SnoozeRecord): boolean {
  if (left === undefined) return false;
  return left.activityAt === right.activityAt && left.snoozedUntil === right.snoozedUntil;
}

/** Whether two records maps carry the exact same ids and record fields. */
function recordsEqual(left: SnoozeRecords, right: SnoozeRecords): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    const rightRecord = right[key];
    if (rightRecord === undefined || !sameRecord(left[key], rightRecord)) return false;
  }
  return true;
}

/**
 * Drop records that are superseded by newer session activity
 * (`updatedAt > record.activityAt`) or whose deadline expired past the
 * retention window (`now - record.snoozedUntil > maxExpiredAgeMs`).
 */
function pruneRecords(
  records: SnoozeRecords,
  nowMs: number,
  maxExpiredAgeMs: number,
  sessionById: SessionActivityMap | undefined,
): { records: Record<string, SnoozeRecord>; changed: boolean } {
  const kept: Record<string, SnoozeRecord> = {};
  let changed = false;
  for (const [id, record] of Object.entries(records)) {
    const expiredTooLong =
      Number.isFinite(maxExpiredAgeMs) && nowMs - record.snoozedUntil > maxExpiredAgeMs;
    const summary = sessionById?.[id];
    const superseded = summary !== undefined && summary.updatedAt > record.activityAt;
    if (expiredTooLong || superseded) {
      changed = true;
      continue;
    }
    kept[id] = record;
  }
  return { records: kept, changed };
}

function defaultStorageEvents(): StorageEventTargetLike | null {
  try {
    if (
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function" &&
      typeof window.removeEventListener === "function"
    ) {
      return window as unknown as StorageEventTargetLike;
    }
  } catch {
    // Non-browser environment without window event target.
  }
  return null;
}

/**
 * Read and sanitize the persisted state.
 * @param storage - the storage to read.
 * @param key - the storage key.
 * @returns `ok` true when the storage answered and the payload parsed (an
 *   absent key is a valid empty read); `state` is the sanitized state when one
 *   was stored.
 */
function readPersisted(
  storage: StorageLike,
  key: string,
): { ok: boolean; state: SnoozeState | undefined } {
  try {
    const payload = storage.getItem(key);
    if (payload === null) return { ok: true, state: undefined };
    const parsed: unknown = JSON.parse(payload);
    const state = sanitizeState(parsed);
    if (state === undefined) return { ok: false, state: undefined };
    return { ok: true, state };
  } catch {
    // An unreadable storage or an unparsable payload tells us nothing about
    // the world: the commit keeps the live records instead of dropping them.
    return { ok: false, state: undefined };
  }
}

/**
 * Persist the state, best-effort: a storage that rejects the write (quota,
 * private mode, a non-functional stub) never surfaces out of an action.
 * @param storage - the storage to write.
 * @param key - the storage key.
 * @param state - the state to serialize.
 * @returns whether the durable copy now matches the state.
 */
function writePersisted(storage: StorageLike, key: string, state: SnoozeState): boolean {
  try {
    storage.setItem(key, JSON.stringify(state));
    return true;
  } catch {
    // The live snapshot stays authoritative; only the durable copy is lost.
    return false;
  }
}

/**
 * Remove the persisted state, best-effort.
 * @param storage - the storage to clear.
 * @param key - the storage key.
 */
function removePersisted(storage: StorageLike, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Teardown races and private mode only skip the cleanup.
  }
}

/**
 * Drop one session's record, leaving the draft untouched when the id carries
 * none — the caller reads that as a no-op.
 * @param draft - the state draft to mutate.
 * @param id - the session id.
 */
function dropRecord(draft: SnoozeState, id: string): void {
  if (!(id in draft.records)) return;
  const next = { ...draft.records };
  delete next[id];
  draft.records = next;
}

/** The draft-form write set `create()` bakes into {@link SnoozeActions}. */
const actionDeclarations = {
  /**
   * Defer a session, replacing any deadline it already carried.
   * @param draft - the state draft to mutate.
   * @param id - the session id.
   * @param until - the deferral deadline (epoch ms).
   * @param activityAt - the session's `updatedAt` observed at write time.
   */
  snooze(draft: SnoozeState, id: string, until: number, activityAt: number): void {
    draft.records = { ...draft.records, [id]: { snoozedUntil: until, activityAt } };
  },
  /**
   * Drop a session's deferral.
   * @param draft - the state draft to mutate.
   * @param id - the session id.
   */
  unsnooze: dropRecord,
};

/**
 * An in-memory storage for viewers without usable `localStorage`.
 * @returns a fresh, empty storage.
 */
function memoryStorage(): StorageLike {
  const entries = new Map<string, string>();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
}

/**
 * The storage the store persists through.
 *
 * The guard reads `window.localStorage`, never the bare `localStorage` global:
 * Node 25 exposes a non-functional `globalThis.localStorage` stub whose
 * `setItem` is not a function, and some browsers throw on the property access
 * itself (blocked cookies, private mode).
 * @returns the viewer's `localStorage`, or an in-memory fallback.
 */
export function defaultStorage(): StorageLike {
  try {
    if (typeof window !== "undefined" && window.localStorage !== undefined)
      return window.localStorage;
  } catch {
    // An access that throws is a viewer without usable storage: fall through
    // to the in-memory implementation below.
  }
  return memoryStorage();
}

/**
 * Build the store handle: the seat declaration plus the instance factory.
 *
 * The handle belongs to `apply` world — the renderer caches one instance per
 * handle identity, and a module-level handle would be a singleton across
 * plugin reloads.
 * @param storage - the storage to persist through; defaults to {@link defaultStorage}.
 * @returns the store handle.
 */
export function createSnoozeStore(
  storage: StorageLike = defaultStorage(),
  options: SnoozeStoreOptions = {},
): SnoozeStoreHandle {
  const now = options.now ?? Date.now;
  const maxExpiredAgeMs = options.maxExpiredAgeMs ?? DEFAULT_MAX_EXPIRED_AGE_MS;
  const getSessionList = options.getSessionList;
  const spec: SnoozeStoreHandle["spec"] = {
    init: (): SnoozeState => ({ records: {} }),
    persist: STORAGE_KEY,
    actions: actionDeclarations,
  };

  return {
    spec,
    create(scopeKey?: string): SnoozeStoreInstance {
      const persistKey = scopeKey === undefined ? STORAGE_KEY : `${STORAGE_KEY}.${scopeKey}`;
      // Hydrate from storage, pruning any long-expired or superseded entries
      // and persisting back only if stale records were actually dropped.
      const hydrated = readPersisted(storage, persistKey);
      let snapshot: SnoozeState;
      if (hydrated.state !== undefined) {
        const pruned = pruneRecords(
          hydrated.state.records,
          now(),
          maxExpiredAgeMs,
          getSessionList?.(),
        );
        snapshot = { records: pruned.records };
        if (pruned.changed) {
          writePersisted(storage, persistKey, snapshot);
        }
      } else {
        snapshot = spec.init();
      }
      const listeners = new Set<() => void>();
      // Ids the commit in flight owns: the draft's record for them wins over
      // the persisted one, and their absence from the draft deletes them.
      const touched = new Set<string>();
      // Whether the durable copy mirrors the snapshot, and the ids whose latest
      // value it does not hold. A stale payload must not drop live records, but
      // it still speaks for every id this instance did persist — otherwise a
      // failed write would durably resurrect another writer's deletion.
      let durable = true;
      const pending = new Set<string>();
      // Deletions among `pending`, with the record this instance removed: a
      // deletion re-applies only while the payload still holds that same
      // record, so another writer's newer value for the id survives.
      const pendingDeletes = new Map<string, SnoozeRecord>();

      /**
       * Merge the draft's touched ids over a fresh read of the persisted
       * state, prune stale/expired entries, adopt the result as the instance's
       * snapshot, persist it best-effort, then notify the subscribers once.
       * @param draft - the post-action state whose records the touched ids win from.
       * @param sessionByIdOverride - optional session list for pruning.
       */
      const commit = (draft: SnoozeState, sessionByIdOverride?: SessionActivityMap): void => {
        const read = readPersisted(storage, persistKey);
        // An unusable read cannot speak for any record; a usable read that this
        // instance failed to update cannot speak for the ids it never stored.
        const base: Record<string, SnoozeRecord> = read.ok
          ? { ...read.state?.records }
          : { ...snapshot.records };
        if (read.ok && !durable) {
          for (const id of pending) {
            const record: SnoozeRecord | undefined = snapshot.records[id];
            if (record !== undefined) {
              base[id] = record;
              continue;
            }
            const removed = pendingDeletes.get(id);
            if (removed !== undefined && sameRecord(base[id], removed)) delete base[id];
          }
        }
        const committed = [...touched];
        const removed = new Map<string, SnoozeRecord>();
        for (const id of committed) {
          const record: SnoozeRecord | undefined = draft.records[id];
          if (record !== undefined) {
            base[id] = record;
            continue;
          }
          const previous: SnoozeRecord | undefined = snapshot.records[id] ?? base[id];
          if (previous !== undefined) removed.set(id, previous);
          delete base[id];
        }
        touched.clear();
        const pruned = pruneRecords(
          base,
          now(),
          maxExpiredAgeMs,
          sessionByIdOverride ?? getSessionList?.(),
        );
        const next: SnoozeState = { records: pruned.records };
        snapshot = next;
        durable = writePersisted(storage, persistKey, next);
        if (durable) {
          pending.clear();
          pendingDeletes.clear();
          for (const listener of Array.from(listeners)) listener();
          return;
        }
        for (const id of committed) {
          pending.add(id);
          const deleted = removed.get(id);
          if (deleted === undefined) pendingDeletes.delete(id);
          else pendingDeletes.set(id, deleted);
        }
        for (const listener of Array.from(listeners)) listener();
      };

      const snooze = (id: string, until: number, activityAt: number): void => {
        const draft: SnoozeState = { records: snapshot.records };
        actionDeclarations.snooze(draft, id, until, activityAt);
        if (draft.records === snapshot.records) return;
        touched.add(id);
        commit(draft);
      };

      const unsnooze = (id: string): void => {
        if (id in snapshot.records) {
          const draft: SnoozeState = { records: snapshot.records };
          actionDeclarations.unsnooze(draft, id);
          if (draft.records === snapshot.records) return;
          touched.add(id);
          commit(draft);
          return;
        }
        // Even when the local snapshot is stale (another tab snoozed `id`),
        // check current storage so unsnooze removes it instead of no-oping.
        const read = readPersisted(storage, persistKey);
        if (!read.ok || read.state === undefined || !(id in read.state.records)) return;
        const draft: SnoozeState = { records: read.state.records };
        actionDeclarations.unsnooze(draft, id);
        touched.add(id);
        commit(draft);
      };

      const prune = (sessionById?: SessionActivityMap): void => {
        const activeSessions = sessionById ?? getSessionList?.();
        const localPruned = pruneRecords(snapshot.records, now(), maxExpiredAgeMs, activeSessions);
        const read = readPersisted(storage, persistKey);
        const storedPruned =
          read.ok && read.state !== undefined
            ? pruneRecords(read.state.records, now(), maxExpiredAgeMs, activeSessions)
            : undefined;
        if (!localPruned.changed && storedPruned?.changed !== true) return;
        commit({ records: localPruned.records }, activeSessions);
      };

      const connectStorageSync = (target?: StorageEventTargetLike): (() => void) => {
        const eventTarget =
          target ??
          (options.storageEvents !== undefined ? options.storageEvents : defaultStorageEvents());
        if (eventTarget === null) return () => {};
        const onStorage = (event: StorageEventLike): void => {
          if (event.key !== null && event.key !== persistKey) return;
          if (
            event.storageArea !== undefined &&
            event.storageArea !== null &&
            event.storageArea !== storage
          ) {
            return;
          }
          const read = readPersisted(storage, persistKey);
          if (!read.ok) return;
          const pruned = pruneRecords(
            read.state?.records ?? {},
            now(),
            maxExpiredAgeMs,
            getSessionList?.(),
          );
          const merged: Record<string, SnoozeRecord> = { ...pruned.records };
          if (!durable) {
            for (const id of pending) {
              const record = snapshot.records[id];
              if (record !== undefined) {
                merged[id] = record;
              } else {
                const deleted = pendingDeletes.get(id);
                if (deleted !== undefined && sameRecord(merged[id], deleted)) {
                  delete merged[id];
                }
              }
            }
          }
          if (recordsEqual(snapshot.records, merged)) return;
          snapshot = { records: merged };
          for (const listener of Array.from(listeners)) listener();
        };
        eventTarget.addEventListener("storage", onStorage);
        return () => {
          eventTarget.removeEventListener("storage", onStorage);
        };
      };

      return {
        actions: {
          snooze,
          unsnooze,
        },
        getSnapshot: () => snapshot,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => {
            listeners.delete(fn);
          };
        },
        prune,
        connectStorageSync,
        clearPersisted: () => {
          removePersisted(storage, persistKey);
        },
      };
    },
  };
}
