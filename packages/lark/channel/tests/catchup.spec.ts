/**
 * Gap recovery: the history client, the mapping from a platform item to a
 * transcript row, and the pass that walks one cursor per room.
 *
 * The client is driven with a fake `fetch` (token and messages counted), the
 * pass with a fake store — a real store is covered by `observe.spec.ts`, and
 * what these cases have to prove is the decision, not the SQL.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObserveStore } from "../src/observe.ts";
import {
  createHistoryClient,
  historyText,
  historyToPersisted,
  runCatchUp,
  type CatchUpStore,
  type HistoryItem,
  type HistoryPage,
  type HistoryRequest,
} from "../src/catchup.ts";
import type { PersistedMessage } from "../src/observe.ts";

/** Directories these cases wrote a store into, removed after each one. */
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** A fresh store path under the OS temp directory. */
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "dsh-lark-catchup-"));
  directories.push(directory);
  return join(directory, "observe.db");
}

/** One text message as the history API returns it. */
function item(overrides: Partial<HistoryItem> = {}): HistoryItem {
  return {
    message_id: "om_1",
    chat_id: "oc_room",
    msg_type: "text",
    create_time: "1700000000000",
    body: { content: '{"text":"hello"}' },
    sender: { id: "ou_alice", sender_type: "user" },
    ...overrides,
  };
}

/** A response body one fake fetch answers with. */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("history client", () => {
  it("fetches one tenant token and reuses it for later pages", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "t-1", expire: 3600 });
      }
      return jsonResponse({ code: 0, data: { items: [item()], has_more: false } });
    });
    const client = createHistoryClient({
      appId: "cli_x",
      appSecret: "s",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await client.page({ chatId: "oc_room", startTimeSec: 1, endTimeSec: 2 });
    await client.page({ chatId: "oc_room", startTimeSec: 1, endTimeSec: 2 });
    expect(calls.filter((url) => url.includes("tenant_access_token"))).toHaveLength(1);
    expect(calls.filter((url) => url.includes("/im/v1/messages"))).toHaveLength(2);
  });

  it("advances the cursor over a window of messages it did not store", async () => {
    // A window whose whole budget is consumed by messages the live path already
    // handled. Without the cursor moving, every later pass re-reads that same
    // page and never reaches what comes after it.
    const store = fakeStore({ cursors: { oc_room: { lastCreateTime: 1_000 } } });
    (store as unknown as { wasSeen(id: string): boolean }).wasSeen = () => true;
    const starts: number[] = [];
    const client = {
      async page(request: HistoryRequest): Promise<HistoryPage> {
        starts.push(request.startTimeSec);
        return { items: [item({ message_id: "om_seen", create_time: "2000" })], hasMore: false };
      },
    };
    await runCatchUp({ store, client, chatIds: ["oc_room"] });
    await runCatchUp({ store, client, chatIds: ["oc_room"] });
    // The second pass starts where the first one read to, not where it began.
    expect(starts).toEqual([1, 2]);
    expect(store.saved.at(-1)).toEqual({ chatId: "oc_room", lastCreateTime: 2_000 });
  });

  it("fails a request that hangs, instead of holding the pass forever", async () => {
    // A fetch that never answers on its own: only the deadline can settle it.
    const hanging = (init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new Error("aborted")),
          { once: true },
        );
      });
    const tokenToo = createHistoryClient({
      appId: "a",
      appSecret: "b",
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) =>
        hanging(init)) as unknown as typeof fetch,
      timeoutMs: 20,
    });
    await expect(
      tokenToo.page({ chatId: "oc_room", startTimeSec: 1, endTimeSec: 2 }),
    ).rejects.toThrow(/timeout|abort/i);

    // The same at the history stage, where the token already resolved: the pass
    // must not be left holding one room's request.
    const historyToo = createHistoryClient({
      appId: "a",
      appSecret: "b",
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("tenant_access_token")) {
          return jsonResponse({ code: 0, tenant_access_token: "t", expire: 3600 });
        }
        return hanging(init);
      }) as unknown as typeof fetch,
      timeoutMs: 20,
    });
    await expect(
      historyToo.page({ chatId: "oc_room", startTimeSec: 1, endTimeSec: 2 }),
    ).rejects.toThrow(/timeout|abort/i);
  });

  it("asks for the room, the window, and the platform ordering", async () => {
    let seen = "";
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      seen = String(input);
      if (seen.includes("tenant_access_token"))
        return jsonResponse({ code: 0, tenant_access_token: "t", expire: 3600 });
      return jsonResponse({ code: 0, data: { items: [], has_more: false } });
    });
    const client = createHistoryClient({
      appId: "a",
      appSecret: "b",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await client.page({
      chatId: "oc_room",
      startTimeSec: 111,
      endTimeSec: 222,
      pageToken: "tok",
      pageSize: 20,
    });
    const query = new URL(seen).searchParams;
    expect(query.get("container_id_type")).toBe("chat");
    expect(query.get("container_id")).toBe("oc_room");
    expect(query.get("start_time")).toBe("111");
    expect(query.get("end_time")).toBe("222");
    expect(query.get("sort_type")).toBe("ByCreateTimeAsc");
    expect(query.get("page_size")).toBe("20");
    expect(query.get("page_token")).toBe("tok");
  });

  it("refuses a rejected token instead of paging with it", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ code: 10003, msg: "invalid app_secret" }));
    const client = createHistoryClient({
      appId: "a",
      appSecret: "bad",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(
      client.page({ chatId: "oc_room", startTimeSec: 1, endTimeSec: 2 }),
    ).rejects.toThrow(/invalid app_secret/);
  });
});

describe("history item mapping", () => {
  it("keeps a text message with its raw payload and mention facts", () => {
    // The platform's own shape: `id` is the open id as a string (verified
    // against the live history API — `{ open_id }` is the SDK's normalized form).
    const message = historyToPersisted(
      item({
        mentions: [{ key: "@_user_1", name: "Bot", id: "ou_bot" }],
      }),
      "ou_bot",
    );
    expect(message).toMatchObject({
      messageId: "om_1",
      chatId: "oc_room",
      content: "hello",
      direction: "in",
      addressed: true,
      mentions: [{ key: "@_user_1", openId: "ou_bot", name: "Bot" }],
    });
    expect(JSON.parse(message!.rawPayload!)).toMatchObject({ message_id: "om_1" });
  });

  it("is unaddressed when the mention names somebody else", () => {
    const message = historyToPersisted(item({ mentions: [{ id: "ou_other" }] }), "ou_bot");
    expect(message?.addressed).toBe(false);
  });

  it("marks a direct message addressed without any mention", () => {
    const message = historyToPersisted(item({ chat_type: "p2p", mentions: [] }), "ou_bot");
    expect(message).toMatchObject({ addressed: true, chatType: "p2p", direction: "in" });
  });

  it("keeps the bot's own reply as an outbound row rather than inbound chatter", () => {
    const message = historyToPersisted(
      item({ sender: { id: "ou_bot", sender_type: "app" } }),
      "ou_bot",
    );
    expect(message).toMatchObject({ direction: "out", senderIsBot: true, addressed: false });
  });

  it("recognises the app id the history API actually reports for its own messages", () => {
    // Verified against the live history API: an app message carries the app id
    // as `sender.id`, with `sender_type='app'` — not the bot's open id.
    const message = historyToPersisted(
      item({ chat_type: "p2p", sender: { id: "cli_app", sender_type: "app" } }),
      "ou_bot",
      "cli_app",
    );
    expect(message).toMatchObject({ direction: "out", senderIsBot: true, addressed: false });
  });

  it("drops a group control line whose text still carries the bot mention", () => {
    // The transport strips this bot's mention from live text; the history copy
    // keeps the placeholder, so the same rules have to be applied after removing
    // it — otherwise "@_user_1 /status" is neither a control line nor empty.
    const skipped = historyToPersisted(
      item({
        chat_type: "group",
        body: { content: '{"text":"@_user_1 /status"}' },
        mentions: [{ key: "@_user_1", id: "ou_bot" }],
      }),
      "ou_bot",
    );
    expect(skipped).toBeUndefined();

    // A mention with words after it is a message, and the placeholder is gone.
    const message = historyToPersisted(
      item({
        chat_type: "group",
        body: { content: '{"text":"@_user_1 你好"}' },
        mentions: [{ key: "@_user_1", id: "ou_bot" }],
      }),
      "ou_bot",
    );
    expect(message).toMatchObject({ content: "你好", addressed: true });
  });

  it("stops a pass that has spent its wall-clock budget", async () => {
    const store = fakeStore({ rooms: ["oc_a", "oc_b", "oc_c"] });
    let clock = 0;
    const visited: string[] = [];
    const client = {
      async page(request: { chatId: string }): Promise<HistoryPage> {
        visited.push(request.chatId);
        clock += 40;
        return { items: [], hasMore: false };
      },
    };
    // Each page costs 40 ms of the clock; a 50 ms budget gets through two rooms
    // and stops before the third.
    const result = await runCatchUp({
      store,
      client,
      now: () => clock,
      deadlineMs: 50,
    });
    expect(visited).toEqual(["oc_a", "oc_b"]);
    expect(result.chats).toBe(3);
  });

  it("drops a control line instead of queueing it", () => {
    // The live path answers `/clear` without recording it; a recovered copy must
    // not become a queue row, or recovery would run the command a second time.
    expect(
      historyToPersisted(item({ body: { content: '{"text":"/clear"}' } }), "ou_bot"),
    ).toBeUndefined();
  });

  it("skips tombstones and items missing an identifier", () => {
    expect(historyToPersisted(item({ deleted: true }))).toBeUndefined();
    // An item missing an identifier is not something the platform sends, so the
    // shape is widened here on purpose rather than in the production type.
    expect(
      historyToPersisted({ ...item(), message_id: undefined } as unknown as HistoryItem),
    ).toBeUndefined();
    expect(
      historyToPersisted({ ...item(), chat_id: undefined } as unknown as HistoryItem),
    ).toBeUndefined();
  });

  it("keeps an image or a rich-text post as readable text", () => {
    const image = historyToPersisted(
      item({ msg_type: "image", body: { content: '{"image_key":"img_1"}' } }),
    );
    expect(image?.content).toBe("![image](img_1)");
    const post = historyToPersisted(
      item({
        msg_type: "post",
        body: {
          content: JSON.stringify({
            content: [
              [
                { tag: "text", text: "看这个" },
                { tag: "img", image_key: "img_2" },
              ],
            ],
          }),
        },
      }),
    );
    expect(post?.content).toBe("看这个![image](img_2)");
  });

  it("falls back to a bracketed marker rather than dropping an unknown type", () => {
    expect(historyText(item({ msg_type: "audio", body: { content: "{}" } }))).toBe("[audio]");
  });
});

/** A store that answers cursors and records what a pass wrote, in memory. */
function fakeStore(
  options: {
    rooms?: string[];
    cursors?: Record<string, { lastCreateTime: number }>;
    existing?: Set<string>;
  } = {},
): CatchUpStore & {
  saved: { chatId: string; lastCreateTime: number }[];
  filled: string[];
  persisted: PersistedMessage[];
} {
  const saved: { chatId: string; lastCreateTime: number }[] = [];
  const filled: string[] = [];
  const persisted: PersistedMessage[] = [];
  const cursors = new Map<
    string,
    {
      lastCreateTime: number;
      pageToken?: string;
      windowStart?: number;
    }
  >(Object.entries(options.cursors ?? {}));
  return {
    saved,
    filled,
    persisted,
    rooms: () => (options.rooms ?? ["oc_room"]).map((chatId) => ({ chatId })),
    cursor: (chatId) => cursors.get(chatId),
    saveCursor: (chatId, lastCreateTime, _lastMessageId, continuation) => {
      saved.push({ chatId, lastCreateTime });
      cursors.set(chatId, {
        lastCreateTime,
        ...(continuation === undefined
          ? {}
          : { pageToken: continuation.pageToken, windowStart: continuation.windowStart }),
      });
    },
    persist: (message) => {
      // The real store dedupes on the message id; a fake that appended twice
      // would make a re-read look like a second message.
      if (persisted.some((seen) => seen.messageId === message.messageId)) return "duplicate";
      persisted.push(message);
      if (options.existing?.has(message.messageId) === true) return "duplicate";
      return message.content === "" ? "skipped" : "inserted";
    },
    backfillRaw: (messageId) => {
      filled.push(messageId);
      return 1;
    },
  };
}

describe("catch-up pass", () => {
  it("pages a room from its cursor and advances it to the newest message", async () => {
    const store = fakeStore({ cursors: { oc_room: { lastCreateTime: 1_600_000_000_000 } } });
    const pages: HistoryPage[] = [
      {
        items: [item({ message_id: "om_10", create_time: "1600000001000" })],
        hasMore: true,
        pageToken: "p2",
      },
      { items: [item({ message_id: "om_11", create_time: "1600000002000" })], hasMore: false },
    ];
    let requestedStart = 0;
    const client = {
      async page(request: HistoryRequest): Promise<HistoryPage> {
        requestedStart = request.startTimeSec;
        const next = request.pageToken === "p2" ? pages[1]! : pages[0]!;
        return next;
      },
    };
    const result = await runCatchUp({ store, client, now: () => 1_600_000_100_000 });
    expect(requestedStart).toBe(1_600_000_000);
    expect(result).toMatchObject({ chats: 1, pages: 2, inserted: 2, failed: 0 });
    expect(store.saved.at(-1)).toEqual({ chatId: "oc_room", lastCreateTime: 1_600_000_002_000 });
  });

  it("starts at now for a room no pass has seen, never replaying old history", async () => {
    const store = fakeStore();
    let requestedStart = 0;
    const client = {
      async page(request: { startTimeSec: number }): Promise<HistoryPage> {
        requestedStart = request.startTimeSec;
        return { items: [], hasMore: false };
      },
    };
    await runCatchUp({ store, client, now: () => 1_600_000_000_000 });
    // A first pass that looked back would turn yesterday's mentions into
    // today's work; the cursor is the only history this feature owns — and it
    // must exist after an empty window, or every later pass restarts at a fresh
    // `now` and the gap between two passes is never read again.
    expect(requestedStart).toBe(1_600_000_000);
    expect(store.saved).toEqual([{ chatId: "oc_room", lastCreateTime: 1_600_000_000_000 }]);
  });

  it("fills the raw payload of a row the live path already stored", async () => {
    const store = fakeStore({ existing: new Set(["om_10"]) });
    const client = {
      async page(): Promise<HistoryPage> {
        return { items: [item({ message_id: "om_10" })], hasMore: false };
      },
    };
    const result = await runCatchUp({ store, client });
    expect(result).toMatchObject({ inserted: 0, filled: 1 });
    expect(store.filled).toEqual(["om_10"]);
  });

  it("keeps going when one room fails, and reports it", async () => {
    const store = fakeStore({ rooms: ["oc_bad", "oc_good"] });
    const seen: string[] = [];
    const client = {
      async page(request: { chatId: string }): Promise<HistoryPage> {
        if (request.chatId === "oc_bad") throw new Error("boom");
        return { items: [item({ message_id: "om_ok", chat_id: "oc_good" })], hasMore: false };
      },
    };
    const result = await runCatchUp({
      store,
      client,
      onError: (_error, chatId) => seen.push(chatId),
    });
    expect(result).toMatchObject({ chats: 2, failed: 1, inserted: 1 });
    expect(seen).toEqual(["oc_bad"]);
  });
});

describe("catch-up into the real store", () => {
  it("queues a backlog mention and a backlog direct message as work", async () => {
    const store = new ObserveStore({ path: databasePath() });
    try {
      const client = {
        async page(): Promise<HistoryPage> {
          return {
            items: [
              item({
                message_id: "om_at",
                chat_type: "group",
                mentions: [{ key: "@_user_1", name: "Bot", id: "ou_bot" }],
              }),
              item({ message_id: "om_dm", chat_type: "p2p", mentions: [] }),
              item({ message_id: "om_chat", chat_type: "group", mentions: [] }),
            ],
            hasMore: false,
          };
        },
      };
      // An empty store lists no rooms, so the room is named explicitly.
      const result = await runCatchUp({ store, client, botOpenId: "ou_bot", chatIds: ["oc_room"] });
      expect(result).toMatchObject({ inserted: 3, failed: 0 });
      // The two that address the bot become work; the group chatter does not.
      expect(
        store
          .claimWork({ limit: 10 })
          .map((row) => row.messageId)
          .sort(),
      ).toEqual(["om_at", "om_dm"]);
    } finally {
      store.close();
    }
  });
});

describe("seen records and the gap pass", () => {
  it("does not queue a message the live path deliberately did not keep", async () => {
    const store = fakeStore();
    // The live path saw this control line and recorded nothing but the id.
    const seen = new Set(["om_cmd"]);
    (store as unknown as { wasSeen(id: string): boolean }).wasSeen = (id) => seen.has(id);
    const client = {
      async page(): Promise<HistoryPage> {
        return {
          items: [
            item({
              message_id: "om_cmd",
              chat_type: "group",
              body: { content: '{"text":"@_user_1 /status"}' },
            }),
            item({
              message_id: "om_ask",
              chat_type: "group",
              body: { content: '{"text":"@_user_1 帮忙看看"}' },
            }),
          ],
          hasMore: false,
        };
      },
    };
    const result = await runCatchUp({ store, client, chatIds: ["oc_room"], botOpenId: "ou_bot" });
    expect(result.inserted).toBe(1);
    expect(store.persisted.map((message) => message.messageId)).toEqual(["om_ask"]);
  });
});

describe("mention-all messages recovered from history", () => {
  it("recognises the placeholder inside a rich-text body", async () => {
    const store = fakeStore();
    const seen: string[] = [];
    (store as unknown as { wasSeen(id: string): boolean }).wasSeen = () => false;
    (store as unknown as { markSeen(id: string): void }).markSeen = (id: string) => {
      seen.push(id);
    };
    const client = {
      async page(): Promise<HistoryPage> {
        return {
          items: [
            item({
              message_id: "om_post_all",
              chat_type: "group",
              msg_type: "post",
              // `@_all` only as an `at` node: the extracted text drops it.
              body: {
                content: JSON.stringify({
                  content: [
                    [
                      { tag: "at", user_id: "@_all" },
                      { tag: "text", text: " 看下" },
                    ],
                  ],
                }),
              },
              mentions: [{ key: "@_user_1", id: "ou_bot" }],
            }),
          ],
          hasMore: false,
        };
      },
    };
    const result = await runCatchUp({ store, client, chatIds: ["oc_room"], botOpenId: "ou_bot" });
    expect(result.inserted).toBe(0);
    expect(seen).toEqual(["om_post_all"]);
  });

  it("are refused like the live transport refuses them, and never queued", async () => {
    const store = fakeStore();
    const seen: string[] = [];
    (
      store as unknown as {
        wasSeen(id: string): boolean;
        markSeen(id: string): void;
      }
    ).wasSeen = () => false;
    (store as unknown as { markSeen(id: string): void }).markSeen = (id: string) => {
      seen.push(id);
    };
    const client = {
      async page(): Promise<HistoryPage> {
        return {
          items: [
            item({
              message_id: "om_all",
              chat_type: "group",
              body: { content: '{"text":"@_user_1 @_all 大家看下"}' },
              mentions: [{ key: "@_user_1", id: "ou_bot" }, { key: "@_all" }],
            }),
            item({
              message_id: "om_plain",
              chat_type: "group",
              body: { content: '{"text":"@_user_1 只有机器人"}' },
              mentions: [{ key: "@_user_1", id: "ou_bot" }],
            }),
          ],
          hasMore: false,
        };
      },
    };
    const result = await runCatchUp({ store, client, chatIds: ["oc_room"], botOpenId: "ou_bot" });
    expect(result.inserted).toBe(1);
    expect(store.persisted.map((message) => message.messageId)).toEqual(["om_plain"]);
    // The refusal is remembered, exactly as the live reject path remembers it.
    expect(seen).toEqual(["om_all"]);
  });
});

describe("a page walk that runs out of budget inside one second", () => {
  it("resumes where it stopped instead of re-reading the same page", async () => {
    const store = fakeStore();
    const requested: (string | undefined)[] = [];
    const client = {
      async page(request: HistoryRequest): Promise<HistoryPage> {
        requested.push(request.pageToken);
        if (request.pageToken === "p2") {
          return { items: [item({ message_id: "om_2", create_time: "1002" })], hasMore: false };
        }
        return {
          items: [item({ message_id: "om_1", create_time: "1001" })],
          hasMore: true,
          pageToken: "p2",
        };
      },
    };
    // One page per pass: the budget always ends mid-window, and both messages
    // share a second, so a cursor that only remembers the time would re-read
    // page one forever.
    for (let pass = 0; pass < 3; pass += 1) {
      await runCatchUp({
        store,
        client,
        chatIds: ["oc_room"],
        pagesPerChat: 1,
        now: () => 1_600_000_000_000,
      });
    }
    expect(store.persisted.map((message) => message.messageId)).toEqual(["om_1", "om_2"]);
    // Third pass: the continuation is spent, so it re-reads from the floored
    // second and the store dedupes what it already has.
    expect(requested).toEqual([undefined, "p2", undefined]);
  });
});

describe("a continuation that reaches the head", () => {
  it("clears the token even when the last page moves no timestamp", async () => {
    const store = fakeStore();
    const tokens: (string | undefined)[] = [];
    const client = {
      async page(request: HistoryRequest): Promise<HistoryPage> {
        tokens.push(request.pageToken);
        if (request.pageToken === "p2") {
          // The tail shares the first page's millisecond: `newest` does not move.
          return { items: [item({ message_id: "om_2", create_time: "1001" })], hasMore: false };
        }
        return {
          items: [item({ message_id: "om_1", create_time: "1001" })],
          hasMore: true,
          pageToken: "p2",
        };
      },
    };
    await runCatchUp({
      store,
      client,
      chatIds: ["oc_room"],
      pagesPerChat: 1,
      now: () => 1_600_000_000_000,
    });
    await runCatchUp({
      store,
      client,
      chatIds: ["oc_room"],
      pagesPerChat: 1,
      now: () => 1_600_000_000_000,
    });
    // The tail was reached with no time movement, and the token is gone anyway.
    expect(store.cursor("oc_room")?.pageToken).toBeUndefined();
    // So the next pass starts a fresh window instead of resuming a finished one
    // (it opens a new walk of its own, which is what the third token shows).
    await runCatchUp({
      store,
      client,
      chatIds: ["oc_room"],
      pagesPerChat: 1,
      now: () => 1_600_000_000_000,
    });
    expect(tokens).toEqual([undefined, "p2", undefined]);
  });
});
