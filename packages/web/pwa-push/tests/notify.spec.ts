import { describe, expect, it } from "vitest";
import { buildTurnEndMessage, readTurnEnd, truncateTitle } from "../src/notify.ts";
import type { SessionEventLike, SessionLike } from "../src/shims.d.ts";

const session = (cwd: string | undefined, origin?: "subagent"): SessionLike => ({
  id: "sid-1",
  header: { ...(cwd === undefined ? {} : { cwd }), ...(origin === undefined ? {} : { origin }) },
});

const turnEnd = (kind: string): SessionEventLike => ({
  type: "turn/end",
  seq: 9,
  data: { turn: 3, reason: { kind } },
});

describe("readTurnEnd", () => {
  it("reads the turn and the reason kind", () => {
    expect(readTurnEnd(turnEnd("completed"))).toEqual({ turn: 3, reason: "completed" });
  });

  it("declines every other event type", () => {
    expect(readTurnEnd({ ...turnEnd("completed"), type: "turn/start" })).toBeUndefined();
  });

  it("declines a payload without a reason kind", () => {
    expect(
      readTurnEnd({ type: "turn/end", seq: 1, data: { turn: 1, reason: {} } }),
    ).toBeUndefined();
    expect(readTurnEnd({ type: "turn/end", seq: 1, data: null })).toBeUndefined();
  });
});

describe("buildTurnEndMessage", () => {
  const settings = {
    notifyOn: ["completed", "blocked", "error"] as const,
    includeSubagents: false,
    titleMaxLength: 40,
  };

  it("names what happened and where", () => {
    const message = buildTurnEndMessage(
      session("/root/code/deepseek-harness"),
      turnEnd("completed"),
      {
        notifyOn: [...settings.notifyOn],
        includeSubagents: false,
        titleMaxLength: 40,
      },
    );
    expect(message).toEqual({
      title: "DSH · 回合完成",
      body: "助手已结束这一轮 · deepseek-harness",
      url: "/",
      tag: "dsh-sid-1",
    });
  });

  it("phrases a blocked turn as waiting for input", () => {
    const message = buildTurnEndMessage(session("/tmp/work"), turnEnd("blocked"), {
      notifyOn: [...settings.notifyOn],
      includeSubagents: false,
      titleMaxLength: 40,
    });
    expect(message?.title).toBe("DSH · 等你输入");
  });

  it("drops a reason the deployment did not opt into", () => {
    const message = buildTurnEndMessage(session("/tmp/work"), turnEnd("aborted"), {
      notifyOn: [...settings.notifyOn],
      includeSubagents: false,
      titleMaxLength: 40,
    });
    expect(message).toBeUndefined();
  });

  it("drops a subagent child unless the deployment asks for it", () => {
    const child = session("/tmp/work", "subagent");
    expect(
      buildTurnEndMessage(child, turnEnd("completed"), {
        notifyOn: [...settings.notifyOn],
        includeSubagents: false,
        titleMaxLength: 40,
      }),
    ).toBeUndefined();
    expect(
      buildTurnEndMessage(child, turnEnd("completed"), {
        notifyOn: [...settings.notifyOn],
        includeSubagents: true,
        titleMaxLength: 40,
      })?.title,
    ).toBe("DSH · 回合完成");
  });

  it("omits the place when the session carries no cwd", () => {
    const message = buildTurnEndMessage(session(undefined), turnEnd("error"), {
      notifyOn: [...settings.notifyOn],
      includeSubagents: false,
      titleMaxLength: 40,
    });
    expect(message?.body).toBe("这一轮以错误结束");
  });
});

describe("truncateTitle", () => {
  it("leaves a short title alone and collapses its whitespace", () => {
    expect(truncateTitle("  修 好\n 推送  ", 40)).toBe("修 好 推送");
  });

  it("ellipsizes past the budget without splitting a character", () => {
    const title = "把会话标题带进通知里并且长得不像话的一个标题";
    const shortened = truncateTitle(title, 10);
    expect(Array.from(shortened)).toHaveLength(10);
    expect(shortened.endsWith("…")).toBe(true);
    expect(title.startsWith(shortened.slice(0, -1))).toBe(true);
  });

  it("returns nothing for a blank title", () => {
    expect(truncateTitle("   ", 40)).toBe("");
  });
});

describe("buildTurnEndMessage with a title", () => {
  const base: {
    notifyOn: Array<"completed" | "blocked" | "error">;
    includeSubagents: boolean;
    titleMaxLength: number;
  } = {
    notifyOn: ["completed", "blocked", "error"],
    includeSubagents: false,
    titleMaxLength: 12,
  };

  it("makes the session title the headline and keeps the place in the body", () => {
    const message = buildTurnEndMessage(
      session("/root/code/deepseek-harness"),
      turnEnd("completed"),
      base,
      () => "修复推送标题",
    );
    expect(message).toEqual({
      title: "修复推送标题",
      body: "助手已结束这一轮 · deepseek-harness",
      url: "/",
      tag: "dsh-sid-1",
    });
  });

  it("truncates a long title and falls back to the place when there is none", () => {
    const long = buildTurnEndMessage(
      session("/tmp/work"),
      turnEnd("completed"),
      base,
      () => "一二三四五六七八九十十一十二十三",
    );
    expect(long?.title).toBe("一二三四五六七八九十十…");
    const none = buildTurnEndMessage(
      session("/tmp/work"),
      turnEnd("completed"),
      base,
      () => undefined,
    );
    expect(none?.title).toBe("DSH · 回合完成");
    const blank = buildTurnEndMessage(
      session("/tmp/work"),
      turnEnd("completed"),
      base,
      () => "   ",
    );
    expect(blank?.title).toBe("DSH · 回合完成");
  });

  it("does not ask for a title when the turn end will not notify", () => {
    let asked = 0;
    buildTurnEndMessage(session("/tmp/work"), turnEnd("aborted"), base, () => {
      asked += 1;
      return "x";
    });
    buildTurnEndMessage(session("/tmp/work", "subagent"), turnEnd("completed"), base, () => {
      asked += 1;
      return "x";
    });
    expect(asked).toBe(0);
  });
});
