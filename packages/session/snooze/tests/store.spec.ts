import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_EXPIRED_AGE_MS,
  STORAGE_KEY,
  createSnoozeStore,
  defaultStorage,
  type SnoozeState,
  type StorageEventLike,
  type StorageEventTargetLike,
  type StorageLike,
} from "../src/client/store.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = 1_700_000_000_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

/** In-memory StorageLike: no test touches a real localStorage. */
class FakeStorage implements StorageLike {
  readonly entries = new Map<string, string>();
  readonly setCalls: { key: string; value: string }[] = [];
  readonly removeCalls: string[] = [];
  failWrites = false;

  constructor(seed: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(seed)) this.entries.set(key, value);
  }

  getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failWrites) throw new Error("QuotaExceededError: storage is full");
    this.setCalls.push({ key, value });
    this.entries.set(key, value);
  }

  removeItem(key: string): void {
    this.removeCalls.push(key);
    this.entries.delete(key);
  }
}

const persisted = (storage: FakeStorage): unknown =>
  JSON.parse(storage.getItem(STORAGE_KEY) ?? "null");

describe("STORAGE_KEY", () => {
  it("is the frozen localStorage key", () => {
    expect(STORAGE_KEY).toBe("dsh-session-snooze:v1");
  });
});

describe("createSnoozeStore().create()", () => {
  it("starts empty from empty storage without writing back", () => {
    const storage = new FakeStorage();
    const instance = createSnoozeStore(storage).create();

    expect(instance.getSnapshot()).toEqual({ records: {} });
    expect(storage.setCalls).toEqual([]);
    expect(storage.getItem(STORAGE_KEY)).toBeNull();
  });
});

describe("actions", () => {
  it("snooze records the deadline, persists the state, and notifies once", () => {
    const storage = new FakeStorage();
    const instance = createSnoozeStore(storage).create();
    const notifications: SnoozeState[] = [];
    instance.subscribe(() => {
      notifications.push(instance.getSnapshot());
    });

    instance.actions.snooze("s1", NOW + DAY, NOW);

    expect(instance.getSnapshot().records["s1"]).toEqual({
      snoozedUntil: NOW + DAY,
      activityAt: NOW,
    });
    expect(persisted(storage)).toEqual({
      records: { s1: { snoozedUntil: NOW + DAY, activityAt: NOW } },
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.records["s1"]).toEqual({ snoozedUntil: NOW + DAY, activityAt: NOW });
  });

  it("keeps one snapshot reference between changes and a new one after each change", () => {
    const instance = createSnoozeStore(new FakeStorage()).create();
    const initial = instance.getSnapshot();
    expect(instance.getSnapshot()).toBe(initial);

    instance.actions.snooze("s1", NOW + DAY, NOW);
    const snoozed = instance.getSnapshot();
    expect(snoozed).not.toBe(initial);
    expect(instance.getSnapshot()).toBe(snoozed);

    instance.actions.unsnooze("s1");
    expect(instance.getSnapshot()).not.toBe(snoozed);
  });

  it("unsnooze drops the record", () => {
    const instance = createSnoozeStore(new FakeStorage()).create();

    instance.actions.snooze("s1", NOW + DAY, NOW);
    expect(instance.getSnapshot().records["s1"]).toBeDefined();
    instance.actions.unsnooze("s1");
    expect(instance.getSnapshot().records).toEqual({});
  });

  it("treats unsnooze of an unknown id as a silent no-op", () => {
    const instance = createSnoozeStore(new FakeStorage()).create();
    let notifications = 0;
    instance.subscribe(() => {
      notifications += 1;
    });
    const before = instance.getSnapshot();

    expect(() => {
      instance.actions.unsnooze("ghost");
    }).not.toThrow();

    expect(notifications).toBe(0);
    expect(instance.getSnapshot()).toBe(before);
  });

  it("stops notifying once the subscriber unsubscribes", () => {
    const instance = createSnoozeStore(new FakeStorage()).create();
    let notifications = 0;
    const unsubscribe = instance.subscribe(() => {
      notifications += 1;
    });

    instance.actions.snooze("s1", NOW + DAY, NOW);
    expect(notifications).toBe(1);

    unsubscribe();
    instance.actions.snooze("s2", NOW + DAY, NOW);
    expect(notifications).toBe(1);
  });

  it("persists a deletion so the record does not come back", () => {
    const storage = new FakeStorage();
    const instance = createSnoozeStore(storage).create();

    instance.actions.snooze("s1", NOW + DAY, NOW);
    instance.actions.unsnooze("s1");

    expect(persisted(storage)).toEqual({ records: {} });
    expect(createSnoozeStore(storage).create().getSnapshot()).toEqual({ records: {} });
  });
});

describe("rehydration", () => {
  it("reads the records an earlier instance persisted", () => {
    const storage = new FakeStorage();
    const first = createSnoozeStore(storage).create();
    first.actions.snooze("s1", NOW + DAY, NOW);
    first.actions.snooze("s2", NOW + 8 * HOUR, NOW - DAY);

    const second = createSnoozeStore(storage).create();

    expect(second.getSnapshot().records["s1"]).toEqual({
      snoozedUntil: NOW + DAY,
      activityAt: NOW,
    });
    expect(second.getSnapshot().records["s2"]).toEqual({
      snoozedUntil: NOW + 8 * HOUR,
      activityAt: NOW - DAY,
    });
  });

  it("falls back to an empty state when the payload is not a usable records object", () => {
    for (const payload of ["{not json", "null", '"a string"', "[]", "{}", '{"records":[]}']) {
      const storage = new FakeStorage({ [STORAGE_KEY]: payload });
      expect(createSnoozeStore(storage).create().getSnapshot(), payload).toEqual({ records: {} });
    }
  });

  it("drops exactly the malformed entries and keeps the valid ones", () => {
    const payload = `{
      "records": {
        "valid-snoozed": { "snoozedUntil": ${String(NOW + DAY)}, "activityAt": ${String(NOW)} },
        "legacy-handled": { "doneAt": ${String(NOW)}, "activityAt": ${String(NOW)} },
        "not-an-object": 42,
        "null-entry": null,
        "missing-activity-at": { "snoozedUntil": ${String(NOW + DAY)} },
        "activity-at-string": { "activityAt": "soon" },
        "activity-at-infinity": { "activityAt": 1e999 },
        "activity-at-null": { "activityAt": null },
        "snoozed-until-infinity": { "activityAt": ${String(NOW)}, "snoozedUntil": 1e999 },
        "snoozed-until-null": { "activityAt": ${String(NOW)}, "snoozedUntil": null },
        "snoozed-until-string": { "activityAt": ${String(NOW)}, "snoozedUntil": "later" },
        "snoozed-until-zero": { "activityAt": ${String(NOW)}, "snoozedUntil": 0 }
      }
    }`;

    const state = createSnoozeStore(new FakeStorage({ [STORAGE_KEY]: payload }))
      .create()
      .getSnapshot();

    // A v1 record only ever carried a deadline: today's shape requires one, so
    // the legacy 'handled' entries drop out and the session simply has no
    // deferral rather than a dangling record.
    expect(Object.keys(state.records)).toEqual(["valid-snoozed"]);
    expect(state.records["valid-snoozed"]).toEqual({ snoozedUntil: NOW + DAY, activityAt: NOW });
  });
});

describe("two writers over one storage", () => {
  it("keeps records another writer added between rehydrate and commit", () => {
    const storage = new FakeStorage();
    const a = createSnoozeStore(storage).create();
    const b = createSnoozeStore(storage).create();

    a.actions.snooze("a", NOW + DAY, NOW);
    expect(persisted(storage)).toEqual({
      records: { a: { snoozedUntil: NOW + DAY, activityAt: NOW } },
    });

    b.actions.snooze("b", NOW + 2 * DAY, NOW);

    expect(persisted(storage)).toEqual({
      records: {
        a: { snoozedUntil: NOW + DAY, activityAt: NOW },
        b: { snoozedUntil: NOW + 2 * DAY, activityAt: NOW },
      },
    });
    expect(createSnoozeStore(storage).create().getSnapshot()).toEqual({
      records: {
        a: { snoozedUntil: NOW + DAY, activityAt: NOW },
        b: { snoozedUntil: NOW + 2 * DAY, activityAt: NOW },
      },
    });
    expect(b.getSnapshot().records["b"]).toEqual({ snoozedUntil: NOW + 2 * DAY, activityAt: NOW });
  });

  it("keeps a deletion when another writer added its own record afterwards", () => {
    const storage = new FakeStorage();
    const a = createSnoozeStore(storage).create();
    a.actions.snooze("a", NOW + DAY, NOW);
    const b = createSnoozeStore(storage).create();
    b.actions.snooze("b", NOW + 2 * DAY, NOW);
    expect(persisted(storage)).toEqual({
      records: {
        a: { snoozedUntil: NOW + DAY, activityAt: NOW },
        b: { snoozedUntil: NOW + 2 * DAY, activityAt: NOW },
      },
    });

    a.actions.unsnooze("a");

    expect(persisted(storage)).toEqual({
      records: { b: { snoozedUntil: NOW + 2 * DAY, activityAt: NOW } },
    });
    expect(createSnoozeStore(storage).create().getSnapshot()).toEqual({
      records: { b: { snoozedUntil: NOW + 2 * DAY, activityAt: NOW } },
    });
  });
});

describe("persistence failures", () => {
  it("swallows a storage that throws on write and still notifies subscribers", () => {
    const storage = new FakeStorage();
    storage.failWrites = true;
    const instance = createSnoozeStore(storage).create();
    let notifications = 0;
    instance.subscribe(() => {
      notifications += 1;
    });

    expect(() => {
      instance.actions.snooze("s1", NOW + DAY, NOW);
    }).not.toThrow();

    expect(notifications).toBe(1);
    expect(instance.getSnapshot().records["s1"]).toEqual({
      snoozedUntil: NOW + DAY,
      activityAt: NOW,
    });
    expect(storage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("keeps every record written while storage refused the write", () => {
    const storage = new FakeStorage();
    storage.failWrites = true;
    const instance = createSnoozeStore(storage).create();

    instance.actions.snooze("s1", NOW + DAY, NOW);
    instance.actions.snooze("s2", NOW + 2 * DAY, NOW);

    expect(Object.keys(instance.getSnapshot().records).sort()).toEqual(["s1", "s2"]);
  });

  it("keeps the live records when the stored payload becomes unreadable, then repairs it", () => {
    const storage = new FakeStorage();
    const instance = createSnoozeStore(storage).create();
    instance.actions.snooze("s1", NOW + DAY, NOW);
    storage.entries.set(STORAGE_KEY, "{ not json");

    instance.actions.snooze("s2", NOW + 2 * DAY, NOW);

    expect(Object.keys(instance.getSnapshot().records).sort()).toEqual(["s1", "s2"]);
    expect(persisted(storage)).toEqual({
      records: {
        s1: { snoozedUntil: NOW + DAY, activityAt: NOW },
        s2: { snoozedUntil: NOW + 2 * DAY, activityAt: NOW },
      },
    });
  });

  it("does not resurrect another writer's deletion after its own failed write", () => {
    const storage = new FakeStorage();
    const a = createSnoozeStore(storage).create();
    a.actions.snooze("x", NOW + DAY, NOW);
    const b = createSnoozeStore(storage).create();
    storage.failWrites = true;
    a.actions.snooze("y", NOW + 2 * DAY, NOW);
    storage.failWrites = false;
    b.actions.unsnooze("x");

    a.actions.snooze("z", NOW + 3 * DAY, NOW);

    expect(persisted(storage)).toEqual({
      records: {
        y: { snoozedUntil: NOW + 2 * DAY, activityAt: NOW },
        z: { snoozedUntil: NOW + 3 * DAY, activityAt: NOW },
      },
    });
  });

  it("keeps a foreign newer record when a local deletion never reached storage", () => {
    const storage = new FakeStorage();
    const a = createSnoozeStore(storage).create();
    a.actions.snooze("x", NOW + DAY, NOW);
    const b = createSnoozeStore(storage).create();
    storage.failWrites = true;
    a.actions.unsnooze("x");
    storage.failWrites = false;
    b.actions.snooze("x", NOW + 9 * DAY, NOW);

    a.actions.snooze("z", NOW + 3 * DAY, NOW);

    expect(persisted(storage)).toEqual({
      records: {
        x: { snoozedUntil: NOW + 9 * DAY, activityAt: NOW },
        z: { snoozedUntil: NOW + 3 * DAY, activityAt: NOW },
      },
    });
  });

  it("clearPersisted removes the key", () => {
    const storage = new FakeStorage();
    const instance = createSnoozeStore(storage).create();
    instance.actions.snooze("s1", NOW + DAY, NOW);
    expect(storage.getItem(STORAGE_KEY)).not.toBeNull();

    instance.clearPersisted();

    expect(storage.getItem(STORAGE_KEY)).toBeNull();
    expect(createSnoozeStore(storage).create().getSnapshot()).toEqual({ records: {} });
  });
});

describe("the framework seat handle", () => {
  it("exposes the persist key and a fresh empty init state per call", () => {
    const handle = createSnoozeStore(new FakeStorage());

    expect(handle.spec.persist).toBe(STORAGE_KEY);

    const first = handle.spec.init();
    const second = handle.spec.init();
    expect(first).toEqual({ records: {} });
    expect(second).toEqual({ records: {} });
    expect(first).not.toBe(second);
  });
});

describe("defaultStorage", () => {
  it("prefers the viewer window localStorage when one is available", () => {
    const viewer = new FakeStorage();
    vi.stubGlobal("window", { localStorage: viewer });
    vi.stubGlobal("localStorage", viewer);

    try {
      expect(defaultStorage()).toBe(viewer);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("falls back to working in-memory storage when the viewer exposes none", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("localStorage", undefined);

    try {
      const storage = defaultStorage();

      expect(storage.getItem("missing")).toBeNull();
      storage.setItem("probe", "value");
      expect(storage.getItem("probe")).toBe("value");
      storage.removeItem("probe");
      expect(storage.getItem("probe")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("stale record pruning and cross-tab sync", () => {
  it("prunes records expired past 30 days and records superseded by newer session activity on hydration and commit", () => {
    const expiredOld = NOW - DEFAULT_MAX_EXPIRED_AGE_MS - 1_000;
    const expiredRecent = NOW - 5 * DAY;
    const seed = JSON.stringify({
      records: {
        "too-old": { snoozedUntil: expiredOld, activityAt: expiredOld - HOUR },
        "recent-due": { snoozedUntil: expiredRecent, activityAt: NOW - 10 * DAY },
        superseded: { snoozedUntil: NOW + DAY, activityAt: NOW - HOUR },
        active: { snoozedUntil: NOW + DAY, activityAt: NOW },
      },
    });
    const storage = new FakeStorage({ [STORAGE_KEY]: seed });
    let sessions: Record<string, { updatedAt: number }> = {
      "recent-due": { updatedAt: NOW - 10 * DAY },
      superseded: { updatedAt: NOW }, // updatedAt > activityAt -> stale!
      active: { updatedAt: NOW },
    };

    const store = createSnoozeStore(storage, {
      getSessionList: () => sessions,
    }).create();

    // Hydration pruned `too-old` (>30d past due) and `superseded` (updatedAt > activityAt)
    // and compacted storage immediately.
    expect(Object.keys(store.getSnapshot().records).sort()).toEqual(["active", "recent-due"]);
    expect(
      Object.keys((persisted(storage) as { records: Record<string, unknown> }).records).sort(),
    ).toEqual(["active", "recent-due"]);

    // Later activity on `active` is pruned via `prune()` and persisted.
    sessions = {
      ...sessions,
      active: { updatedAt: NOW + 1_000 },
    };
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    store.prune();
    expect(notified).toBe(1);
    expect(Object.keys(store.getSnapshot().records)).toEqual(["recent-due"]);
    expect(
      Object.keys((persisted(storage) as { records: Record<string, unknown> }).records),
    ).toEqual(["recent-due"]);

    // A second prune() with no further stale records is a silent no-op (no write, no notify).
    const writesBefore = storage.setCalls.length;
    store.prune();
    expect(notified).toBe(1);
    expect(storage.setCalls.length).toBe(writesBefore);
  });

  it("synchronizes open tabs via storage events inside an effect-scoped disposer", () => {
    const storage = new FakeStorage();
    const listeners = new Set<(event: StorageEventLike) => void>();
    const eventTarget: StorageEventTargetLike = {
      addEventListener: (_type, fn) => {
        listeners.add(fn);
      },
      removeEventListener: (_type, fn) => {
        listeners.delete(fn);
      },
    };

    const tabA = createSnoozeStore(storage, { storageEvents: eventTarget }).create();
    const tabB = createSnoozeStore(storage, { storageEvents: eventTarget }).create();
    const disposeSyncA = tabA.connectStorageSync();

    let tabANotifications = 0;
    tabA.subscribe(() => {
      tabANotifications += 1;
    });

    // Tab B writes to shared storage, then browser fires a `storage` event in Tab A.
    tabB.actions.snooze("from-b", NOW + DAY, NOW);
    // Unrelated key event is ignored.
    for (const fn of listeners) fn({ key: "unrelated:key", storageArea: storage });
    expect(tabANotifications).toBe(0);
    expect(tabA.getSnapshot().records["from-b"]).toBeUndefined();

    // Matching persistKey updates Tab A's snapshot and notifies subscribers.
    for (const fn of listeners) fn({ key: STORAGE_KEY, storageArea: storage });
    expect(tabANotifications).toBe(1);
    expect(tabA.getSnapshot().records["from-b"]).toEqual({
      snoozedUntil: NOW + DAY,
      activityAt: NOW,
    });

    // Disposing removes the storage event listener cleanly.
    disposeSyncA();
    expect(listeners.size).toBe(0);
    tabB.actions.unsnooze("from-b");
    for (const fn of listeners) fn({ key: STORAGE_KEY, storageArea: storage });
    expect(tabANotifications).toBe(1);
  });

  it("unsnooze checks and merges against current storage even when local snapshot is stale", () => {
    const storage = new FakeStorage();
    const tabA = createSnoozeStore(storage, { storageEvents: null }).create();
    const tabB = createSnoozeStore(storage, { storageEvents: null }).create();

    // Tab B snoozes `s-other`; Tab A's local snapshot has never seen it.
    tabB.actions.snooze("s-other", NOW + DAY, NOW);
    tabB.actions.snooze("s-keep", NOW + 2 * DAY, NOW);
    expect(tabA.getSnapshot().records["s-other"]).toBeUndefined();

    let notifiedA = 0;
    tabA.subscribe(() => {
      notifiedA += 1;
    });

    // Calling unsnooze("s-other") on stale Tab A still deletes it from storage while preserving "s-keep".
    tabA.actions.unsnooze("s-other");
    expect(notifiedA).toBe(1);
    expect(persisted(storage)).toEqual({
      records: { "s-keep": { snoozedUntil: NOW + 2 * DAY, activityAt: NOW } },
    });
    expect(tabA.getSnapshot().records).toEqual({
      "s-keep": { snoozedUntil: NOW + 2 * DAY, activityAt: NOW },
    });
  });
});
