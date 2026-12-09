/**
 * Pins the recall pipeline: the corpus predicates it asks the index for, the
 * verification that a fragment really lands in the projected transcript, the
 * fragment budget, and the expansion of one anchor into its turn.
 *
 * The engine double is document-driven: one list of events serves search and
 * the bounded read, so a test cannot accidentally assert a hit the expansion
 * could never show.
 */
import { describe, expect, it, vi } from "vitest";
import {
  clampLimit,
  clampText,
  expandRecall,
  locateTurn,
  RecallInputError,
  searchRecall,
  RECALL_DEFAULT_LIMIT,
  RECALL_MAX_LIMIT,
} from "../src/host/recall.ts";
import type {
  RecallEventReadRequest,
  RecallEventSearchRequest,
  RecallQueryEngine,
  RecallSessionSearchRequest,
  RecallEventWindowLike,
} from "../src/host/session-query.ts";
import { projectRecall } from "../src/shared/projection.ts";

/** One indexed event the double serves to search and to the bounded read. */
interface Doc {
  /** Owning session. */
  readonly sessionId: string;
  /** Event seq. */
  readonly seq: number;
  /** Event type. */
  readonly type: string;
  /** The event's semantic text, which is also the search hit text. */
  readonly text: string;
  /** Folded surface; defaults to `current`. */
  readonly surface?: string;
  /** Working directory of the owning session; defaults to `/work/a`. */
  readonly cwd?: string;
  /** Source kind of a `user/message`; defaults to the human source. */
  readonly sourceKind?: string;
}

/**
 * Build one raw window around a document, as `readEvent` would return it.
 * @param doc - the indexed event.
 * @returns a window that projects into a visible record for that event.
 */
function windowFor(doc: Doc): RecallEventWindowLike {
  const event =
    doc.type === "user/message"
      ? {
          type: doc.type,
          seq: doc.seq,
          time: 1_700_000_000_000 + doc.seq,
          surfaceOp: "append",
          data: {
            source: { kind: doc.sourceKind ?? "user" },
            content: [{ type: "text", text: doc.text }],
          },
        }
      : {
          type: doc.type,
          seq: doc.seq,
          time: 1_700_000_000_000 + doc.seq,
          surfaceOp: "append",
          data: { turn: 1, step: 0, message: { content: [{ type: "text", text: doc.text }] } },
        };
  const start = Math.max(0, doc.seq - 2);
  const events = [
    { type: "turn/start", seq: start, time: 1_700_000_000_000 + start, data: { turn: 1 } },
    event,
  ];
  return {
    session: { id: doc.sessionId, cwd: doc.cwd ?? "/work/a", createdAt: 1_700_000_000_000 },
    target: event,
    events,
    startSeq: start,
    endSeq: doc.seq,
  };
}

/**
 * Build an engine double over one event list.
 * @param docs - every indexed event the double knows.
 * @param overrides - per-test replacements for individual members.
 * @returns the engine double.
 */
function makeEngine(
  docs: readonly Doc[],
  overrides: Partial<RecallQueryEngine> = {},
): RecallQueryEngine {
  /** Documents of one session, ranked in list order. */
  const docsOf = (sessionId: string): Doc[] => docs.filter((doc) => doc.sessionId === sessionId);
  const sessions = [...new Set(docs.map((doc) => doc.sessionId))];
  return {
    searchSessions: vi.fn(async (_request: RecallSessionSearchRequest) => ({
      items: sessions.map((sessionId) => {
        const first = docsOf(sessionId)[0]!;
        return {
          header: { id: sessionId, cwd: first.cwd ?? "/work/a", createdAt: 1_700_000_000_000 },
          live: false,
          persisted: true,
          bestMatch: {
            sessionId,
            seq: first.seq,
            type: first.type,
            time: 1_700_000_000_000 + first.seq,
            surface: first.surface ?? "current",
            snippet: first.text,
          },
        };
      }),
    })),
    searchEvents: vi.fn(async (request: RecallEventSearchRequest) => ({
      items: docsOf(request.sessionId).map((doc) => ({
        sessionId: doc.sessionId,
        seq: doc.seq,
        type: doc.type,
        time: 1_700_000_000_000 + doc.seq,
        surface: doc.surface ?? "current",
        snippet: doc.text,
      })),
    })),
    readEvent: vi.fn(async (request: RecallEventReadRequest) => {
      const doc = docs.find(
        (entry) => entry.sessionId === request.sessionId && entry.seq === request.seq,
      );
      if (doc === undefined) throw new Error(`no event at ${request.sessionId}:${request.seq}`);
      return windowFor(doc);
    }),
    ...overrides,
  } as RecallQueryEngine;
}

/** One human user message. */
function userDoc(seq: number, text: string, sessionId = "s-1", extra: Partial<Doc> = {}): Doc {
  return { sessionId, seq, type: "user/message", text, ...extra };
}

/** One assistant message. */
function assistantDoc(seq: number, text: string, sessionId = "s-1"): Doc {
  return { sessionId, seq, type: "assistant/message", text };
}

describe("fragment budget", () => {
  it("defaults, floors, and caps the requested limit", () => {
    expect(clampLimit(undefined)).toBe(RECALL_DEFAULT_LIMIT);
    expect(clampLimit(Number.NaN)).toBe(RECALL_DEFAULT_LIMIT);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(99)).toBe(RECALL_MAX_LIMIT);
  });

  it("cuts an excerpt without leaving a dangling high surrogate", () => {
    expect(clampText("  short  ")).toBe("short");
    const emoji = "😀";
    const danglingHigh = /[\uD800-\uDBFF]$/;

    // An even cut lands on a complete pair: nothing is dropped.
    const even = clampText(emoji.repeat(1_000));
    expect(even.endsWith("…")).toBe(true);
    expect(even.length).toBe(801);
    expect(danglingHigh.test(even.slice(0, -1))).toBe(false);

    // An odd cut would split the last pair, so the half character is dropped.
    const odd = clampText(`a${emoji.repeat(1_000)}`);
    expect(odd.endsWith("…")).toBe(true);
    expect(odd.length).toBe(800);
    expect(danglingHigh.test(odd.slice(0, -1))).toBe(false);
  });
});

describe("searchRecall", () => {
  it("asks for the two speaking sides on the current surface only", async () => {
    const search = makeEngine([userDoc(7, "pool leak was idle timeout")]);
    const result = await searchRecall(search, {
      query: "pool leak",
      scope: "session",
      session: "s-1",
    });

    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({ sessionId: "s-1", seq: 7, speaker: "user" });
    const request = (search.searchEvents as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as RecallEventSearchRequest;
    expect(request.sessionId).toBe("s-1");
    expect(request.filters).toEqual([
      { kind: "type", values: ["user/message", "assistant/message"] },
      { kind: "surface", values: ["current"] },
    ]);
  });

  it("drops hits that are not a speaking side", async () => {
    const search = makeEngine([
      { sessionId: "s-1", seq: 1, type: "tool/result", text: "pool leak in a stack trace" },
      assistantDoc(2, "the pool leak answer"),
    ]);
    const result = await searchRecall(search, {
      query: "pool leak",
      scope: "session",
      session: "s-1",
    });
    expect(result.hits.map((item) => item.speaker)).toEqual(["assistant"]);
  });

  it("drops a match that never projects into the transcript, such as injected context", async () => {
    const search = makeEngine([
      userDoc(1, "project instructions that nobody typed", "s-1", { sourceKind: "context" }),
      userDoc(2, "the instructions I actually typed out"),
    ]);
    const result = await searchRecall(search, {
      query: "instructions",
      scope: "session",
      session: "s-1",
    });
    expect(result.hits.map((hit) => hit.seq)).toEqual([2]);
    expect(result.unprojectable).toBe(1);
    expect(result.truncated).toBe(true);
  });

  it("refuses the workspace scope without a cwd and the session scope without a session", async () => {
    const search = makeEngine([]);
    await expect(searchRecall(search, { query: "x", scope: "workspace" })).rejects.toMatchObject({
      code: "RECALL_CWD_REQUIRED",
    });
    await expect(searchRecall(search, { query: "x", scope: "session" })).rejects.toMatchObject({
      code: "RECALL_SESSION_REQUIRED",
    });
  });

  it("passes a cwd session filter and searches the ranked candidates", async () => {
    const search = makeEngine([userDoc(10, "from s-1", "s-1"), userDoc(11, "from s-2", "s-2")]);
    const result = await searchRecall(search, {
      query: "from",
      scope: "workspace",
      cwd: "/work/a",
      limit: 2,
    });

    const request = (search.searchSessions as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as RecallSessionSearchRequest;
    expect(request.sessionFilters).toEqual([{ kind: "cwd", values: ["/work/a"] }]);
    expect(result.hits.map((item) => item.sessionId)).toEqual(["s-1", "s-2"]);
  });

  it("falls back to the ranked best match only when it too projects", async () => {
    const docs = [userDoc(42, "recovered from best match")];
    const search = makeEngine(docs, {
      searchEvents: vi.fn(async (_request: RecallEventSearchRequest) => ({ items: [] })),
    });
    const result = await searchRecall(search, { query: "recovered", scope: "all" });
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({ sessionId: "s-1", seq: 42, cwd: "/work/a" });
  });

  it("reports truncation when the budget leaves matches behind", async () => {
    const search = makeEngine([userDoc(1, "alpha"), userDoc(2, "beta"), userDoc(3, "gamma")]);
    const result = await searchRecall(search, {
      query: "alpha",
      scope: "session",
      session: "s-1",
      limit: 1,
    });
    expect(result.hits).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });

  it("drops a shadowed copy even when the provider ignores the surface filter", async () => {
    const search = makeEngine([userDoc(2, "current")], {
      searchEvents: vi.fn(async (_request: RecallEventSearchRequest) => ({
        items: [
          {
            sessionId: "s-1",
            seq: 1,
            type: "user/message",
            time: 1,
            surface: "shadowed",
            snippet: "replaced by compaction",
          },
          {
            sessionId: "s-1",
            seq: 2,
            type: "user/message",
            time: 2,
            surface: "current",
            snippet: "current",
          },
        ],
      })),
    });
    const result = await searchRecall(search, {
      query: "current",
      scope: "session",
      session: "s-1",
    });
    expect(result.hits.map((item) => item.seq)).toEqual([2]);
  });

  it("drops a hit whose surface the provider never reports", async () => {
    const search = makeEngine([], {
      searchEvents: vi.fn(async (_request: RecallEventSearchRequest) => ({
        items: [
          { sessionId: "s-1", seq: 1, type: "user/message", time: 1, snippet: "unverifiable" },
        ],
      })),
    });
    const result = await searchRecall(search, { query: "q", scope: "session", session: "s-1" });
    expect(result.hits).toEqual([]);
  });

  it("reports truncation when ranked candidates were left unexpanded", async () => {
    const docs = Array.from({ length: 13 }, (_, index) =>
      userDoc(index + 1, `text ${index + 1}`, `s-${index + 1}`),
    );
    const result = await searchRecall(makeEngine(docs), { query: "text", scope: "all", limit: 10 });
    expect(result.hits).toHaveLength(10);
    expect(result.truncated).toBe(true);
  });

  it("verifies multi-word queries with non-adjacent tokens and frames the matched terms", async () => {
    const prefix = "a".repeat(600);
    const suffix = "z".repeat(600);
    const body = `${prefix} the connection pool hit an idle timeout after 30s ${suffix}`;
    const search = makeEngine([assistantDoc(5, body, "s-1")]);

    const result = await searchRecall(search, {
      query: "Connection timeout",
      scope: "session",
      session: "s-1",
    });
    expect(result.unprojectable).toBe(0);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.text.toLowerCase()).toContain("connection");
    expect(result.hits[0]?.text.toLowerCase()).toContain("timeout");
  });

  it("preserves quoted phrases and drops hits missing any required token", async () => {
    const search = makeEngine([
      assistantDoc(1, "the pool had a timeout and a separate leak", "s-1"),
      assistantDoc(2, "the pool leak caused a timeout", "s-1"),
      assistantDoc(3, "checking the pool leak only", "s-1"),
    ]);

    const result = await searchRecall(search, {
      query: '"pool leak" timeout',
      scope: "session",
      session: "s-1",
    });
    expect(result.hits.map((hit) => hit.seq)).toEqual([2]);
    expect(result.unprojectable).toBe(2);
  });

  it("anchors the excerpt on the densest cluster of matching tokens", async () => {
    const filler = "x".repeat(950);
    const text = `pool mentioned early ${filler} later the pool hit a timeout here`;
    const search = makeEngine([userDoc(3, text, "s-1")]);

    const result = await searchRecall(search, {
      query: "pool timeout",
      scope: "session",
      session: "s-1",
    });
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.text).toContain("pool hit a timeout");
  });

  it("backfills verified hits from later ranked sessions when earlier ones are unprojectable", async () => {
    const docs = [
      userDoc(1, "instructions injected one", "s-1", { sourceKind: "context" }),
      userDoc(2, "instructions injected two", "s-2", { sourceKind: "context" }),
      userDoc(3, "instructions injected three", "s-3", { sourceKind: "context" }),
      userDoc(4, "instructions typed in session four", "s-4"),
      userDoc(5, "instructions typed in session five", "s-5"),
    ];
    const result = await searchRecall(makeEngine(docs), {
      query: "instructions",
      scope: "all",
      limit: 2,
    });
    expect(result.hits.map((hit) => hit.sessionId)).toEqual(["s-4", "s-5"]);
    expect(result.unprojectable).toBe(3);
    expect(result.truncated).toBe(true);
  });

  it("caps session scanning while backfilling when many sessions are unprojectable", async () => {
    const docs = [
      ...Array.from({ length: 13 }, (_, index) =>
        userDoc(index + 1, "instructions injected", `s-${index + 1}`, { sourceKind: "context" }),
      ),
      userDoc(14, "instructions real human text", "s-14"),
    ];
    const engine = makeEngine(docs);
    const result = await searchRecall(engine, {
      query: "instructions",
      scope: "all",
      limit: 2,
    });
    expect(result.hits).toEqual([]);
    expect(result.unprojectable).toBe(12);
    expect(result.truncated).toBe(true);
    expect((engine.searchEvents as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(12);
  });

  it("reports truncation when an expanded session had more event pages", async () => {
    const search = makeEngine([userDoc(1, "x")], {
      searchEvents: vi.fn(async (_request: RecallEventSearchRequest) => ({
        items: [
          {
            sessionId: "s-1",
            seq: 1,
            type: "user/message",
            time: 1,
            surface: "current",
            snippet: "x",
          },
        ],
        nextCursor: "page-2",
      })),
    });
    const result = await searchRecall(search, { query: "x", scope: "session", session: "s-1" });
    expect(result.hits).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });

  it("never repeats one event across the merged result", async () => {
    const search = makeEngine([userDoc(1, "same"), userDoc(1, "same")]);
    const result = await searchRecall(search, { query: "same", scope: "all" });
    expect(result.hits).toHaveLength(1);
  });

  it("paginates scope=session across nextCursor when unprojectable hits drop out", async () => {
    const docs = [
      userDoc(1, "needle injected 1", "s-1", { sourceKind: "context" }),
      userDoc(2, "needle injected 2", "s-1", { sourceKind: "context" }),
      userDoc(3, "needle real 1", "s-1"),
      userDoc(4, "needle real 2", "s-1"),
    ];
    const pages: Record<string, { seqs: number[]; nextCursor?: string }> = {
      first: { seqs: [1, 2], nextCursor: "p2" },
      p2: { seqs: [3], nextCursor: "p3" },
      p3: { seqs: [4] },
    };
    const searchEvents = vi.fn(async (request: RecallEventSearchRequest) => {
      const page = pages[request.cursor ?? "first"]!;
      return {
        items: page.seqs.map((seq) => {
          const doc = docs.find((entry) => entry.seq === seq)!;
          return {
            sessionId: doc.sessionId,
            seq: doc.seq,
            type: doc.type,
            time: 1_700_000_000_000 + doc.seq,
            surface: "current",
            snippet: doc.text,
          };
        }),
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      };
    });
    const result = await searchRecall(makeEngine(docs, { searchEvents }), {
      query: "needle",
      scope: "session",
      session: "s-1",
      limit: 2,
    });
    expect(result.hits.map((hit) => hit.seq)).toEqual([3, 4]);
    expect(result.unprojectable).toBe(2);
    expect(searchEvents).toHaveBeenCalledTimes(3);
  });

  it("caps scope=session pagination at 10 pages when every page is unprojectable", async () => {
    const docs = Array.from({ length: 12 }, (_, idx) =>
      userDoc(idx + 1, "needle injected", "s-1", { sourceKind: "context" }),
    );
    const searchEvents = vi.fn(async (request: RecallEventSearchRequest) => {
      const pageNum = request.cursor === undefined ? 0 : Number(request.cursor);
      const doc = docs[pageNum]!;
      return {
        items: [
          {
            sessionId: "s-1",
            seq: doc.seq,
            type: doc.type,
            time: 1_700_000_000_000 + doc.seq,
            surface: "current",
            snippet: doc.text,
          },
        ],
        nextCursor: pageNum + 1 < docs.length ? String(pageNum + 1) : undefined,
      };
    });
    const result = await searchRecall(makeEngine(docs, { searchEvents }), {
      query: "needle",
      scope: "session",
      session: "s-1",
      limit: 2,
    });
    expect(result.hits).toEqual([]);
    expect(result.unprojectable).toBe(10);
    expect(result.truncated).toBe(true);
    expect(searchEvents).toHaveBeenCalledTimes(10);
  });
});

describe("expandRecall", () => {
  /** Raw window carrying one whole turn, anchor on the assistant record. */
  const window = {
    session: { id: "s-1", cwd: "/work/a", createdAt: 1_700_000_000_000 },
    target: { type: "assistant/message", seq: 5, time: 5, surfaceOp: "append", data: {} },
    events: [
      { type: "turn/start", seq: 3, time: 3, data: { turn: 3 } },
      {
        type: "user/message",
        seq: 4,
        time: 4,
        surfaceOp: "append",
        data: {
          source: { kind: "user" },
          content: [{ type: "text", text: "why does the pool leak" }],
        },
      },
      {
        type: "assistant/message",
        seq: 5,
        time: 5,
        surfaceOp: "append",
        data: { turn: 3, step: 0, message: { content: [{ type: "text", text: "idle timeout" }] } },
      },
      {
        type: "tool/result",
        seq: 6,
        time: 6,
        data: { content: [{ type: "text", text: "noise" }] },
      },
    ],
    startSeq: 3,
    endSeq: 6,
  };

  it("projects the turn that holds the anchor and never the tool noise", async () => {
    const search = makeEngine([], { readEvent: vi.fn(async () => window) });
    const expansion = await expandRecall(search, { session: "s-1", seq: 5 });
    expect(expansion.turn.turn).toBe(3);
    expect(expansion.turn.records.map((record) => record.kind)).toEqual(["user", "assistant"]);
    expect(expansion).toMatchObject({
      sessionId: "s-1",
      cwd: "/work/a",
      anchorSeq: 5,
      startSeq: 3,
      endSeq: 6,
    });
  });

  it("keeps every assistant record of the turn so a fragment stays verifiable", async () => {
    const twoSteps = {
      ...window,
      target: { type: "assistant/message", seq: 6, time: 6, surfaceOp: "append", data: {} },
      events: [
        ...window.events.slice(0, 3),
        {
          type: "assistant/message",
          seq: 6,
          time: 6,
          surfaceOp: "append",
          data: {
            turn: 3,
            step: 1,
            message: { content: [{ type: "text", text: "second step says more" }] },
          },
        },
      ],
      endSeq: 6,
    };
    const expansion = await expandRecall(
      makeEngine([], { readEvent: vi.fn(async () => twoSteps) }),
      { session: "s-1", seq: 6 },
    );
    expect(
      expansion.turn.records
        .filter((record) => record.kind === "assistant")
        .map((record) => record.text),
    ).toEqual(["idle timeout", "second step says more"]);
  });

  it("asks for a bounded window around the anchor", async () => {
    const readEvent = vi.fn(async () => window);
    await expandRecall(makeEngine([], { readEvent }), { session: "s-1", seq: 5 });
    expect(readEvent).toHaveBeenCalledWith(
      { sessionId: "s-1", seq: 5, before: 35, after: 14 },
      undefined,
    );
  });

  it("retries inside a smaller window when the deployment caps reads", async () => {
    const calls: number[] = [];
    const readEvent = vi.fn(async (request: { before?: number }) => {
      calls.push(request.before ?? 0);
      if ((request.before ?? 0) > 20) throw new Error("session-query: read window exceeds the cap");
      return window;
    });
    const expansion = await expandRecall(makeEngine([], { readEvent }), { session: "s-1", seq: 5 });
    expect(expansion.turn.records.some((record) => record.seq === 5)).toBe(true);
    expect(calls).toEqual([35, 10]);
  });

  it("fails with a stable code when the window projects no turn", async () => {
    const empty = { ...window, events: [] };
    await expect(
      expandRecall(makeEngine([], { readEvent: vi.fn(async () => empty) }), {
        session: "s-1",
        seq: 5,
      }),
    ).rejects.toBeInstanceOf(RecallInputError);
  });
});

describe("locateTurn", () => {
  /** Minimal projected turns for anchor resolution. */
  const turns = projectRecall([
    { type: "event", event: { type: "turn/start", seq: 1, data: { turn: 1 } } },
    {
      type: "event",
      event: {
        type: "user/message",
        seq: 2,
        surfaceOp: "append",
        data: { source: { kind: "user" }, content: [{ type: "text", text: "q1" }] },
      },
    },
    { type: "event", event: { type: "turn/start", seq: 9, data: { turn: 2 } } },
    {
      type: "event",
      event: {
        type: "user/message",
        seq: 10,
        surfaceOp: "append",
        data: { source: { kind: "user" }, content: [{ type: "text", text: "q2" }] },
      },
    },
  ]);

  it("prefers the record that carries the anchor", () => {
    expect(locateTurn(turns, 10)?.turn).toBe(2);
  });

  it("returns nothing when no record carries the anchor", () => {
    expect(locateTurn(turns, 11)).toBeUndefined();
    expect(locateTurn(turns, 3)).toBeUndefined();
  });
});
