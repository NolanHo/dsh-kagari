/**
 * Session attention derivation: the hub reads the shell's status map instead
 * of detecting interactions itself, so these tests pin the ordering and the
 * title fallback that the panel depends on.
 */
import { describe, expect, it } from "vitest";
import {
  attentionLabel,
  deriveAttention,
  filterAttention,
  pendingSessions,
  type AttentionRow,
  type SessionListLike,
  type SessionStatusLike,
} from "../src/client/attention.ts";

const sessions: SessionListLike = {
  ids: ["s1", "s2", "s3"],
  byId: {
    s1: { sessionId: "s1", cwd: "/workspace/publish-check" },
    s2: { sessionId: "s2", cwd: "/workspace/inbox-refactor" },
    s3: { sessionId: "s3" },
  },
};

function statuses(
  entries: Array<[string, SessionStatusLike]>,
): ReadonlyMap<string, SessionStatusLike> {
  return new Map(entries);
}

describe("deriveAttention", () => {
  it("returns nothing without a status map", () => {
    expect(deriveAttention(undefined, sessions)).toEqual([]);
  });

  it("lists a pending interaction with its domain kind", () => {
    const rows = deriveAttention(
      statuses([["s1", { pendingInteraction: { key: "k", kind: "question", sessionId: "s1" } }]]),
      sessions,
    );
    expect(rows).toEqual([
      { sessionId: "s1", kind: "question", title: "publish-check", completion: false },
    ]);
  });

  it("prefers the pending interaction over an unread completion on the same Session", () => {
    const rows = deriveAttention(
      statuses([
        [
          "s1",
          {
            pendingInteraction: { key: "k", kind: "approval", sessionId: "s1" },
            completionUnread: true,
          },
        ],
      ]),
      sessions,
    );
    expect(rows.map((row) => row.kind)).toEqual(["approval"]);
  });

  it("orders approval, question, plan-review, then completions", () => {
    const rows = deriveAttention(
      statuses([
        ["s1", { completionUnread: true }],
        ["s2", { pendingInteraction: { key: "k", kind: "plan-review", sessionId: "s2" } }],
        ["s3", { pendingInteraction: { key: "k", kind: "question", sessionId: "s3" } }],
      ]),
      sessions,
    );
    expect(rows.map((row) => row.kind)).toEqual(["question", "plan-review", "completed"]);
  });

  it("drops subagent children: the human only sees top-level Sessions", () => {
    const withChild: SessionListLike = {
      ids: ["s1", "child"],
      byId: {
        s1: { sessionId: "s1", cwd: "/workspace/publish-check" },
        child: { sessionId: "child", parentSessionId: "s1", origin: "subagent" },
      },
    };
    const rows = deriveAttention(
      statuses([
        ["s1", { completionUnread: true }],
        ["child", { completionUnread: true }],
        ["child", { pendingInteraction: { key: "k", kind: "approval", sessionId: "child" } }],
      ]),
      withChild,
    );
    expect(rows.map((row) => row.sessionId)).toEqual(["s1"]);
  });

  it("falls back to a short id when the session has no cwd", () => {
    const rows = deriveAttention(
      statuses([["abcdef0123456789", { completionUnread: true }]]),
      sessions,
    );
    expect(rows[0]?.title).toBe("abcdef01…");
  });

  it("ignores idle sessions with no interaction and no unread completion", () => {
    const rows = deriveAttention(statuses([["s1", { running: true }]]), sessions);
    expect(rows).toEqual([]);
  });
});

describe("attentionLabel", () => {
  it("names every kind the shell can produce", () => {
    expect(attentionLabel("approval")).toBe("等待审批");
    expect(attentionLabel("question")).toBe("等待回答");
    expect(attentionLabel("plan-review")).toBe("计划待审");
    expect(attentionLabel("completed")).toBe("跑完了，还没看");
  });

  it("passes an unknown domain kind through unchanged", () => {
    expect(attentionLabel("custom-kind")).toBe("custom-kind");
  });
});

describe("filterAttention", () => {
  const rows: AttentionRow[] = [
    { sessionId: "s1", kind: "completed", title: "publish-check", completion: true },
    { sessionId: "s2", kind: "question", title: "inbox-refactor", completion: false },
  ];

  it("never renders the shell's own completion row: the durable entry owns it", () => {
    // The entry that the settle window delayed may not exist yet; showing the
    // native row would put "跑完了" in front of the human on every turn end.
    expect(filterAttention(rows, [])).toEqual([rows[1]]);
    expect(filterAttention(rows, [{ status: "unread", link: { sessionId: "s1" } }])).toEqual([
      rows[1],
    ]);
    expect(filterAttention(rows, [{ status: "read", link: { sessionId: "s1" } }])).toEqual([
      rows[1],
    ]);
  });

  it("drops an interaction row an unread entry already speaks for", () => {
    expect(filterAttention([rows[1]], [{ status: "unread", link: { sessionId: "s2" } }])).toEqual(
      [],
    );
  });

  it("keeps an interaction row while its entry is read, archived, or absent", () => {
    expect(
      filterAttention(
        [rows[1]],
        [
          { status: "read", link: { sessionId: "s2" } },
          { status: "archived", link: { sessionId: "s2" } },
        ],
      ),
    ).toEqual([rows[1]]);
    expect(filterAttention([rows[1]], [{ status: "read", link: { url: "https://x" } }])).toEqual([
      rows[1],
    ]);
  });
});

describe("pendingSessions", () => {
  it("maps each Session to the highest sequence among its unread entries", () => {
    expect(
      pendingSessions([
        { status: "unread", seq: 10, link: { sessionId: "s1" } },
        { status: "unread", seq: 30, link: { sessionId: "s1" } },
        { status: "read", seq: 99, link: { sessionId: "s2" } },
        { status: "archived", seq: 99, link: { sessionId: "s3" } },
        { status: "unread", seq: 5, link: { url: "https://example.com" } },
        { status: "unread", seq: 5 },
      ]),
    ).toEqual(new Map([["s1", 30]]));
  });

  it("changes the token when another entry arrives for a visible Session", () => {
    const before = pendingSessions([{ status: "unread", seq: 10, link: { sessionId: "s1" } }]);
    const after = pendingSessions([
      { status: "unread", seq: 10, link: { sessionId: "s1" } },
      { status: "unread", seq: 11, link: { sessionId: "s1" } },
    ]);
    expect(before.has("s1")).toBe(true);
    expect(after.get("s1")).not.toBe(before.get("s1"));
  });

  it("advances the pending stamp when an older item is re-marked unread with a higher updatedSeq", () => {
    const before = pendingSessions([
      { status: "unread", seq: 30, updatedSeq: 30, link: { sessionId: "s1" } },
      { status: "read", seq: 10, updatedSeq: 35, link: { sessionId: "s1" } },
    ]);
    const after = pendingSessions([
      { status: "unread", seq: 30, updatedSeq: 30, link: { sessionId: "s1" } },
      { status: "unread", seq: 10, updatedSeq: 42, link: { sessionId: "s1" } },
    ]);
    expect(before.get("s1")).toBe(30);
    expect(after.get("s1")).toBe(42);
  });

  it("answers nothing when every entry is settled", () => {
    expect(
      pendingSessions([
        { status: "read", seq: 1, link: { sessionId: "s1" } },
        { status: "archived", seq: 2, link: { sessionId: "s2" } },
      ]).size,
    ).toBe(0);
  });
});
