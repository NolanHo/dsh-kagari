/**
 * Session→entry mapping: what reaches the human and what stays out. The
 * cases that matter are the ones easy to get wrong — a subagent child, the
 * human's own stop, and a failure whose message must survive.
 */
import { describe, expect, it } from "vitest";
import {
  entryForEvent,
  extractAssistantSnippet,
  formatSessionHeadline,
  isChild,
  sessionLabel,
  stripMarkdownForNotification,
  type SessionLike,
  type SessionEventLike,
} from "../src/session/map.ts";

const session: SessionLike = { id: "s1", header: { cwd: "/workspace/inbox" } };
const child: SessionLike = { id: "c1", header: { cwd: "/workspace/inbox", origin: "subagent" } };
const side: SessionLike = { id: "side1", header: { cwd: "/workspace/inbox", origin: "side" } };

function event(type: string, data?: unknown): SessionEventLike {
  return { type, data, seq: 7 };
}

describe("sessionLabel", () => {
  it("uses the workspace folder, and a short id when there is no cwd", () => {
    expect(sessionLabel(session)).toBe("inbox");
    expect(sessionLabel({ id: "abcdef0123456789" })).toBe("abcdef01…");
  });
});

describe("isChild", () => {
  it("recognises a subagent or side child", () => {
    expect(isChild(child)).toBe(true);
    expect(isChild(side)).toBe(true);
    expect(isChild(session)).toBe(false);
  });
});

describe("entryForEvent", () => {
  it("reports a completed turn cleanly with workspace fallback when title and summary are absent", () => {
    const entry = entryForEvent(
      session,
      event("turn/end", { turn: 3, reason: { kind: "completed" } }),
    );
    expect(entry).toMatchObject({
      kind: "session.completed",
      externalId: "s1",
      upsert: true,
      title: "inbox",
      body: "已完成",
      severity: "info",
      notify: "push",
      link: { sessionId: "s1" },
    });
  });

  it("uses real session title (stripping leading schedule stamp) and assistant summary snippet", () => {
    const entry = entryForEvent(
      session,
      event("turn/end", { turn: 1, reason: { kind: "completed" } }),
      undefined,
      {
        title: "2026-12-24 08:00 - 每日日报·早版（小红书·知乎）",
        summary: "采集 165 · 入选 22 · 算力与利率两本账",
      },
    );
    expect(entry).toMatchObject({
      kind: "session.completed",
      title: "每日日报·早版（小红书·知乎）",
      body: "采集 165 · 入选 22 · 算力与利率两本账",
    });
    expect(formatSessionHeadline("2026-12-24 08:00 - 早报", session)).toBe("早报");
    expect(
      stripMarkdownForNotification(
        "## 结论\n\n- **8 张卡片** 见 [详情](https://example.com)\n`ok`",
      ),
    ).toBe("结论 · 8 张卡片 见 详情 · ok");
    expect(
      extractAssistantSnippet({
        type: "assistant/message",
        data: { message: { content: [{ type: "text", text: "**已修复** 竞态问题" }] } },
      }),
    ).toBe("已修复 竞态问题");
  });

  it("reports a failure with its message", () => {
    const entry = entryForEvent(
      session,
      event("turn/end", {
        turn: 4,
        reason: { kind: "error", error: { message: "quota exhausted" } },
      }),
    );
    expect(entry).toMatchObject({
      kind: "session.error",
      severity: "error",
      body: "quota exhausted",
    });
  });

  it("reports max-tokens and blocked as warnings", () => {
    expect(
      entryForEvent(session, event("turn/end", { turn: 5, reason: { kind: "max-tokens" } })),
    ).toMatchObject({ kind: "session.max-tokens", severity: "warn" });
    expect(
      entryForEvent(session, event("turn/end", { turn: 6, reason: { kind: "blocked" } })),
    ).toMatchObject({ kind: "session.blocked", severity: "warn" });
  });

  it("stays silent for the reasons that are not for the human", () => {
    expect(
      entryForEvent(session, event("turn/end", { turn: 7, reason: { kind: "aborted" } })),
    ).toBeUndefined();
    expect(
      entryForEvent(session, event("turn/end", { turn: 8, reason: { kind: "interrupted" } })),
    ).toBeUndefined();
    expect(
      entryForEvent(session, event("turn/end", { turn: 9, reason: { kind: "forked" } })),
    ).toBeUndefined();
  });

  it("never reports a subagent or side child", () => {
    expect(
      entryForEvent(child, event("turn/end", { turn: 1, reason: { kind: "completed" } })),
    ).toBeUndefined();
    expect(
      entryForEvent(child, event("approval/asked", { id: "a1", toolName: "bash" })),
    ).toBeUndefined();
    expect(
      entryForEvent(side, event("turn/end", { turn: 1, reason: { kind: "completed" } })),
    ).toBeUndefined();
  });

  it("reports an approval request with the tool and its reason", () => {
    const entry = entryForEvent(
      session,
      event("approval/asked", { id: "a1", toolName: "bash", reason: "needs network" }),
    );
    expect(entry).toMatchObject({
      kind: "session.approval",
      externalId: "s1",
      title: "等待审批 · inbox",
      body: "bash：needs network",
      severity: "warn",
      notify: "push",
    });
  });

  it("ignores unrelated events", () => {
    expect(entryForEvent(session, event("tool/result", {}))).toBeUndefined();
  });

  it("honours the notification policy", () => {
    const silent = entryForEvent(
      session,
      event("turn/end", { turn: 1, reason: { kind: "completed" } }),
      { completed: "none", failures: "badge", approvals: "push" },
    );
    expect(silent?.notify).toBe("none");
  });
});
