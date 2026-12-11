/**
 * The HTTP surface: the fence, the bearer token on ingest, the query filters,
 * the error envelope, and the SSE stream (snapshot first, bounded backlog).
 *
 * Every test drives the real handler over a real store on an in-memory domain,
 * with node's request/response faces faked — the contract under test is the
 * route, not the storage backend.
 */
import { describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { API_PREFIX, createHubAuthRule, createHubHandler } from "../src/routes.ts";
import { HubStore } from "../src/store.ts";
import { fakeRequest, fakeResponse, memoryDomain } from "./helpers.ts";

const TOKEN = "verify-token-local";
const LOOPBACK = { host: "127.0.0.1:3097" };

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

async function openStore(): Promise<HubStore> {
  return HubStore.open(memoryDomain(), {});
}

interface HandlerOptions {
  token?: string;
  trustedHosts?: readonly string[];
}

function handlerOver(store: HubStore, options: HandlerOptions = {}): Handler {
  return createHubHandler({
    store: async () => store,
    token: () => options.token,
    trustedHosts: () => options.trustedHosts ?? [],
  });
}

async function call(
  handler: Handler,
  request: IncomingMessage,
  writeResults: readonly boolean[] = [true],
): Promise<ReturnType<typeof fakeResponse>["log"]> {
  const { response, log } = fakeResponse(writeResults);
  await handler(request, response);
  return log;
}

/** One ingest request the routes accept. */
function ingestRequest(body: unknown, headers: Record<string, string> = {}): IncomingMessage {
  return fakeRequest({
    url: `${API_PREFIX}/ingest`,
    method: "POST",
    headers: { ...LOOPBACK, authorization: `Bearer ${TOKEN}`, ...headers },
    body: JSON.stringify(body),
  });
}

describe("GET /health", () => {
  it("reports the counters to a trusted request", async () => {
    const store = await openStore();
    await store.ingest({ kind: "stock", source: "probe", title: "one" });
    const log = await call(
      handlerOver(store, { token: TOKEN }),
      fakeRequest({ url: `${API_PREFIX}/health`, headers: LOOPBACK }),
    );
    expect(log.status).toBe(200);
    expect(log.json()).toEqual({ ok: true, value: { entries: 1, newestSeq: 1 } });
  });

  it("refuses a request whose Host is not ours", async () => {
    const store = await openStore();
    const log = await call(
      handlerOver(store, { token: TOKEN }),
      fakeRequest({ url: `${API_PREFIX}/health`, headers: { host: "evil.example.com" } }),
    );
    expect(log.status).toBe(403);
    expect(log.json()).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });
});

describe("POST /ingest", () => {
  it("stores an entry and answers 201", async () => {
    const store = await openStore();
    const log = await call(
      handlerOver(store, { token: TOKEN }),
      ingestRequest({ kind: "stock", source: "probe", externalId: "a", title: "one" }),
    );
    expect(log.status).toBe(201);
    expect(log.json()).toMatchObject({ ok: true, value: { deduped: false } });
    expect(store.list()).toHaveLength(1);
  });

  it("absorbs a duplicate and answers 200", async () => {
    const store = await openStore();
    const handler = handlerOver(store, { token: TOKEN });
    const body = { kind: "stock", source: "probe", externalId: "dup", title: "one" };
    const first = await call(handler, ingestRequest(body));
    const second = await call(handler, ingestRequest(body));
    const firstId = (first.json() as { value: { id: string } }).value.id;
    expect(second.status).toBe(200);
    expect(second.json()).toMatchObject({ ok: true, value: { id: firstId, deduped: true } });
  });

  it("refuses a wrong bearer token", async () => {
    const store = await openStore();
    const log = await call(
      handlerOver(store, { token: TOKEN }),
      ingestRequest(
        { kind: "stock", source: "probe", title: "one" },
        { authorization: "Bearer nope" },
      ),
    );
    expect(log.status).toBe(403);
    expect(store.list()).toHaveLength(0);
  });

  it("refuses a token-less delivery from an untrusted origin", async () => {
    const store = await openStore();
    const log = await call(
      handlerOver(store, {}),
      ingestRequest(
        { kind: "stock", source: "probe", title: "one" },
        { "sec-fetch-site": "cross-site" },
      ),
    );
    expect(log.status).toBe(403);
  });

  it("accepts a token-less delivery from the browser fence", async () => {
    const store = await openStore();
    const log = await call(
      handlerOver(store, {}),
      ingestRequest({ kind: "stock", source: "probe", title: "one" }),
    );
    expect(log.status).toBe(201);
  });

  it("rejects a body that violates the item contract", async () => {
    const store = await openStore();
    const log = await call(
      handlerOver(store, { token: TOKEN }),
      ingestRequest({ kind: "stock", source: "probe" }),
    );
    expect(log.status).toBe(400);
    expect(log.json()).toMatchObject({ ok: false, error: { code: "bad-request" } });
    expect(store.list()).toHaveLength(0);
  });

  it("rejects malformed JSON", async () => {
    const store = await openStore();
    const log = await call(
      handlerOver(store, { token: TOKEN }),
      fakeRequest({
        url: `${API_PREFIX}/ingest`,
        method: "POST",
        headers: { ...LOOPBACK, authorization: `Bearer ${TOKEN}` },
        body: "{not json",
      }),
    );
    expect(log.status).toBe(400);
    expect(log.json()).toMatchObject({
      ok: false,
      error: { message: "request body is not valid JSON" },
    });
  });
});

describe("GET /items", () => {
  it("hides archived entries unless they are asked for", async () => {
    const store = await openStore();
    const archived = await store.ingest({ kind: "note", source: "probe", title: "gone" });
    await store.mark([archived.item.id], "archived");
    const handler = handlerOver(store, { token: TOKEN });

    const defaultList = await call(handler, fakeRequest({ url: `${API_PREFIX}/items` }));
    expect((defaultList.json() as { value: { items: unknown[] } }).value.items).toHaveLength(0);

    const withArchived = await call(
      handler,
      fakeRequest({ url: `${API_PREFIX}/items?includeArchived=1` }),
    );
    expect((withArchived.json() as { value: { items: unknown[] } }).value.items).toHaveLength(1);
  });

  it("applies the status filter and the page size", async () => {
    const store = await openStore();
    await store.ingest({ kind: "note", source: "probe", title: "one" });
    const second = await store.ingest({ kind: "note", source: "probe", title: "two" });
    await store.mark([second.item.id], "read");
    const handler = handlerOver(store, { token: TOKEN });

    const unread = await call(handler, fakeRequest({ url: `${API_PREFIX}/items?status=unread` }));
    const unreadItems = (unread.json() as { value: { items: Array<{ title: string }> } }).value
      .items;
    expect(unreadItems.map((item) => item.title)).toEqual(["one"]);

    const limited = await call(handler, fakeRequest({ url: `${API_PREFIX}/items?limit=1` }));
    expect((limited.json() as { value: { items: unknown[] } }).value.items).toHaveLength(1);
  });

  it("refuses a page size above the bound", async () => {
    const store = await openStore();
    const log = await call(
      handlerOver(store, { token: TOKEN }),
      fakeRequest({ url: `${API_PREFIX}/items?limit=9999` }),
    );
    expect(log.status).toBe(400);
  });
});

describe("POST /mark", () => {
  it("moves entries and reports how many changed", async () => {
    const store = await openStore();
    const { item } = await store.ingest({ kind: "note", source: "probe", title: "one" });
    const log = await call(
      handlerOver(store, { token: TOKEN }),
      fakeRequest({
        url: `${API_PREFIX}/mark`,
        method: "POST",
        headers: LOOPBACK,
        body: JSON.stringify({ ids: [item.id], status: "read" }),
      }),
    );
    expect(log.status).toBe(200);
    expect(log.json()).toEqual({ ok: true, value: { updated: 1 } });
  });

  it("refuses an empty id list and an unknown status", async () => {
    const store = await openStore();
    const handler = handlerOver(store, { token: TOKEN });
    const empty = await call(
      handler,
      fakeRequest({
        url: `${API_PREFIX}/mark`,
        method: "POST",
        headers: LOOPBACK,
        body: '{"ids":[],"status":"read"}',
      }),
    );
    expect(empty.status).toBe(400);
    const unknown = await call(
      handler,
      fakeRequest({
        url: `${API_PREFIX}/mark`,
        method: "POST",
        headers: LOOPBACK,
        body: '{"ids":["a"],"status":"gone"}',
      }),
    );
    expect(unknown.status).toBe(400);
  });
});

describe("route table", () => {
  it("answers 404 for an unknown path", async () => {
    const store = await openStore();
    const log = await call(
      handlerOver(store, { token: TOKEN }),
      fakeRequest({ url: `${API_PREFIX}/nope`, headers: LOOPBACK }),
    );
    expect(log.status).toBe(404);
    expect(log.json()).toMatchObject({ ok: false, error: { code: "not-found" } });
  });

  it("answers 503 when the store never opened", async () => {
    const handler = createHubHandler({
      store: async () => {
        throw new Error("domain held by another owner");
      },
      token: () => TOKEN,
      trustedHosts: () => [],
    });
    const log = await call(
      handler,
      fakeRequest({ url: `${API_PREFIX}/health`, headers: LOOPBACK }),
    );
    expect(log.status).toBe(503);
    expect(log.json()).toMatchObject({
      ok: false,
      error: { code: "unavailable", message: "domain held by another owner" },
    });
  });
});

describe("GET /stream", () => {
  it("opens with a snapshot frame and then pushes changes", async () => {
    const store = await openStore();
    await store.ingest({ kind: "note", source: "probe", title: "before" });
    const handler = handlerOver(store, { token: TOKEN });
    const { response, log } = fakeResponse();
    await handler(
      fakeRequest({ url: `${API_PREFIX}/stream?since=0`, headers: LOOPBACK }),
      response,
    );

    expect(log.status).toBe(200);
    expect(log.text()).toContain("event: snapshot");
    expect(log.text()).toContain("before");

    await store.ingest({ kind: "note", source: "probe", title: "live" });
    expect(log.text()).toContain("event: item");
    expect(log.text()).toContain("live");
    log.emit("close");
  });

  it("carries archived entries when asked for them", async () => {
    const store = await openStore();
    const { item } = await store.ingest({ kind: "note", source: "probe", title: "gone" });
    await store.mark([item.id], "archived");
    const handler = handlerOver(store, { token: TOKEN });

    const plain = fakeResponse();
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), plain.response);
    expect(plain.log.text()).not.toContain("gone");
    plain.log.emit("close");

    const withArchived = fakeResponse();
    await handler(
      fakeRequest({ url: `${API_PREFIX}/stream?includeArchived=1`, headers: LOOPBACK }),
      withArchived.response,
    );
    expect(withArchived.log.text()).toContain("gone");
    withArchived.log.emit("close");
  });

  it("queues behind a full socket and flushes on drain", async () => {
    const store = await openStore();
    const handler = handlerOver(store, { token: TOKEN });
    // The snapshot write reports a full buffer, so the following change must
    // wait for the drain instead of piling into the socket.
    const { response, log } = fakeResponse([false, true]);
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), response);
    expect(log.chunks).toHaveLength(1);

    await store.ingest({ kind: "note", source: "probe", title: "queued" });
    expect(log.chunks).toHaveLength(1);

    log.emit("drain");
    expect(log.text()).toContain("queued");
    log.emit("close");
  });

  it("drops a subscriber that falls further behind than the backlog", async () => {
    const store = await openStore();
    const handler = handlerOver(store, { token: TOKEN });
    const { response, log } = fakeResponse([false]);
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), response);

    for (let index = 0; index < 501; index += 1)
      await store.ingest({ kind: "note", source: "probe", title: `n${String(index)}` });

    expect(log.destroyed).toBe(true);
    expect(log.text()).not.toContain("n500");
  });

  it("stops delivering once the client goes away", async () => {
    const store = await openStore();
    const handler = handlerOver(store, { token: TOKEN });
    const { response, log } = fakeResponse();
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), response);
    log.emit("close");
    const written = log.text();
    await store.ingest({ kind: "note", source: "probe", title: "after-close" });
    expect(log.text()).toBe(written);
  });

  it("refuses a cursor that is not a whole number", async () => {
    const store = await openStore();
    const handler = handlerOver(store, { token: TOKEN });
    for (const cursor of ["10junk", "1.5", "-3"]) {
      const log = await call(
        handler,
        fakeRequest({ url: `${API_PREFIX}/stream?since=${cursor}`, headers: LOOPBACK }),
      );
      expect(log.status, `since=${cursor}`).toBe(400);
      expect(log.json()).toMatchObject({ ok: false, error: { code: "bad-request" } });
    }
  });

  it("refuses an includeArchived value the item route would refuse too", async () => {
    const store = await openStore();
    const log = await call(
      handlerOver(store, { token: TOKEN }),
      fakeRequest({ url: `${API_PREFIX}/stream?includeArchived=maybe`, headers: LOOPBACK }),
    );
    expect(log.status).toBe(400);
  });

  it("closes all active SSE streams on closeStreams() and stops delivering", async () => {
    const store = await openStore();
    const handler = createHubHandler({
      store: async () => store,
      token: () => TOKEN,
      trustedHosts: () => [],
    });
    const first = fakeResponse();
    const second = fakeResponse();
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), first.response);
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), second.response);

    handler.closeStreams();

    expect(first.log.ended).toBe(true);
    expect(second.log.ended).toBe(true);
    const firstWritten = first.log.text();
    const secondWritten = second.log.text();
    await store.ingest({ kind: "note", source: "probe", title: "after-dispose" });
    expect(first.log.text()).toBe(firstWritten);
    expect(second.log.text()).toBe(secondWritten);
  });

  it("ignores prematurely destroyed SSE responses without registering stream state", async () => {
    const store = await openStore();
    const handler = createHubHandler({
      store: async () => store,
      token: () => TOKEN,
      trustedHosts: () => [],
      maxStreams: 1,
    });
    const dead = fakeResponse();
    dead.response.destroy();
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), dead.response);
    expect(dead.log.status).toBeUndefined();

    // Since the dead stream was never registered, the single slot is still free.
    const live = fakeResponse();
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), live.response);
    expect(live.log.status).toBe(200);
    live.log.emit("close");
  });

  it("returns 503 when concurrent SSE streams reach maxStreams and frees slots on close", async () => {
    const store = await openStore();
    const handler = createHubHandler({
      store: async () => store,
      token: () => TOKEN,
      trustedHosts: () => [],
      maxStreams: 2,
    });
    const s1 = fakeResponse();
    const s2 = fakeResponse();
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), s1.response);
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), s2.response);

    const overflow = fakeResponse();
    await handler(
      fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }),
      overflow.response,
    );
    expect(overflow.log.status).toBe(503);
    expect(overflow.log.json()).toMatchObject({ ok: false, error: { code: "unavailable" } });

    s1.log.emit("close");
    const s3 = fakeResponse();
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), s3.response);
    expect(s3.log.status).toBe(200);

    handler.closeStreams();
  });

  it("bounds initial SSE snapshot size to 500 entries and replays mark() transitions via ?since=", async () => {
    const store = await HubStore.open(memoryDomain(), {
      retention: { maxPerKind: 0, maxAgeDays: 0, maxTotal: 0 },
    });
    for (let i = 0; i < 510; i += 1) {
      await store.ingest({ kind: "note", source: "probe", title: `item-${String(i)}` });
    }
    const handler = handlerOver(store, { token: TOKEN });
    const full = fakeResponse();
    await handler(fakeRequest({ url: `${API_PREFIX}/stream`, headers: LOOPBACK }), full.response);
    const snapshotLine = full.log
      .text()
      .split("\n")
      .find((line) => line.startsWith("data: "));
    const snapshot = JSON.parse(snapshotLine!.slice("data: ".length)) as {
      items: Array<{ id: string; status: string }>;
      newestSeq: number;
    };
    expect(snapshot.items).toHaveLength(500);
    full.log.emit("close");

    // Marking an older entry advances its seq so a ?since= reconnect sees the status transition.
    const cursor = snapshot.newestSeq;
    const targetId = snapshot.items[0]!.id;
    await store.mark([targetId], "read");

    const resumed = fakeResponse();
    await handler(
      fakeRequest({ url: `${API_PREFIX}/stream?since=${String(cursor)}`, headers: LOOPBACK }),
      resumed.response,
    );
    const resumedLine = resumed.log
      .text()
      .split("\n")
      .find((line) => line.startsWith("data: "));
    const resumedSnapshot = JSON.parse(resumedLine!.slice("data: ".length)) as {
      items: Array<{ id: string; status: string }>;
      newestSeq: number;
    };
    expect(resumedSnapshot.items).toHaveLength(1);
    expect(resumedSnapshot.items[0]).toMatchObject({ id: targetId, status: "read" });
    expect(resumedSnapshot.newestSeq).toBe(cursor + 1);
    resumed.log.emit("close");
  });
});

describe("WebServer dynamic auth rule", () => {
  it("allows anonymous WebServer admission only for POST /ingest when a hub token is configured", () => {
    const withToken = createHubAuthRule(() => TOKEN);
    expect(
      withToken({ method: "POST", url: new URL(`http://127.0.0.1:3097${API_PREFIX}/ingest`) }),
    ).toBe("anonymous");
    expect(
      withToken({ method: "POST", url: new URL(`http://127.0.0.1:3097${API_PREFIX}/ingest/`) }),
    ).toBe("anonymous");
    expect(
      withToken({ method: "GET", url: new URL(`http://127.0.0.1:3097${API_PREFIX}/ingest`) }),
    ).toBe("required");
    expect(
      withToken({ method: "GET", url: new URL(`http://127.0.0.1:3097${API_PREFIX}/health`) }),
    ).toBe("required");
    expect(
      withToken({ method: "GET", url: new URL(`http://127.0.0.1:3097${API_PREFIX}/items`) }),
    ).toBe("required");
    expect(
      withToken({ method: "POST", url: new URL(`http://127.0.0.1:3097${API_PREFIX}/mark`) }),
    ).toBe("required");
    expect(
      withToken({ method: "GET", url: new URL(`http://127.0.0.1:3097${API_PREFIX}/stream`) }),
    ).toBe("required");

    const withoutToken = createHubAuthRule(() => undefined);
    expect(
      withoutToken({ method: "POST", url: new URL(`http://127.0.0.1:3097${API_PREFIX}/ingest`) }),
    ).toBe("required");
    expect(
      withoutToken({ method: "GET", url: new URL(`http://127.0.0.1:3097${API_PREFIX}/items`) }),
    ).toBe("required");
  });
});
