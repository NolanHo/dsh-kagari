/**
 * Pins the model-facing surface of `session_recall`: the argument contract the
 * schema promises, the two call shapes, the stable degradation when the index
 * is missing, and the rendered text a model actually reads.
 */
import { describe, expect, it, vi } from "vitest";
import type { RecallQueryEngine } from "../src/host/session-query.ts";
import {
  createRecallTool,
  RECALL_OUTPUT_MAX,
  renderExpansion,
  renderSearch,
  validateArgs,
} from "../src/host/tool.ts";

/** Build one engine double whose event search answers a single user hit. */
function engine(): RecallQueryEngine {
  return {
    searchSessions: vi.fn(async () => ({
      items: [
        {
          header: { id: "s-1", cwd: "/work/a", createdAt: 1_700_000_000_000 },
          live: false,
          persisted: true,
          bestMatch: {
            sessionId: "s-1",
            seq: 4,
            type: "user/message",
            time: 4,
            surface: "current",
            snippet: "idle timeout",
          },
        },
      ],
    })),
    searchEvents: vi.fn(async () => ({
      items: [
        {
          sessionId: "s-1",
          seq: 4,
          type: "user/message",
          time: 1_700_000_000_004,
          surface: "current",
          snippet: "the pool leak was idle timeout",
        },
      ],
    })),
    readEvent: vi.fn(async () => ({
      session: { id: "s-1", cwd: "/work/a", createdAt: 1_700_000_000_000 },
      target: { type: "assistant/message", seq: 5, time: 5, surfaceOp: "append", data: {} },
      events: [
        { type: "turn/start", seq: 3, time: 3, data: { turn: 3 } },
        {
          type: "user/message",
          seq: 4,
          time: 4,
          surfaceOp: "append",
          data: { source: { kind: "user" }, content: [{ type: "text", text: "why" }] },
        },
        {
          type: "assistant/message",
          seq: 5,
          time: 5,
          surfaceOp: "append",
          data: {
            turn: 3,
            step: 0,
            message: { content: [{ type: "text", text: "idle timeout" }] },
          },
        },
      ],
      startSeq: 3,
      endSeq: 5,
    })),
  } as RecallQueryEngine;
}

describe("validateArgs", () => {
  it("defaults scope to all and limit to five", () => {
    expect(validateArgs({ query: "pool" })).toEqual({ query: "pool", scope: "all", limit: 5 });
  });

  it("caps an oversized limit instead of rejecting it", () => {
    expect(validateArgs({ query: "pool", limit: 40 }).limit).toBe(10);
  });

  it("requires a query for search and a session for expansion", () => {
    expect(() => validateArgs({})).toThrowError(/RECALL_QUERY_REQUIRED/);
    expect(() => validateArgs({ seq: 4 })).toThrowError(/RECALL_SESSION_REQUIRED/);
  });

  it("rejects mistyped values with the args code", () => {
    expect(() => validateArgs(null)).toThrowError(/RECALL_ARGS_INVALID/);
    expect(() => validateArgs({ query: "x", scope: "everything" })).toThrowError(
      /RECALL_ARGS_INVALID/,
    );
    expect(() => validateArgs({ query: "x", seq: -1 })).toThrowError(/RECALL_ARGS_INVALID/);
    expect(() => validateArgs({ query: "   " })).toThrowError(/RECALL_ARGS_INVALID/);
    expect(() => validateArgs({ query: "x", tunnel: true })).toThrowError(/RECALL_ARGS_INVALID/);
  });
});

describe("rendering", () => {
  it("names the query, the scope, and the anchor of every fragment", () => {
    const text = renderSearch("pool leak", "all", {
      hits: [
        {
          sessionId: "s-1",
          seq: 4,
          time: 1_700_000_000_000,
          speaker: "user",
          text: "the pool leak was idle timeout",
          cwd: "/work/a",
        },
      ],
      truncated: false,
      unprojectable: 0,
      failed: 0,
    });
    expect(text).toContain('recall "pool leak" · scope=all · 1 hit(s)');
    expect(text).toContain("seq 4 · user");
    expect(text).toContain("2023-11-14T22:13:20.000Z");
    expect(text).toContain("session s-1");
    expect(text).toContain('{"session":"<sessionId>","seq":<seq>}');
  });

  it("does not present a failed verification as a negative answer", () => {
    const text = renderSearch("pool", "all", {
      hits: [],
      truncated: true,
      unprojectable: 1,
      failed: 2,
    });
    expect(text).toContain("could not be verified");
    expect(text).not.toContain("Nothing in what the human or the assistant said");
  });

  it("keeps the anchor record when an earlier record is longer than the budget", () => {
    const long = "x".repeat(9000);
    const text = renderExpansion({
      sessionId: "s-1",
      turn: {
        turn: 2,
        records: [
          { kind: "assistant", seq: 1, text: long },
          { kind: "assistant", seq: 2, text: "ANCHOR_NEEDLE lives here" },
        ],
      },
      startSeq: 1,
      endSeq: 2,
      anchorSeq: 2,
    });
    expect(text).toContain("ANCHOR_NEEDLE");
    expect(text).toContain("omitted seq 1");
  });

  it("clips an oversized anchor to the UTF-8 byte budget instead of dropping it", () => {
    const hugeCjk = `ANCHOR_PREFIX ${"测".repeat(4_000)}`;
    const text = renderExpansion({
      sessionId: "s-1",
      turn: {
        turn: 4,
        records: [
          { kind: "user", seq: 10, text: "question" },
          { kind: "assistant", seq: 11, text: hugeCjk },
        ],
      },
      startSeq: 10,
      endSeq: 11,
      anchorSeq: 11,
    });
    expect(text).toContain("assistant · seq 11");
    expect(text).toContain("ANCHOR_PREFIX");
    expect(text).toContain("[truncated: anchor exceeds output budget]");
    expect(text).not.toContain("omitted seq 11");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(RECALL_OUTPUT_MAX + 128);
  });

  it("explains an empty result instead of looking broken", () => {
    expect(
      renderSearch("nothing", "session", {
        hits: [],
        truncated: false,
        unprojectable: 0,
        failed: 0,
      }),
    ).toContain("No fragment matched");
  });

  it("renders an expanded turn with its speakers and seqs", () => {
    const text = renderExpansion({
      sessionId: "s-1",
      turn: {
        turn: 3,
        records: [
          { kind: "user", seq: 4, text: "why" },
          { kind: "assistant", seq: 5, text: "idle timeout" },
        ],
      },
      startSeq: 3,
      endSeq: 5,
      anchorSeq: 5,
    });
    expect(text).toContain("expand turn 3");
    expect(text).toContain("user · seq 4");
    expect(text).toContain("assistant · seq 5");
  });
});

describe("createRecallTool", () => {
  it("publishes the schema a model reads and never throws", async () => {
    const tool = createRecallTool(() => engine());
    expect(tool.name).toBe("session_recall");
    expect(tool.parameters).toMatchObject({ type: "object", additionalProperties: false });
    expect(tool.isConcurrencySafe?.({})).toBe(true);
    const text = await tool.execute({ query: "pool leak" }, {});
    expect(text).toContain('recall "pool leak"');
    expect(tool.output.render({}, text)).toEqual([{ type: "text", text }]);
  });

  it("expands when given an anchor instead of searching", async () => {
    const search = engine();
    const tool = createRecallTool(() => search);
    const text = await tool.execute({ session: "s-1", seq: 5 }, {});
    expect(text).toContain("expand turn 3");
    expect(search.searchSessions).not.toHaveBeenCalled();
    expect(search.searchEvents).not.toHaveBeenCalled();
  });

  it("degrades to a stable code when the deployment has no index", async () => {
    const tool = createRecallTool(() => undefined);
    expect(await tool.execute({ query: "x" }, {})).toContain("RECALL_UNAVAILABLE");
  });

  it("reports bad arguments as text rather than a tool crash", async () => {
    const tool = createRecallTool(() => engine());
    expect(await tool.execute({}, {})).toContain("RECALL_QUERY_REQUIRED");
    expect(await tool.execute({ query: "x", scope: "workspace" }, {})).toContain(
      "RECALL_CWD_REQUIRED",
    );
  });

  it("sanitizes an unexpected engine failure", async () => {
    const failing = engine();
    failing.searchEvents = vi.fn(async () => {
      throw new Error("sqlite disk image is malformed");
    });
    const tool = createRecallTool(() => failing);
    const text = await tool.execute({ query: "x", scope: "session", session: "s-1" }, {});
    expect(text).toContain("RECALL_FAILED");
    expect(text).not.toContain("malformed");
  });
});
