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
    s1: { sessionId: "s1", cwd: "/root/code/publish-check" },
    s2: { sessionId: "s2", cwd: "/root/code/inbox-refactor" },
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
        s1: { sessionId: "s1", cwd: "/root/code/publish-check" },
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

  it("drops the live row an unread durable entry already speaks for", () => {
    expect(filterAttention(rows, [{ status: "unread", link: { sessionId: "s1" } }])).toEqual([
      rows[1],
    ]);
  });

  it("drops a completion row even when its entry is already read or archived", () => {
    // Reading the durable row is the human saying they saw the completion, so
    // the live row must not put the same Session back in the unread tab.
    expect(
      filterAttention(rows, [
        { status: "read", link: { sessionId: "s1" } },
        { status: "archived", link: { sessionId: "s2" } },
      ]),
    ).toEqual([rows[1]]);
  });

  it("keeps an interaction row covered only by a read or archived entry", () => {
    expect(filterAttention([rows[1]], [{ status: "read", link: { sessionId: "s2" } }])).toEqual([
      rows[1],
    ]);
    expect(filterAttention([rows[1]], [{ status: "unread", link: { sessionId: "s2" } }])).toEqual(
      [],
    );
  });

  it("ignores entries that point at no Session", () => {
    expect(
      filterAttention(rows, [{ status: "unread", link: { url: "https://example.com" } }]),
    ).toEqual(rows);
  });
});

describe("pendingSessions", () => {
  it("maps each Session to the newest stamp among its unread entries", () => {
    expect(
      pendingSessions([
        { status: "unread", updatedAt: 10, link: { sessionId: "s1" } },
        { status: "unread", updatedAt: 30, link: { sessionId: "s1" } },
        { status: "read", updatedAt: 99, link: { sessionId: "s2" } },
        { status: "archived", updatedAt: 99, link: { sessionId: "s3" } },
        { status: "unread", updatedAt: 5, link: { url: "https://example.com" } },
        { status: "unread", updatedAt: 5 },
      ]),
    ).toEqual(new Map([["s1", 30]]));
  });

  it("changes the token when another entry arrives for a visible Session", () => {
    const before = pendingSessions([
      { status: "unread", updatedAt: 10, link: { sessionId: "s1" } },
    ]);
    const after = pendingSessions([
      { status: "unread", updatedAt: 10, link: { sessionId: "s1" } },
      { status: "unread", updatedAt: 40, link: { sessionId: "s1" } },
    ]);
    // The flag stays "pending"; only the token tells the watcher something new
    // turned up while the Session never stopped being visible.
    expect(before.has("s1")).toBe(true);
    expect(after.has("s1")).toBe(true);
    expect(after.get("s1")).not.toBe(before.get("s1"));
  });

  it("answers nothing when every entry is settled", () => {
    expect(
      pendingSessions([
        { status: "read", link: { sessionId: "s1" } },
        { status: "archived", link: { sessionId: "s2" } },
      ]).size,
    ).toBe(0);
  });
});
