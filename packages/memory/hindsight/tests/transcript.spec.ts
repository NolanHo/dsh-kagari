/**
 * `lark_transcript`: the room read a turn can ask for, and the refusals that
 * keep it inside one room.
 *
 * The tool resolves its room from the calling agent through `larkRoutes` and
 * reads through `larkObserve`; both are faked here, so a passing case means the
 * decision was made from the call, not from a default.
 */
import { afterEach, describe, expect, it } from "vitest";
import { fakeAgent, mount, toolExec } from "./harness.ts";
import type { Mounted, RoutesService } from "./harness.ts";
import { formatTranscript, type TranscriptRow } from "../src/transcript.ts";

let mounted: Mounted | undefined;

afterEach(async () => {
  await mounted?.dispose();
  mounted = undefined;
});

/** One stored row. */
function row(overrides: Partial<TranscriptRow> = {}): TranscriptRow {
  return {
    messageId: "om_1",
    chatId: "oc_room",
    createTime: 1_700_000_000_000,
    content: "hello",
    direction: "in",
    senderId: "ou_alice",
    senderName: "Alice",
    ...overrides,
  };
}

/** A transcript source that records how it was asked. */
function fakeSource(rows: readonly TranscriptRow[]) {
  const calls: { mode: string; chatId?: string; messageId?: string; query?: string }[] = [];
  return {
    calls,
    recent(chatId: string) {
      calls.push({ mode: "recent", chatId });
      return rows;
    },
    around(chatId: string, messageId: string) {
      calls.push({ mode: "around", chatId, messageId });
      return rows;
    },
    search(query: string, options: { chatId: string }) {
      calls.push({ mode: "search", chatId: options.chatId, query });
      return rows;
    },
    pending: () => [] as const,
    markProcessed: () => 0,
  };
}

/** The route surface for one room, carrying the message the turn answers. */
function routesFor(chatId: string, messageId?: string): RoutesService {
  return {
    chatOfSession: () =>
      messageId === undefined
        ? { chatId, chatType: "group" }
        : { chatId, chatType: "group", messageId },
  } as unknown as RoutesService;
}

describe("lark_transcript", () => {
  it("registers beside the memory tools without taking a room argument", async () => {
    const source = fakeSource([row()]);
    mounted = await mount({ observe: source as never, routes: routesFor("oc_room") });
    expect([...mounted.tools.keys()].sort()).toEqual([
      "lark_transcript",
      "memory_add",
      "memory_search",
    ]);
    const parameters = mounted.tools.get("lark_transcript")!.parameters as {
      properties?: Record<string, unknown>;
    };
    expect(Object.keys(parameters.properties ?? {}).sort()).toEqual([
      "limit",
      "message_id",
      "mode",
      "query",
    ]);
  });

  it("reads the calling turn's own room", async () => {
    const source = fakeSource([row({ content: "灰度方案定了" })]);
    mounted = await mount({ observe: source as never, routes: routesFor("oc_room") });
    const value = (await mounted.tools
      .get("lark_transcript")!
      .execute({}, toolExec(fakeAgent("session-1")))) as { count: number; text: string };
    expect(source.calls).toEqual([{ mode: "recent", chatId: "oc_room" }]);
    expect(value.count).toBe(1);
    expect(value.text).toContain("灰度方案定了");
  });

  it("anchors on the message this turn answers when no id is given", async () => {
    const source = fakeSource([row()]);
    mounted = await mount({ observe: source as never, routes: routesFor("oc_room", "om_anchor") });
    await mounted.tools
      .get("lark_transcript")!
      .execute({ mode: "around" }, toolExec(fakeAgent("session-1")));
    expect(source.calls).toEqual([{ mode: "around", chatId: "oc_room", messageId: "om_anchor" }]);
  });

  it("refuses a search with no query", async () => {
    const source = fakeSource([row()]);
    mounted = await mount({ observe: source as never, routes: routesFor("oc_room") });
    await expect(
      mounted.tools
        .get("lark_transcript")!
        .execute({ mode: "search" }, toolExec(fakeAgent("session-1"))),
    ).rejects.toThrow(/needs a query/);
  });

  it("refuses a turn with no room behind it", async () => {
    const source = fakeSource([row()]);
    const unbound = { chatOfSession: () => undefined } as unknown as RoutesService;
    mounted = await mount({ observe: source as never, routes: unbound });
    await expect(
      mounted.tools.get("lark_transcript")!.execute({}, toolExec(fakeAgent("session-unrouted"))),
    ).rejects.toThrow(/not bound to a room/);
  });

  it("refuses when this deployment collects nothing", async () => {
    mounted = await mount({ routes: routesFor("oc_room") });
    await expect(
      mounted.tools.get("lark_transcript")!.execute({}, toolExec(fakeAgent("session-1"))),
    ).rejects.toThrow(/collects no transcript/);
  });

  it("orders a search result oldest-first before trimming it", async () => {
    // `search` answers newest-first; the tool must hand the formatter reading
    // order, or a tight budget would keep the oldest matches and drop the newest.
    const source = fakeSource([
      row({ messageId: "om_2", createTime: 2_000, content: "第二条" }),
      row({ messageId: "om_1", createTime: 1_000, content: "第一条" }),
    ]);
    mounted = await mount({ observe: source as never, routes: routesFor("oc_room") });
    const value = (await mounted.tools
      .get("lark_transcript")!
      .execute({ mode: "search", query: "条" }, toolExec(fakeAgent("session-1")))) as {
      text: string;
    };
    // Both must be there first: `indexOf` answers -1 for a missing line, which
    // would satisfy an ordering assertion while the result had lost it.
    expect(value.text).toContain("第一条");
    expect(value.text).toContain("第二条");
    expect(value.text.indexOf("第一条")).toBeLessThan(value.text.indexOf("第二条"));
  });

  it("caps one message that is longer than the whole budget", () => {
    const text = formatTranscript([row({ content: "x".repeat(500) })], 100);
    expect(text.length).toBeLessThanOrEqual(100);
  });

  it("keeps the newest lines when the budget is tight", () => {
    const rows = [
      row({ messageId: "om_1", content: "a".repeat(40) }),
      row({ messageId: "om_2", content: "b".repeat(40) }),
      row({ messageId: "om_3", content: "c".repeat(40) }),
    ];
    const text = formatTranscript(rows, 90);
    expect(text).toContain("c".repeat(40));
    expect(text).not.toContain("a".repeat(40));
  });
});
