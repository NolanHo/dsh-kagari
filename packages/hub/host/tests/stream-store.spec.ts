/**
 * The browser mirror: the fetch/stream fold that must not lose a change, the
 * two derived unread facts, and the notice queue a `notify: "push"` entry
 * produces. Everything here is what the sidebar badge and the overlay read, so
 * a regression is visible to the human, not just to the panel.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  API_PREFIX,
  HubClientStore,
  countUnread,
  mergeSnapshot,
  noticeOf,
  type HubItem,
} from "../src/client/stream.ts";

function item(overrides: Partial<HubItem> = {}): HubItem {
  return {
    id: "i1",
    seq: 1,
    kind: "note",
    source: "probe",
    title: "one",
    severity: "info",
    notify: "badge",
    status: "unread",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("countUnread", () => {
  it("counts unread entries, and only entries that asked to be noticed", () => {
    const items = [
      item({ id: "a" }),
      item({ id: "b", notify: "none" }),
      item({ id: "c", status: "read" }),
      item({ id: "d", notify: "push", status: "unread" }),
    ];
    expect(countUnread(items)).toEqual({ unread: 3, alerting: 2 });
  });
});

describe("mergeSnapshot", () => {
  const live = (rows: HubItem[]): Map<string, HubItem> => new Map(rows.map((row) => [row.id, row]));

  it("replaces an entry the fetch knows better", () => {
    const merged = mergeSnapshot(
      live([item({ id: "a", updatedAt: 1 })]),
      [item({ id: "a", updatedAt: 5 })],
      100,
    );
    expect(merged.get("a")?.updatedAt).toBe(5);
  });

  it("keeps the live copy when the stream is newer than the fetch", () => {
    const merged = mergeSnapshot(
      live([item({ id: "a", updatedAt: 9 })]),
      [item({ id: "a", updatedAt: 2 })],
      100,
    );
    expect(merged.get("a")?.updatedAt).toBe(9);
  });

  it("drops an entry the host no longer lists, when it was already old", () => {
    const merged = mergeSnapshot(live([item({ id: "a", updatedAt: 5 })]), [], 100);
    expect(merged.has("a")).toBe(false);
  });

  it("keeps an entry that arrived while the request was in flight", () => {
    const merged = mergeSnapshot(live([item({ id: "a", updatedAt: 150 })]), [], 100);
    expect(merged.get("a")?.updatedAt).toBe(150);
  });
});

describe("noticeOf", () => {
  it("builds a notice for an unread push entry, carrying its link", () => {
    const notice = noticeOf(
      item({ id: "a", notify: "push", link: { sessionId: "s1", url: "https://x" } }),
      42,
    );
    expect(notice).toEqual({
      id: "a",
      title: "one",
      severity: "info",
      sessionId: "s1",
      url: "https://x",
      at: 42,
    });
  });

  it("stays quiet for badge-only and for an entry that is no longer unread", () => {
    expect(noticeOf(item({ notify: "badge" }), 1)).toBeUndefined();
    expect(noticeOf(item({ notify: "none" }), 1)).toBeUndefined();
    expect(noticeOf(item({ notify: "push", status: "read" }), 1)).toBeUndefined();
  });
});

/** One fake stream the test can emit on, standing in for `EventSource`. */
class FakeStream {
  static last: FakeStream | undefined;
  readonly #listeners = new Map<string, Array<(event: Event) => void>>();
  readonly readyState = 1;

  constructor(readonly url: string) {
    FakeStream.last = this;
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    const bucket = this.#listeners.get(type) ?? [];
    bucket.push(listener);
    this.#listeners.set(type, bucket);
  }

  close(): void {}

  emit(type: string, data?: unknown): void {
    const event =
      data === undefined ? new Event(type) : new MessageEvent(type, { data: JSON.stringify(data) });
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }
}

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

describe("HubClientStore", () => {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.EventSource = FakeStream as unknown as typeof EventSource;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      const value = url.includes("/mark") ? { updated: 1 } : { items: [] };
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, value }),
      } as unknown as Response;
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
  });

  function connected(): { store: HubClientStore; stream: FakeStream } {
    const store = new HubClientStore();
    store.connect();
    const stream = FakeStream.last;
    if (stream === undefined) throw new Error("connect() did not open a stream");
    return { store, stream };
  }

  it("asks the host for archived entries on both surfaces", () => {
    const { store, stream } = connected();
    expect(API_PREFIX).toBe("plugins/dsh-hub/api");
    expect(stream.url.startsWith("plugins/dsh-hub/api/stream")).toBe(true);
    expect(stream.url).toContain("includeArchived=1");
    store.dispose();
  });

  it("keeps an archived entry a reload fetches, so the archived tab survives", async () => {
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, value: { items: [item({ id: "z", status: "archived" })] } }),
    })) as unknown as typeof fetch;
    const store = new HubClientStore();
    await store.refresh();
    const snapshot = store.getSnapshot();
    expect(snapshot.items.map((row) => row.id)).toEqual(["z"]);
    expect(snapshot.unread).toBe(0);
    store.dispose();
  });

  it("does not drag an entry back to a status a newer frame already replaced", async () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [item({ id: "a", status: "unread", updatedAt: 5 })] });

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    globalThis.fetch = (async () => {
      await gate;
      return { ok: true, status: 200, json: async () => ({ ok: true, value: { updated: 1 } }) };
    }) as unknown as typeof fetch;

    const pending = store.mark(["a"], "read");
    // Another browser moved the entry while our request was in flight.
    stream.emit("update", item({ id: "a", status: "archived", updatedAt: Date.now() + 1_000 }));
    release();
    await pending;

    expect(store.getSnapshot().items.find((row) => row.id === "a")?.status).toBe("archived");
    store.dispose();
  });

  it("queues a notice for a pushed entry and drops it on dismiss", () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [] });
    stream.emit("item", item({ id: "a", notify: "push", title: "记账完成" }));

    let snapshot = store.getSnapshot();
    expect(snapshot.notices.map((notice) => notice.title)).toEqual(["记账完成"]);
    expect(snapshot.alerting).toBe(1);

    store.dismiss("a");
    snapshot = store.getSnapshot();
    expect(snapshot.notices).toHaveLength(0);
    store.dispose();
  });

  it("holds at most four notices, newest first", () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [] });
    for (let index = 0; index < 6; index += 1)
      stream.emit(
        "item",
        item({ id: `n${String(index)}`, notify: "push", title: `t${String(index)}` }),
      );

    const notices = store.getSnapshot().notices;
    expect(notices).toHaveLength(4);
    expect(notices.map((notice) => notice.title)).toEqual(["t5", "t4", "t3", "t2"]);
    store.dispose();
  });

  it("does not notify for a badge-only entry, but still counts it", () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [] });
    stream.emit("item", item({ id: "a", notify: "badge" }));

    const snapshot = store.getSnapshot();
    expect(snapshot.notices).toHaveLength(0);
    expect(snapshot.alerting).toBe(1);
    store.dispose();
  });

  it("notifies again when a producer upserts the same entry", () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [] });
    stream.emit("item", item({ id: "a", notify: "push", title: "第一次跑完" }));
    stream.emit("update", item({ id: "a", notify: "push", title: "又跑完了", updatedAt: 9 }));

    const notices = store.getSnapshot().notices;
    expect(notices).toHaveLength(1);
    expect(notices[0]?.title).toBe("又跑完了");
    store.dispose();
  });

  it("stays quiet when the change is a status flip", () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [] });
    stream.emit("update", item({ id: "a", notify: "push", status: "read" }));
    expect(store.getSnapshot().notices).toHaveLength(0);
    store.dispose();
  });

  it("reports the badge count from the snapshot and the update frames", () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [item({ id: "a" }), item({ id: "b", seq: 2 })] });
    expect(store.getSnapshot().alerting).toBe(2);
    stream.emit("update", item({ id: "a", status: "read" }));
    expect(store.getSnapshot().alerting).toBe(1);
    stream.emit("removed", { id: "b" });
    expect(store.getSnapshot().alerting).toBe(0);
    store.dispose();
  });

  it("does not let an in-flight mark roll back what a reload just read", async () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [item({ id: "a", status: "unread" })] });

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url.includes("/mark")) {
        await gate;
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { updated: 1 } }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          value: { items: [item({ id: "a", status: "archived", updatedAt: Date.now() })] },
        }),
      };
    }) as unknown as typeof fetch;

    const pending = store.mark(["a"], "read");
    await store.refresh();
    release();
    await pending;

    expect(store.getSnapshot().items.find((row) => row.id === "a")?.status).toBe("archived");
    store.dispose();
  });

  it("does not let an in-flight mark override a reconnect snapshot", async () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [item({ id: "a", status: "unread" })] });

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    globalThis.fetch = (async () => {
      await gate;
      return { ok: true, status: 200, json: async () => ({ ok: true, value: { updated: 1 } }) };
    }) as unknown as typeof fetch;

    const pending = store.mark(["a"], "read");
    stream.emit("snapshot", { items: [item({ id: "a", status: "archived" })] });
    release();
    await pending;

    expect(store.getSnapshot().items.find((row) => row.id === "a")?.status).toBe("archived");
    store.dispose();
  });

  it("shows a successful mark even when the host clock is ahead of the browser", async () => {
    const { store, stream } = connected();
    // The host stamps `updatedAt`; a clock a minute ahead is normal enough and
    // must not make the browser swallow its own successful mark.
    stream.emit("snapshot", {
      items: [item({ id: "a", status: "unread", updatedAt: Date.now() + 60_000 })],
    });
    await store.mark(["a"], "read");
    expect(store.getSnapshot().items.find((row) => row.id === "a")?.status).toBe("read");
    store.dispose();
  });

  it("settles an entry that arrives while the first ack is still in flight", async () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [item({ id: "a", link: { sessionId: "s1" } })] });

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let marks = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (requestUrl(input).includes("/mark")) {
        marks += 1;
        await gate;
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { updated: 1 } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: { items: [] } }) };
    }) as unknown as typeof fetch;

    const first = store.ackSession("s1");
    // A Session in view gains another entry while the first request is out.
    stream.emit("item", item({ id: "b", link: { sessionId: "s1" }, updatedAt: Date.now() + 5 }));
    const second = store.ackSession("s1");
    release();
    await Promise.all([first, second]);

    const statuses = store
      .getSnapshot()
      .items.filter((row) => row.link?.sessionId === "s1")
      .map((row) => row.status);
    expect(statuses).toEqual(["read", "read"]);
    // One or two requests are both correct (the queued turn may see the entry
    // that arrived before it read the mirror); losing it is not.
    expect(marks).toBeGreaterThanOrEqual(1);
    store.dispose();
  });

  it("posts one request when two surfaces settle the same Session at once", async () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [item({ id: "a", link: { sessionId: "s1" } })] });

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let marks = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (requestUrl(input).includes("/mark")) {
        marks += 1;
        await gate;
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { updated: 1 } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: { items: [] } }) };
    }) as unknown as typeof fetch;

    const watcher = store.ackSession("s1");
    const gateCall = store.ackSession("s1");
    release();
    await Promise.all([watcher, gateCall]);

    expect(store.getSnapshot().items[0]?.status).toBe("read");
    expect(marks).toBe(1);
    store.dispose();
  });

  it("settles a Session's entry and drops its notice when the Session is read", async () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [] });
    stream.emit("item", item({ id: "a", notify: "push", link: { sessionId: "s1" } }));
    expect(store.getSnapshot().notices).toHaveLength(1);

    await store.ackSession("s1");

    const snapshot = store.getSnapshot();
    expect(snapshot.items.find((row) => row.id === "a")?.status).toBe("read");
    expect(snapshot.notices).toHaveLength(0);
    expect(snapshot.alerting).toBe(0);
    store.dispose();
  });

  it("keeps the last durable state when the stream reports an error", () => {
    const { store, stream } = connected();
    stream.emit("snapshot", { items: [item({ id: "a" })] });
    stream.emit("error");
    const snapshot = store.getSnapshot();
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.connected).toBe(false);
    store.dispose();
  });

  it("keeps connected true when a mark request fails while SSE stays open", async () => {
    const { store, stream } = connected();
    await Promise.resolve();
    await Promise.resolve();
    stream.emit("snapshot", { items: [item({ id: "a" })] });
    globalThis.fetch = (async () => ({
      ok: false,
      status: 500,
      json: async () => ({ ok: false }),
    })) as unknown as typeof fetch;

    await store.mark(["a"], "read");
    const snapshot = store.getSnapshot();
    expect(snapshot.connected).toBe(true);
    expect(snapshot.error).toContain("HTTP 500");
    store.dispose();
  });

  it("surfaces HTTP error instead of JSON parse failure when refresh is non-OK", async () => {
    const { store } = connected();
    await Promise.resolve();
    await Promise.resolve();
    globalThis.fetch = (async () => ({
      ok: false,
      status: 502,
      json: async () => {
        throw new SyntaxError("Unexpected token <");
      },
    })) as unknown as typeof fetch;

    const items = await store.refresh();
    expect(items).toEqual([]);
    expect(store.getSnapshot().error).toContain("HTTP 502");
    store.dispose();
  });
});
