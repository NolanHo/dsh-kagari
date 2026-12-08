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
export function createSnoozeStore(storage: StorageLike = defaultStorage()): SnoozeStoreHandle {
  const spec: SnoozeStoreHandle["spec"] = {
    init: (): SnoozeState => ({ records: {} }),
    persist: STORAGE_KEY,
    actions: actionDeclarations,
  };

  return {
    spec,
    create(scopeKey?: string): SnoozeStoreInstance {
      const persistKey = scopeKey === undefined ? STORAGE_KEY : `${STORAGE_KEY}.${scopeKey}`;
      // Creating an instance only reads: what is stored stays byte-for-byte
      // as it was until an action writes.
      let snapshot = readPersisted(storage, persistKey).state ?? spec.init();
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
       * state, adopt the result as the instance's snapshot, persist it
       * best-effort, then notify the subscribers once.
       * @param draft - the post-action state whose records the touched ids win from.
       */
      const commit = (draft: SnoozeState): void => {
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
          const previous: SnoozeRecord | undefined = snapshot.records[id];
          if (previous !== undefined) removed.set(id, previous);
          delete base[id];
        }
        touched.clear();
        const next: SnoozeState = { records: base };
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

      /**
       * Bind one declaration to this instance: it runs on a fresh draft and
       * commits only when the declaration replaced the records map, so an
       * action with nothing to do leaves the snapshot, the touched set, and
       * the subscribers alone.
       * @param mutate - the draft-form declaration to bind.
       * @returns the baked action.
       */
      const bake =
        <Params extends readonly unknown[]>(
          mutate: (draft: SnoozeState, id: string, ...params: Params) => void,
        ): ((id: string, ...params: Params) => void) =>
        (id, ...params): void => {
          const draft: SnoozeState = { records: snapshot.records };
          mutate(draft, id, ...params);
          if (draft.records === snapshot.records) return;
          touched.add(id);
          commit(draft);
        };

      return {
        actions: {
          snooze: bake(actionDeclarations.snooze),
          unsnooze: bake(actionDeclarations.unsnooze),
        },
        getSnapshot: () => snapshot,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => {
            listeners.delete(fn);
          };
        },
        clearPersisted: () => {
          removePersisted(storage, persistKey);
        },
      };
    },
  };
}
