/**
 * Store behavior: host-assigned identity, idempotency, retention, and the
 * change feed the client mirrors. Uses an in-memory domain so the test says
 * nothing about which backend serves the real entries.
 */
import { describe, expect, it } from "vitest";
import { HubStore, HubValidationError, type HubRetention } from "../src/store.ts";
import { hubLinkSchema, type HubChange } from "../src/shared.ts";
import { memoryDomain } from "./helpers.ts";

/** Open a store over a fresh in-memory domain. */
async function openStore(retention?: HubRetention): Promise<HubStore> {
  return HubStore.open(memoryDomain(), retention === undefined ? {} : { retention });
}

describe("HubStore.ingest", () => {
  it("assigns identity, sequence and timestamps the adapter cannot choose", async () => {
    const store = await openStore();
    const { item, deduped } = await store.ingest({
      kind: "stock",
      source: "probe",
      title: "prices",
    });
    expect(deduped).toBe(false);
    expect(item.id).toHaveLength(36);
    expect(item.seq).toBe(1);
    expect(item.status).toBe("unread");
    expect(item.severity).toBe("info");
    expect(item.createdAt).toBe(item.updatedAt);
  });

  it("absorbs a duplicate (source, externalId) pair and keeps the first entry", async () => {
    const store = await openStore();
    const first = await store.ingest({
      kind: "im",
      source: "lark",
      externalId: "m-1",
      title: "hello",
    });
    const second = await store.ingest({
      kind: "im",
      source: "lark",
      externalId: "m-1",
      title: "hello again",
    });
    expect(second.deduped).toBe(true);
    expect(second.item.id).toBe(first.item.id);
    expect(second.item.title).toBe("hello");
    expect(store.list()).toHaveLength(1);
  });

  it("treats entries without externalId as distinct deliveries", async () => {
    const store = await openStore();
    await store.ingest({ kind: "note", source: "probe", title: "a" });
    await store.ingest({ kind: "note", source: "probe", title: "a" });
    expect(store.list()).toHaveLength(2);
  });

  it("rejects an entry that violates the item contract", async () => {
    const store = await openStore();
    await expect(store.ingest({ kind: "", source: "probe", title: "x" })).rejects.toBeInstanceOf(
      HubValidationError,
    );
    await expect(
      store.ingest({ kind: "k", source: "probe", title: "x".repeat(201) }),
    ).rejects.toBeInstanceOf(HubValidationError);
    await expect(
      store.ingest({ kind: "k", source: "probe", title: "x", body: "y".repeat(9000) }),
    ).rejects.toBeInstanceOf(HubValidationError);
  });

  it("rejects a payload above the size bound", async () => {
    const store = await openStore();
    const payload = { blob: "x".repeat(40 * 1024) };
    await expect(
      store.ingest({ kind: "k", source: "probe", title: "big", payload }),
    ).rejects.toBeInstanceOf(HubValidationError);
  });
});

describe("HubStore.list", () => {
  it("orders newest first and hides archived entries by default", async () => {
    const store = await openStore();
    const first = await store.ingest({ kind: "k", source: "s", title: "one" });
    await store.ingest({ kind: "k", source: "s", title: "two" });
    await store.mark([first.item.id], "archived");
    const visible = store.list();
    expect(visible.map((item) => item.title)).toEqual(["two"]);
    expect(store.list({ status: "archived" }).map((item) => item.title)).toEqual(["one"]);
  });

  it("filters by kind, source and sequence floor, and honours the page size", async () => {
    const store = await openStore();
    await store.ingest({ kind: "stock", source: "eastmoney", title: "a" });
    await store.ingest({ kind: "im", source: "lark", title: "b" });
    const third = await store.ingest({ kind: "stock", source: "eastmoney", title: "c" });
    expect(store.list({ kind: "stock" })).toHaveLength(2);
    expect(store.list({ source: "lark" }).map((item) => item.title)).toEqual(["b"]);
    expect(store.list({ since: third.item.seq - 1 }).map((item) => item.title)).toEqual(["c"]);
    expect(store.list({ limit: 1 })).toHaveLength(1);
  });
});

describe("HubStore.mark", () => {
  it("moves entries and reports the number that changed", async () => {
    const store = await openStore();
    const first = await store.ingest({ kind: "k", source: "s", title: "one" });
    await expect(store.mark([first.item.id], "read")).resolves.toBe(1);
    await expect(store.mark([first.item.id], "read")).resolves.toBe(0);
    await expect(store.mark(["missing"], "done")).resolves.toBe(0);
    expect(store.list({ status: "read" })[0].updatedAt).toBeGreaterThanOrEqual(
      first.item.updatedAt,
    );
  });

  it("preserves creation seq and list order while advancing updatedSeq and newestSeq for since replay", async () => {
    const store = await openStore();
    const a = await store.ingest({
      kind: "session.completed",
      source: "dsh",
      title: "a",
      link: { sessionId: "s-replay" },
    });
    const b = await store.ingest({ kind: "note", source: "probe", title: "b" });
    const c = await store.ingest({ kind: "note", source: "probe", title: "c" });
    const afterIngestSeq = store.newestSeq;
    expect(afterIngestSeq).toBe(c.item.seq);

    // Marking an older entry `read` advances updatedSeq/newestSeq for `?since=` catch-up
    // without mutating its creation `seq` or jumping it above newer unread items.
    await store.mark([b.item.id], "read");
    expect(store.newestSeq).toBe(afterIngestSeq + 1);
    expect(store.list({ since: afterIngestSeq })).toMatchObject([
      { id: b.item.id, status: "read", seq: b.item.seq, updatedSeq: afterIngestSeq + 1 },
    ]);
    expect(store.list().map((item) => item.id)).toEqual([c.item.id, b.item.id, a.item.id]);

    const afterMarkSeq = store.newestSeq;
    await store.markBySession("s-replay");
    expect(store.newestSeq).toBe(afterMarkSeq + 1);
    expect(store.list({ since: afterMarkSeq })).toMatchObject([
      { id: a.item.id, status: "read", seq: a.item.seq, updatedSeq: afterMarkSeq + 1 },
    ]);
    expect(store.list().map((item) => item.id)).toEqual([c.item.id, b.item.id, a.item.id]);
  });

  it("falls back to seq for since filtering on legacy stored rows without updatedSeq", async () => {
    const domain = memoryDomain();
    await domain.table("entries").put("legacy-1", {
      id: "legacy-1",
      seq: 5,
      kind: "note",
      source: "probe",
      title: "legacy",
      severity: "info",
      notify: "badge",
      status: "unread",
      createdAt: 1,
      updatedAt: 1,
    });
    await domain.table("meta").put("state", { newestSeq: 5 });
    const store = await HubStore.open(domain);
    expect(store.list({ since: 4 }).map((item) => item.id)).toEqual(["legacy-1"]);
    expect(store.list({ since: 5 })).toEqual([]);
  });

  it("rejects mutations after close()", async () => {
    const store = await openStore();
    await store.close();
    await expect(store.ingest({ kind: "note", source: "probe", title: "late" })).rejects.toThrow(
      /closed/,
    );
    await expect(store.mark(["x"], "read")).rejects.toThrow(/closed/);
    await expect(store.markBySession("s1")).rejects.toThrow(/closed/);
    await expect(store.sweep()).rejects.toThrow(/closed/);
  });
});

describe("HubStore upsert", () => {
  it("refreshes one entry per identity instead of stacking another", async () => {
    const store = await openStore();
    const first = await store.ingest({
      kind: "session.completed",
      source: "dsh",
      externalId: "s1",
      title: "one",
    });
    const second = await store.ingest({
      kind: "session.error",
      source: "dsh",
      externalId: "s1",
      title: "two",
      severity: "error",
      upsert: true,
    });
    expect(second.deduped).toBe(true);
    expect(second.item.id).toBe(first.item.id);
    expect(second.item.title).toBe("two");
    expect(second.item.kind).toBe("session.error");
    expect(second.item.seq).toBeGreaterThan(first.item.seq);
    expect(second.item.createdAt).toBe(first.item.createdAt);
    expect(second.item.status).toBe("unread");
    expect(store.list()).toHaveLength(1);
  });

  it("returns a read entry to unread when it is refreshed", async () => {
    const store = await openStore();
    const first = await store.ingest({ kind: "k", source: "s", externalId: "x", title: "one" });
    await store.mark([first.item.id], "read");
    const again = await store.ingest({
      kind: "k",
      source: "s",
      externalId: "x",
      title: "two",
      upsert: true,
    });
    expect(again.item.status).toBe("unread");
    expect(store.list({ status: "unread" })).toHaveLength(1);
  });
});

describe("HubStore.getMany", () => {
  it("returns existing entries in the order asked and skips unknown ids", async () => {
    const store = await openStore();
    const first = await store.ingest({ kind: "k", source: "s", title: "one" });
    const second = await store.ingest({ kind: "k", source: "s", title: "two" });
    const found = store.getMany([second.item.id, "missing", first.item.id]);
    expect(found.map((item) => item.title)).toEqual(["two", "one"]);
  });
});

describe("HubStore.markBySession", () => {
  it("settles only the unread entries linked to that Session", async () => {
    const store = await openStore();
    const linked = await store.ingest({
      kind: "session.completed",
      source: "dsh",
      title: "done",
      link: { sessionId: "s1" },
    });
    const alreadyRead = await store.ingest({
      kind: "session.completed",
      source: "dsh",
      title: "old",
      link: { sessionId: "s1" },
    });
    await store.mark([alreadyRead.item.id], "read");
    const other = await store.ingest({
      kind: "session.completed",
      source: "dsh",
      title: "other",
      link: { sessionId: "s2" },
    });
    const unlinked = await store.ingest({ kind: "stock", source: "probe", title: "quote" });

    await expect(store.markBySession("s1")).resolves.toBe(1);
    expect(store.list({ status: "read" }).map((item) => item.id)).toContain(linked.item.id);
    expect(store.list({ status: "unread" }).map((item) => item.id)).toEqual(
      expect.arrayContaining([other.item.id, unlinked.item.id]),
    );
  });

  it("answers zero when the Session has nothing pending", async () => {
    const store = await openStore();
    await expect(store.markBySession("nobody")).resolves.toBe(0);
  });
});

describe("HubStore retention", () => {
  it("keeps at most maxPerKind entries of one kind, dropping the oldest", async () => {
    const store = await openStore({ maxPerKind: 3, maxAgeDays: 0 });
    for (let index = 0; index < 5; index += 1) {
      await store.ingest({ kind: "stock", source: "probe", title: `entry-${index}` });
    }
    const titles = store.list().map((item) => item.title);
    expect(titles).toEqual(["entry-4", "entry-3", "entry-2"]);
  });

  it("leaves other kinds alone when pruning one kind", async () => {
    const store = await openStore({ maxPerKind: 1, maxAgeDays: 0 });
    await store.ingest({ kind: "stock", source: "probe", title: "a" });
    await store.ingest({ kind: "stock", source: "probe", title: "b" });
    await store.ingest({ kind: "im", source: "lark", title: "c" });
    expect(
      store
        .list()
        .map((item) => item.title)
        .sort(),
    ).toEqual(["b", "c"]);
  });
});

describe("HubStore change feed", () => {
  it("emits item, update and removed in write order", async () => {
    const store = await openStore({ maxPerKind: 1, maxAgeDays: 0 });
    const seen: HubChange[] = [];
    const off = store.subscribe((change) => {
      seen.push(change);
    });
    const first = await store.ingest({ kind: "k", source: "s", title: "one" });
    await store.mark([first.item.id], "read");
    await store.ingest({ kind: "k", source: "s", title: "two" });
    off();
    expect(seen.map((change) => change.type)).toEqual(["item", "update", "item", "removed"]);
  });

  it("survives a subscriber that throws", async () => {
    const store = await openStore();
    store.subscribe(() => {
      throw new Error("boom");
    });
    await expect(store.ingest({ kind: "k", source: "s", title: "one" })).resolves.toBeDefined();
    expect(store.list()).toHaveLength(1);
  });
});

describe("hubLinkSchema", () => {
  it("accepts http/https URLs and rejects javascript:/data: schemes", () => {
    expect(hubLinkSchema.safeParse({ url: "https://example.com/a" }).success).toBe(true);
    expect(hubLinkSchema.safeParse({ url: "http://127.0.0.1:3080" }).success).toBe(true);
    expect(hubLinkSchema.safeParse({ url: "javascript:alert(1)" }).success).toBe(false);
    expect(hubLinkSchema.safeParse({ url: "data:text/html,hi" }).success).toBe(false);
  });
});
