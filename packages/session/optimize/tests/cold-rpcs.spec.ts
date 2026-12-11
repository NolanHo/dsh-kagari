import { appendFile, mkdtemp, rm, stat as fsStat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import type { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasNoFeedbackEventsInLog } from "../src/cold-rpc-cache.ts";
import { apply as applyHistory } from "../src/history.ts";
import { disposeState, persistIndexDelta, stateFor } from "../src/store.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function makeZstdLog(id: string, events: readonly Record<string, unknown>[]): Buffer {
  const header = {
    type: "session",
    version: 4,
    id,
    createdAt: 1,
    cwd: "/tmp/work",
    isSeeded: false,
    delegationDepth: 0,
  };
  const frames: Buffer[] = [zstdCompressSync(`${JSON.stringify(header)}\n`)];
  if (events.length > 0) {
    frames.push(zstdCompressSync(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`));
  }
  return Buffer.concat(frames);
}

interface MockGatewayHarness {
  readonly gateway: {
    invokeRpc(
      endpoint: string,
      payload: unknown,
      signal: AbortSignal,
      peer: { readonly principal?: { readonly kind?: string }; readonly disposed?: boolean },
    ): Promise<unknown>;
  };
  readonly emit: (event: string, payload: unknown) => void;
  readonly setLiveSession: (id: string, live: boolean) => void;
  readonly setLiveAgent: (id: string, live: boolean) => void;
  readonly dispose: () => void;
}

function mountGateway(options: {
  readonly indexPath?: string;
  readonly logPathBySession: ReadonlyMap<string, string>;
  readonly onInvoke: (
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    peer: unknown,
  ) => Promise<unknown>;
}): MockGatewayHarness {
  const liveSessions = new Set<string>();
  const liveAgents = new Set<string>();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const cleanups: Array<() => void> = [];

  const gateway = {
    invokeRpc(
      endpoint: string,
      payload: unknown,
      signal: AbortSignal,
      peer: { readonly principal?: { readonly kind?: string }; readonly disposed?: boolean },
    ): Promise<unknown> {
      return options.onInvoke(endpoint, payload, signal, peer);
    },
  };

  const services: Record<string, unknown> = {
    typertGateway: gateway,
    messageFeedback: {},
    sessions: {
      get: (id: string) => (liveSessions.has(id) ? { id } : undefined),
    },
    agents: {
      get: (id: string) => (liveAgents.has(id) ? { id } : undefined),
    },
    sessionPersistence: {
      async stat(id: string) {
        const path = options.logPathBySession.get(id);
        if (path === undefined) return undefined;
        return {
          header: { version: 4, id, createdAt: 1, cwd: "/tmp/work" },
          formatStatus: "current",
          revision: `rev:${id}`,
          location: { kind: "jsonl", path },
        };
      },
    },
  };

  const ctx = {
    get: (name: string) => services[name],
    sessions: services.sessions,
    inject(deps: readonly string[], cb: (branch: Context) => void) {
      if (deps.every((dep) => services[dep] !== undefined)) {
        cb(ctx as unknown as Context);
      }
    },
    effect(run: () => () => void) {
      cleanups.push(run());
    },
    on(event: string, cb: (payload: unknown) => void) {
      let set = listeners.get(event);
      if (set === undefined) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);
      return () => {
        set?.delete(cb);
      };
    },
    logger: { debug() {}, warn() {} },
  };

  applyHistory(ctx as unknown as Context, {
    activation: "on-prompt",
    ...(options.indexPath === undefined ? {} : { indexPath: options.indexPath }),
  });

  return {
    gateway,
    emit(event, payload) {
      for (const cb of listeners.get(event) ?? []) cb(payload);
    },
    setLiveSession(id, live) {
      if (live) liveSessions.add(id);
      else liveSessions.delete(id);
    },
    setLiveAgent(id, live) {
      if (live) liveAgents.add(id);
      else liveAgents.delete(id);
    },
    dispose() {
      for (const fn of cleanups.splice(0)) fn();
    },
  };
}

const OWNER_PEER = { principal: { kind: "owner" } } as const;

describe("cold RPC fast paths (messageFeedback & dshMnemon)", () => {
  it("fastColdMessageFeedbackList proves empty zstd logs without invokeRpc and persists in SQLite feedback_cache", async () => {
    const dir = await makeTempDir("opt-feedback-empty-");
    const indexPath = join(dir, "index.sqlite");
    const emptyLog = join(dir, "empty.v4.jsonl.zstd");
    const id = SessionId("sess-empty");
    await writeFile(
      emptyLog,
      makeZstdLog(id, [
        { type: "turn/start", seq: 0, time: 1, data: { turn: 0 } },
        { type: "turn/end", seq: 1, time: 2, data: { turn: 0 } },
      ]),
    );

    let invokeCalls = 0;
    const h1 = mountGateway({
      indexPath,
      logPathBySession: new Map([[id, emptyLog]]),
      async onInvoke() {
        invokeCalls += 1;
        return { ok: true, value: { ok: true, value: { items: [] } } };
      },
    });

    try {
      const payload = { args: { request: { sessionId: id } } };
      const first = await h1.gateway.invokeRpc(
        "messageFeedback/list",
        payload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(invokeCalls).toBe(0);
      expect(first).toEqual({ ok: true, value: { ok: true, value: { items: [] } } });

      // Confirm row persisted in SQLite `feedback_cache`.
      const db = new DatabaseSync(indexPath);
      const row = db
        .prepare("SELECT session_id, items_json FROM feedback_cache WHERE session_id = ?")
        .get(id) as { session_id: string; items_json: string } | undefined;
      db.close();
      expect(row).toEqual({ session_id: id, items_json: "[]" });
    } finally {
      h1.dispose();
    }

    // Second mount (cold in-memory LRU) hits SQLite directly without scanning or invoking RPC.
    const h2 = mountGateway({
      indexPath,
      logPathBySession: new Map([[id, emptyLog]]),
      async onInvoke() {
        invokeCalls += 1;
        return { ok: true, value: { ok: true, value: { items: [{ messageId: "unexpected" }] } } };
      },
    });
    try {
      const cached = await h2.gateway.invokeRpc(
        "messageFeedback/list",
        { args: { request: { sessionId: id } } },
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(invokeCalls).toBe(0);
      expect(cached).toEqual({ ok: true, value: { ok: true, value: { items: [] } } });
    } finally {
      h2.dispose();
    }
  });

  it("fastColdMessageFeedbackList caches non-empty feedback, coalesces concurrent reads, bypasses live sessions, and invalidates on mutations & file growth", async () => {
    const dir = await makeTempDir("opt-feedback-items-");
    const indexPath = join(dir, "index.sqlite");
    const logPath = join(dir, "with-fb.v4.jsonl.zstd");
    const id = SessionId("sess-fb");
    const itemA = {
      messageId: "m-1",
      rating: "positive",
      version: "v-1",
      createdAt: 10,
      updatedAt: 10,
    };
    const itemB = {
      messageId: "m-1",
      rating: "negative",
      version: "v-2",
      createdAt: 10,
      updatedAt: 20,
    };

    await writeFile(
      logPath,
      makeZstdLog(id, [
        {
          type: "feedback/message-put",
          seq: 0,
          time: 10,
          data: { sessionId: id, item: itemA },
        },
      ]),
    );

    let listCalls = 0;
    let currentItems = [itemA];
    let releaseList: (() => void) | undefined;

    const h = mountGateway({
      indexPath,
      logPathBySession: new Map([[id, logPath]]),
      async onInvoke(endpoint) {
        if (endpoint === "messageFeedback/list") {
          listCalls += 1;
          if (releaseList !== undefined) {
            await new Promise<void>((resolve) => {
              const prev = releaseList;
              releaseList = () => {
                prev?.();
                resolve();
              };
            });
          }
          return { ok: true, value: { ok: true, value: { items: currentItems } } };
        }
        if (endpoint === "messageFeedback/put" || endpoint === "messageFeedback/set") {
          currentItems = [itemB];
          return { ok: true, value: { ok: true, value: itemB } };
        }
        if (endpoint === "messageFeedback/delete") {
          currentItems = [];
          return { ok: true, value: { ok: true, value: { absent: true } } };
        }
        return { ok: true, value: undefined };
      },
    });

    try {
      const listPayload = { args: { request: { sessionId: id } } };

      // 1. Concurrent cold misses coalesce into a single originalInvokeRpc call.
      const [r1, r2] = await Promise.all([
        h.gateway.invokeRpc(
          "messageFeedback/list",
          listPayload,
          new AbortController().signal,
          OWNER_PEER,
        ),
        h.gateway.invokeRpc(
          "messageFeedback/list",
          listPayload,
          new AbortController().signal,
          OWNER_PEER,
        ),
      ]);
      expect(listCalls).toBe(1);
      expect(r1).toEqual({ ok: true, value: { ok: true, value: { items: [itemA] } } });
      expect(r2).toEqual(r1);

      // 2. Subsequent cold call hits SQLite/LRU cache (still 1 RPC total).
      const hit = await h.gateway.invokeRpc(
        "messageFeedback/list",
        listPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(listCalls).toBe(1);
      expect(hit).toEqual(r1);

      // 3. Live session bypasses cache immediately.
      h.setLiveSession(id, true);
      const liveRes = await h.gateway.invokeRpc(
        "messageFeedback/list",
        listPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(listCalls).toBe(2);
      expect(liveRes).toEqual(r1);
      h.setLiveSession(id, false);

      // 4. `messageFeedback/set` (and `put`/`delete`) invalidate cache even if file size/mtime unchanged.
      await h.gateway.invokeRpc(
        "messageFeedback/set",
        { args: { request: { sessionId: id } } },
        new AbortController().signal,
        OWNER_PEER,
      );
      const afterSet = await h.gateway.invokeRpc(
        "messageFeedback/list",
        listPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(listCalls).toBe(3);
      expect(afterSet).toEqual({ ok: true, value: { ok: true, value: { items: [itemB] } } });

      // 5. `messageFeedback/delete` invalidates cache.
      await h.gateway.invokeRpc(
        "messageFeedback/delete",
        { args: { request: { sessionId: id, messageId: "m-1", ifVersion: "v-2" } } },
        new AbortController().signal,
        OWNER_PEER,
      );
      const afterDelete = await h.gateway.invokeRpc(
        "messageFeedback/list",
        listPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(listCalls).toBe(4);
      expect(afterDelete).toEqual({ ok: true, value: { ok: true, value: { items: [] } } });

      // 6. File size/mtime change invalidates cached entry automatically.
      await appendFile(
        logPath,
        zstdCompressSync(`${JSON.stringify({ type: "turn/end", seq: 1, time: 99, data: {} })}\n`),
      );
      currentItems = [itemA];
      const afterGrowth = await h.gateway.invokeRpc(
        "messageFeedback/list",
        listPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(listCalls).toBe(5);
      expect(afterGrowth).toEqual({ ok: true, value: { ok: true, value: { items: [itemA] } } });
    } finally {
      h.dispose();
    }
  });

  it("coalesces 6 simultaneous dshMnemon/settings get calls into 1 execution with zero TTL and skips mutate", async () => {
    let settingsGetCalls = 0;
    let settingsMutateCalls = 0;
    let releaseGet: (() => void) | undefined;

    const h = mountGateway({
      logPathBySession: new Map(),
      async onInvoke(endpoint, payload) {
        if (endpoint === "dshMnemon/settings") {
          const ep = (payload as { args?: { endpoint?: string } }).args?.endpoint;
          if (ep === "get") {
            settingsGetCalls += 1;
            const callNum = settingsGetCalls;
            await new Promise<void>((resolve) => {
              releaseGet = resolve;
            });
            return { ok: true, value: { ok: true, value: { revision: callNum } } };
          }
          settingsMutateCalls += 1;
          return { ok: true, value: { ok: true, value: { mutated: true } } };
        }
        return { ok: true, value: undefined };
      },
    });

    try {
      const payload = { args: { endpoint: "get", payload: { ns: "mnemon" } } };
      const burst = Array.from({ length: 6 }, () =>
        h.gateway.invokeRpc(
          "dshMnemon/settings",
          payload,
          new AbortController().signal,
          OWNER_PEER,
        ),
      );
      await Promise.resolve();
      expect(settingsGetCalls).toBe(1);
      releaseGet?.();
      const results = await Promise.all(burst);
      expect(results).toHaveLength(6);
      for (const res of results) {
        expect(res).toEqual({ ok: true, value: { ok: true, value: { revision: 1 } } });
      }

      // Zero TTL: a subsequent call after settlement executes fresh.
      const nextCall = h.gateway.invokeRpc(
        "dshMnemon/settings",
        payload,
        new AbortController().signal,
        OWNER_PEER,
      );
      await Promise.resolve();
      expect(settingsGetCalls).toBe(2);
      releaseGet?.();
      expect(await nextCall).toEqual({ ok: true, value: { ok: true, value: { revision: 2 } } });

      // Mutate calls are never coalesced.
      await Promise.all([
        h.gateway.invokeRpc(
          "dshMnemon/settings",
          { args: { endpoint: "mutate", payload: { ns: "mnemon", ops: [] } } },
          new AbortController().signal,
          OWNER_PEER,
        ),
        h.gateway.invokeRpc(
          "dshMnemon/settings",
          { args: { endpoint: "mutate", payload: { ns: "mnemon", ops: [] } } },
          new AbortController().signal,
          OWNER_PEER,
        ),
      ]);
      expect(settingsMutateCalls).toBe(2);
    } finally {
      h.dispose();
    }
  });

  it("caches and coalesces cold dshMnemon/read calls, bypasses live sessions, and invalidates on session/created, file change, and mutating dshMnemon/* RPCs", async () => {
    const dir = await makeTempDir("opt-mnemon-read-");
    const logPath = join(dir, "cold.v4.jsonl.zstd");
    const id = SessionId("sess-mnemon");
    await writeFile(
      logPath,
      makeZstdLog(id, [{ type: "turn/start", seq: 0, time: 1, data: { turn: 0 } }]),
    );

    let readCalls = 0;
    let releaseRead: (() => void) | undefined;
    let failNext = false;

    const h = mountGateway({
      logPathBySession: new Map([[id, logPath]]),
      async onInvoke(endpoint) {
        if (endpoint === "dshMnemon/read") {
          readCalls += 1;
          const callNum = readCalls;
          if (releaseRead !== undefined) {
            await new Promise<void>((resolve) => {
              const done = releaseRead;
              releaseRead = () => {
                done?.();
                resolve();
              };
            });
          }
          if (failNext) {
            failNext = false;
            return { ok: true, value: { ok: false, error: { code: "internal", message: "502" } } };
          }
          return {
            ok: true,
            value: { ok: true, value: { available: true, turns: [], reviews: [], callNum } },
          };
        }
        return { ok: true, value: { ok: true, value: {} } };
      },
    });

    try {
      const readPayload = {
        args: { endpoint: "skill-activity", payload: { sessionId: id } },
      };

      // 1. Failed response is NOT cached.
      failNext = true;
      const errRes = await h.gateway.invokeRpc(
        "dshMnemon/read",
        readPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(readCalls).toBe(1);
      expect(errRes).toEqual({
        ok: true,
        value: { ok: false, error: { code: "internal", message: "502" } },
      });

      // 2. Concurrent cold misses coalesce into 1 execution, then populate LRU.
      releaseRead = () => {};
      const p1 = h.gateway.invokeRpc(
        "dshMnemon/read",
        readPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      const p2 = h.gateway.invokeRpc(
        "dshMnemon/read",
        readPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      // Allow stat microtasks to finish and enter coalesced invocation.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const releaseGate = releaseRead;
      releaseRead = undefined;
      releaseGate?.();
      const [res1, res2] = await Promise.all([p1, p2]);
      expect(readCalls).toBe(2);
      expect(res1).toEqual(res2);

      // 3. Subsequent cold read hits LRU (<1ms, 0 RPC calls).
      const hit = await h.gateway.invokeRpc(
        "dshMnemon/read",
        readPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(readCalls).toBe(2);
      expect(hit).toEqual(res1);

      // 4. Live session or live agent bypasses LRU.
      h.setLiveAgent(id, true);
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        readPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(readCalls).toBe(3);
      h.setLiveAgent(id, false);

      // 5. `session/created` invalidates cached entry for that sessionId.
      h.emit("session/created", { id });
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        readPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(readCalls).toBe(4);

      // 6. Any mutating `dshMnemon/*` RPC invalidates cold read cache.
      await h.gateway.invokeRpc(
        "dshMnemon/write",
        { args: { endpoint: "remember", payload: {} } },
        new AbortController().signal,
        OWNER_PEER,
      );
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        readPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(readCalls).toBe(5);

      // 7. Artifact file size/mtime change invalidates cache automatically.
      await appendFile(
        logPath,
        zstdCompressSync(`${JSON.stringify({ type: "turn/end", seq: 1, time: 5, data: {} })}\n`),
      );
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        readPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(readCalls).toBe(6);
    } finally {
      h.dispose();
    }
  });

  it("gates dshMnemon fast paths strictly to owner principal, allowlists skill-activity only, skips transient review states, and expires after 60s TTL", async () => {
    const dir = await makeTempDir("opt-mnemon-guards-");
    const logPath = join(dir, "cold.v4.jsonl.zstd");
    const id = SessionId("sess-mnemon-guards");
    await writeFile(
      logPath,
      makeZstdLog(id, [{ type: "turn/start", seq: 0, time: 1, data: { turn: 0 } }]),
    );

    const VIEWER_PEER = { principal: { kind: "share-viewer" } } as const;
    let settingsCalls = 0;
    let readCalls = 0;
    let nextReviews: Array<{ readonly state: string }> = [];

    const h = mountGateway({
      logPathBySession: new Map([[id, logPath]]),
      async onInvoke(endpoint) {
        if (endpoint === "dshMnemon/settings") {
          settingsCalls += 1;
          return { ok: true, value: { ok: true, value: { call: settingsCalls } } };
        }
        if (endpoint === "dshMnemon/read") {
          readCalls += 1;
          return {
            ok: true,
            value: {
              ok: true,
              value: { available: true, turns: [], reviews: nextReviews, call: readCalls },
            },
          };
        }
        return { ok: true, value: { ok: true, value: {} } };
      },
    });

    try {
      // P0 #1: Non-owner `share-viewer` bypasses settings coalescing and cold read cache.
      const settingsPayload = { args: { endpoint: "get", payload: { ns: "mnemon" } } };
      await Promise.all([
        h.gateway.invokeRpc(
          "dshMnemon/settings",
          settingsPayload,
          new AbortController().signal,
          VIEWER_PEER,
        ),
        h.gateway.invokeRpc(
          "dshMnemon/settings",
          settingsPayload,
          new AbortController().signal,
          VIEWER_PEER,
        ),
      ]);
      expect(settingsCalls).toBe(2);

      const skillPayload = { args: { endpoint: "skill-activity", payload: { sessionId: id } } };
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        skillPayload,
        new AbortController().signal,
        VIEWER_PEER,
      );
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        skillPayload,
        new AbortController().signal,
        VIEWER_PEER,
      );
      expect(readCalls).toBe(2);

      // P0 #2: Non-`skill-activity` sub-endpoints (e.g. `status`, `turn-activities`) are never cached.
      const statusPayload = { args: { endpoint: "status", payload: { sessionId: id } } };
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        statusPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        statusPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(readCalls).toBe(4);

      const turnPayload = { args: { endpoint: "turn-activities", payload: { sessionId: id } } };
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        turnPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        turnPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(readCalls).toBe(6);

      // P0 #2: Transient review states ("reviewing" / "scheduled") are never cached.
      nextReviews = [{ state: "reviewing" }];
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        skillPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      nextReviews = [{ state: "scheduled" }];
      await h.gateway.invokeRpc(
        "dshMnemon/read",
        skillPayload,
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(readCalls).toBe(8);

      // Settled `skill-activity` is cached, then expires after 60s TTL.
      const nowSpy = vi.spyOn(Date, "now");
      try {
        nowSpy.mockReturnValue(1_000_000);
        nextReviews = [{ state: "nothing" }];
        await h.gateway.invokeRpc(
          "dshMnemon/read",
          skillPayload,
          new AbortController().signal,
          OWNER_PEER,
        );
        expect(readCalls).toBe(9);

        nowSpy.mockReturnValue(1_059_000);
        await h.gateway.invokeRpc(
          "dshMnemon/read",
          skillPayload,
          new AbortController().signal,
          OWNER_PEER,
        );
        expect(readCalls).toBe(9);

        nowSpy.mockReturnValue(1_060_000);
        await h.gateway.invokeRpc(
          "dshMnemon/read",
          skillPayload,
          new AbortController().signal,
          OWNER_PEER,
        );
        expect(readCalls).toBe(10);
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      h.dispose();
    }
  });

  it("handles 0-byte zstd files, cross-frame feedback tokens, AbortError propagation, canonical payloads, and persistIndexDelta cleanup", async () => {
    const dir = await makeTempDir("opt-feedback-edge-");
    const indexPath = join(dir, "index.sqlite");

    // P1 #3: 0-byte .jsonl.zstd file must return false (never falsely empty).
    const zeroLog = join(dir, "zero.v4.jsonl.zstd");
    await writeFile(zeroLog, Buffer.alloc(0));
    const zeroStat = await fsStat(zeroLog);
    expect(
      await hasNoFeedbackEventsInLog(
        zeroLog,
        zeroStat.size,
        zeroStat.mtimeMs,
        new AbortController().signal,
      ),
    ).toBe(false);

    // P1 #3: Aborted signal propagates instead of swallowing into false.
    const validLog = join(dir, "valid.v4.jsonl.zstd");
    await writeFile(validLog, makeZstdLog("sess-abort", [{ type: "turn/end", seq: 0 }]));
    const validStat = await fsStat(validLog);
    const aborted = new AbortController();
    aborted.abort(new Error("caller cancelled"));
    await expect(
      hasNoFeedbackEventsInLog(validLog, validStat.size, validStat.mtimeMs, aborted.signal),
    ).rejects.toThrow(/caller cancelled/);

    // P2 #9: "feedback/message-put" split across two consecutive zstd frames must be detected.
    const splitLog = join(dir, "split.v4.jsonl.zstd");
    const splitHeader = zstdCompressSync(
      `${JSON.stringify({ type: "session", version: 4, id: "sess-split" })}\n`,
    );
    const splitFrame1 = zstdCompressSync('{"type":"feedback/mes');
    const splitFrame2 = zstdCompressSync('sage-put","seq":0}\n');
    await writeFile(splitLog, Buffer.concat([splitHeader, splitFrame1, splitFrame2]));
    const splitStat = await fsStat(splitLog);
    expect(
      await hasNoFeedbackEventsInLog(
        splitLog,
        splitStat.size,
        splitStat.mtimeMs,
        new AbortController().signal,
      ),
    ).toBe(false);

    // P2 #9: Non-canonical `{ args: { sessionId } }` bypasses fast path so gateway validation runs.
    let invokeCalls = 0;
    const h = mountGateway({
      indexPath,
      logPathBySession: new Map([["sess-valid", validLog]]),
      async onInvoke() {
        invokeCalls += 1;
        return { ok: false, error: { code: "gateway/input-invalid" } };
      },
    });
    try {
      const badShape = await h.gateway.invokeRpc(
        "messageFeedback/list",
        { args: { sessionId: "sess-valid" } },
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(invokeCalls).toBe(1);
      expect(badShape).toEqual({ ok: false, error: { code: "gateway/input-invalid" } });

      // Populate feedback_cache via canonical request, then verify persistIndexDelta deletes it.
      await h.gateway.invokeRpc(
        "messageFeedback/list",
        { args: { request: { sessionId: "sess-valid" } } },
        new AbortController().signal,
        OWNER_PEER,
      );
      expect(invokeCalls).toBe(1);
    } finally {
      h.dispose();
    }

    const state = stateFor(indexPath);
    try {
      expect(persistIndexDelta(indexPath, state, new Map(), new Map(), [], ["sess-valid"])).toBe(
        true,
      );
      const db = new DatabaseSync(indexPath);
      const remaining = db
        .prepare("SELECT session_id FROM feedback_cache WHERE session_id = ?")
        .get("sess-valid");
      db.close();
      expect(remaining).toBeUndefined();
    } finally {
      disposeState(indexPath);
    }
  });
});
