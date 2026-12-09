/**
 * Retention over time: the per-kind cap and the age sweep must also retire the
 * idempotency receipt they invalidate, and the sweep must run the same way on a
 * host that never restarts.
 *
 * The receipt matters because it is the dedupe key: leaving one behind for a
 * deleted entry is dead weight, and leaving thousands is a slow leak.
 */
import { describe, expect, it } from "vitest";
import { HubStore, type HubRetention } from "../src/store.ts";
import type { HubDomainHandle } from "../src/domain.ts";
import { failingReceiptDeletes, flakyReceiptDeletes, memoryDomain } from "./helpers.ts";

const NO_AGE: HubRetention = { maxPerKind: 0, maxAgeDays: 0 };

async function open(
  retention: HubRetention,
  now?: () => number,
): Promise<{ domain: HubDomainHandle; store: HubStore }> {
  const domain = memoryDomain();
  const store = await HubStore.open(domain, now === undefined ? { retention } : { retention, now });
  return { domain, store };
}

/** Receipt keys still stored, as `source/externalId`. */
function receipts(domain: HubDomainHandle): string[] {
  return [...domain.table<{ id: string }>("receipts").keys()].map((key) =>
    key.replace("\u0000", "/"),
  );
}

describe("per-kind retention", () => {
  it("drops the oldest entry of the kind and its receipt", async () => {
    const { domain, store } = await open({ maxPerKind: 2, maxAgeDays: 0 });
    const first = await store.ingest({
      kind: "note",
      source: "probe",
      externalId: "ea",
      title: "a",
    });
    await store.ingest({ kind: "note", source: "probe", externalId: "eb", title: "b" });
    await store.ingest({ kind: "note", source: "probe", externalId: "ec", title: "c" });

    expect(store.list({ kind: "note" }).map((item) => item.title)).toEqual(["c", "b"]);
    expect(receipts(domain).sort()).toEqual(["probe/eb", "probe/ec"]);

    // The pruned identity is deliverable again: no receipt absorbs it.
    const again = await store.ingest({
      kind: "note",
      source: "probe",
      externalId: "ea",
      title: "a again",
    });
    expect(again.deduped).toBe(false);
    expect(again.item.id).not.toBe(first.item.id);
  });

  it("re-checks the cap when an upsert moves an entry to another kind", async () => {
    const { domain, store } = await open({ maxPerKind: 1, maxAgeDays: 0 });
    await store.ingest({ kind: "note", source: "probe", externalId: "ea", title: "a" });
    await store.ingest({ kind: "other", source: "probe", externalId: "eb", title: "b" });

    const moved = await store.ingest({
      kind: "note",
      source: "probe",
      externalId: "eb",
      title: "b",
      upsert: true,
    });
    expect(moved.deduped).toBe(true);
    expect(store.list({ kind: "note" }).map((item) => item.title)).toEqual(["b"]);
    // The displaced entry took its receipt with it.
    expect(receipts(domain)).toEqual(["probe/eb"]);
  });
});

describe("age sweep", () => {
  it("drops an expired non-unread entry and its receipt", async () => {
    let clock = 1_000;
    const { domain, store } = await open({ maxPerKind: 0, maxAgeDays: 1 }, () => clock);
    const { item } = await store.ingest({
      kind: "note",
      source: "probe",
      externalId: "old",
      title: "old",
    });
    await store.mark([item.id], "read");
    await expect(store.sweep()).resolves.toBe(0);

    clock += 2 * 24 * 60 * 60 * 1000;
    await expect(store.sweep()).resolves.toBe(1);
    expect(store.list({ includeArchived: true })).toHaveLength(0);
    expect(receipts(domain)).toHaveLength(0);
  });

  it("keeps an unread entry past the window", async () => {
    let clock = 1_000;
    const { store } = await open({ maxPerKind: 0, maxAgeDays: 1 }, () => clock);
    await store.ingest({ kind: "note", source: "probe", title: "unread" });
    clock += 30 * 24 * 60 * 60 * 1000;
    await expect(store.sweep()).resolves.toBe(0);
    expect(store.list()).toHaveLength(1);
  });

  it("drops orphan receipts even with age retention switched off", async () => {
    const { domain, store } = await open(NO_AGE);
    await domain
      .table<{ id: string; firstSeenAt: number }>("receipts")
      .put("probe\u0000ghost", { id: "missing", firstSeenAt: 1 });

    await expect(store.sweep()).resolves.toBe(0);
    expect(receipts(domain)).toHaveLength(0);
  });

  it("announces a removal even when the receipt cleanup fails", async () => {
    let clock = 1_000;
    const store = await HubStore.open(failingReceiptDeletes(), {
      retention: { maxPerKind: 0, maxAgeDays: 1 },
      now: () => clock,
    });
    const { item } = await store.ingest({
      kind: "note",
      source: "probe",
      externalId: "doomed",
      title: "doomed",
    });
    await store.mark([item.id], "read");

    const removed: string[] = [];
    store.subscribe((change) => {
      if (change.type === "removed") removed.push(change.id);
    });

    clock += 2 * 24 * 60 * 60 * 1000;
    await expect(store.sweep()).resolves.toBe(1);
    // The entry is gone from the host, so the browser has to be told — a
    // receipt that refuses to be deleted is a later sweep's problem.
    expect(removed).toEqual([item.id]);
  });

  it("cleans the orphan receipt once the storage recovers", async () => {
    let clock = 1_000;
    const domain = flakyReceiptDeletes(1);
    const store = await HubStore.open(domain, {
      retention: { maxPerKind: 0, maxAgeDays: 1 },
      now: () => clock,
    });
    const { item } = await store.ingest({
      kind: "note",
      source: "probe",
      externalId: "flaky",
      title: "flaky",
    });
    await store.mark([item.id], "read");

    clock += 2 * 24 * 60 * 60 * 1000;
    // The first cleanup fails and is swallowed; the entry is still gone.
    await expect(store.sweep()).resolves.toBe(1);
    expect(receipts(domain)).toHaveLength(1);

    // The next sweep collects the orphan the failure left behind.
    await expect(store.sweep()).resolves.toBe(0);
    expect(receipts(domain)).toHaveLength(0);
  });

  it("enforces global maxTotal across kinds and ages out very old unread entries", async () => {
    let clock = 1_000;
    const { domain, store } = await open(
      { maxPerKind: 0, maxAgeDays: 1, maxTotal: 3, maxUnreadAgeDays: 60 },
      () => clock,
    );
    await store.ingest({ kind: "k1", source: "s", externalId: "e1", title: "one" });
    await store.ingest({ kind: "k2", source: "s", externalId: "e2", title: "two" });
    await store.ingest({ kind: "k3", source: "s", externalId: "e3", title: "three" });
    await store.ingest({ kind: "k4", source: "s", externalId: "e4", title: "four" });

    expect(store.size()).toBe(3);
    expect(store.list().map((item) => item.title)).toEqual(["four", "three", "two"]);
    expect(receipts(domain).sort()).toEqual(["s/e2", "s/e3", "s/e4"]);

    // Advance past maxUnreadAgeDays so even unread entries expire on sweep.
    clock += 61 * 24 * 60 * 60 * 1000;
    await expect(store.sweep()).resolves.toBe(3);
    expect(store.size()).toBe(0);
    expect(receipts(domain)).toHaveLength(0);
  });

  it("evicts old read items before newer unread items under maxPerKind and maxTotal", async () => {
    // 1. maxPerKind: marking an old item read must not shield it over a newer unread item.
    const perKind = await open({ maxPerKind: 2, maxAgeDays: 0 });
    const k1 = await perKind.store.ingest({ kind: "note", source: "s", title: "old-read" });
    await perKind.store.ingest({ kind: "note", source: "s", title: "mid-unread" });
    await perKind.store.mark([k1.item.id], "read");
    await perKind.store.ingest({ kind: "note", source: "s", title: "new-unread" });
    expect(perKind.store.list().map((item) => item.title)).toEqual(["new-unread", "mid-unread"]);

    // Even a newer read item is evicted before an older unread item.
    const k4 = await perKind.store.ingest({ kind: "note", source: "s", title: "newest-read" });
    // Now mid-unread was evicted because all 3 were unread when k4 landed; mark k4 read then ingest k5.
    await perKind.store.mark([k4.item.id], "read");
    await perKind.store.ingest({ kind: "note", source: "s", title: "after-read" });
    expect(perKind.store.list().map((item) => item.title)).toEqual(["after-read", "new-unread"]);

    // 2. maxTotal across kinds: marking an old item read evicts that old read item, not newer unread items.
    const total = await open({ maxPerKind: 0, maxAgeDays: 0, maxTotal: 2 });
    const t1 = await total.store.ingest({ kind: "k1", source: "s", title: "old-read-total" });
    await total.store.ingest({ kind: "k2", source: "s", title: "mid-unread-total" });
    await total.store.mark([t1.item.id], "read");
    await total.store.ingest({ kind: "k3", source: "s", title: "new-unread-total" });
    expect(total.store.list().map((item) => item.title)).toEqual([
      "new-unread-total",
      "mid-unread-total",
    ]);
  });
});
