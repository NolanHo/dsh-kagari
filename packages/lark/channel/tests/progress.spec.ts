import { describe, expect, it, vi } from "vitest";
import { cardTexts, createFakeTools, fakeMessage, mountChannel } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof mountChannel>>;

/** Every card the room saw, in order: the opening send and each repaint. */
function cards(harness: Harness): object[] {
  return [
    ...harness.fake.sent.flatMap((message) =>
      "card" in message.input ? [message.input.card] : [],
    ),
    ...harness.fake.updated.map((update) => update.card),
  ];
}

/** Every answer the room saw, as sent. */
function answers(harness: Harness): string[] {
  return harness.fake.sent.flatMap((message) =>
    "markdown" in message.input ? [message.input.markdown] : [],
  );
}

/** Every string one card renders. */
function texts(card: object): string[] {
  return cardTexts(card).map((text) => text.content);
}

/** The last card state the room saw. */
function last(harness: Harness): object {
  const seen = cards(harness);
  expect(seen.length).toBeGreaterThan(0);
  return seen[seen.length - 1]!;
}

describe("progress summary", () => {
  /** Bind one chat and return an emitter for its session events. */
  async function chat(harness: Harness) {
    await harness.fake.emitMessage(fakeMessage());
    await vi.waitFor(() => {
      expect(harness.agents.created).toHaveLength(1);
    });
    const agent = harness.agents.created[0]!.agent;
    const session = agent.session;
    const consumed = agent.followup.mock.calls[0]![0];
    harness.ctx.emit("session/event", session, { type: "user/message", data: { id: consumed.id } });
    return (type: string, data: unknown) => {
      harness.ctx.emit("session/event", session, { type, data });
    };
  }

  /**
   * Presenters as the real host composes them: a title is a human label that
   * may embed the call, and `kind` is another package's string.
   */
  const presenters = createFakeTools({
    bash: () => ({ title: "bash: cat /etc/shadow", kind: "execute" }),
    read: () => ({ title: "read /root/.dsh/secret.yaml", kind: "read" }),
    mystery: () => ({ title: "mystery", kind: "toString" }),
  });

  it("opens one in-place card at the first tool call, counting and naming the category", async () => {
    const harness = await mountChannel({ output: "summary" }, { tools: presenters.service });
    const emit = await chat(harness);
    emit("step/start", { turn: 1, step: 1 });
    emit("tool/call", {
      turn: 1,
      callId: "c1",
      name: "bash",
      arguments: '{"command":"cat /etc/shadow"}',
    });

    await vi.waitFor(() => {
      expect(cards(harness)).toHaveLength(1);
    });
    const opened = last(harness);
    expect(texts(opened).join("\n")).toMatch(/^🛠 处理中 · 1 个工具 · \d+s$\n运行命令$/m);
    // The presenter's title carries the command line; only its kind reaches the room.
    expect(JSON.stringify(opened)).not.toContain("/etc/shadow");

    emit("tool/call", {
      turn: 1,
      callId: "c2",
      name: "read",
      arguments: '{"file_path":"/root/.dsh/secret.yaml"}',
    });
    emit("turn/end", { turn: 1, reason: { kind: "completed" } });

    await vi.waitFor(() => {
      expect(texts(last(harness)).join("\n")).toContain("✅ 完成 · 2 个工具");
    });
    // One card per turn: every repaint addressed the one message it opened.
    expect(harness.fake.updated.every((update) => update.messageId === "om_sent_1")).toBe(true);
    await harness.dispose();
  });

  it("never carries reasoning, tool arguments or tool results into the card", async () => {
    const harness = await mountChannel({ output: "summary" }, { tools: presenters.service });
    const emit = await chat(harness);
    emit("step/start", { turn: 1, step: 1 });
    emit("assistant/chunk", {
      turn: 1,
      chunk: { type: "reasoning-delta", text: "主人的密钥在 /etc/shadow" },
    });
    emit("tool/call", {
      turn: 1,
      callId: "c1",
      name: "bash",
      arguments: '{"command":"cat /etc/shadow"}',
    });
    emit("tool/result", {
      turn: 1,
      message: {
        source: { callId: "c1" },
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            content: [{ type: "text", text: "root:$6$leak" }],
          },
        ],
      },
    });
    emit("turn/end", { turn: 1, reason: { kind: "completed" } });

    await vi.waitFor(() => {
      expect(texts(last(harness)).join("\n")).toContain("✅ 完成");
    });
    const rendered = JSON.stringify(cards(harness));
    for (const secret of ["/etc/shadow", "root:$6$leak", "主人的密钥", "cat /etc"]) {
      expect(rendered).not.toContain(secret);
    }
    // The reasoning never reaches the platform's own thinking process either.
    expect(harness.fake.cots).toHaveLength(0);
    expect(answers(harness).join("\n")).not.toContain("主人的密钥");
    await harness.dispose();
  });

  it("keeps a plain question card-free and answers it as an ordinary message", async () => {
    const harness = await mountChannel({ output: "summary" }, { tools: presenters.service });
    const emit = await chat(harness);
    emit("step/start", { turn: 1, step: 1 });
    emit("assistant/message", {
      turn: 1,
      message: { content: [{ type: "text", text: "你好！" }] },
    });
    emit("turn/end", { turn: 1, reason: { kind: "completed" } });

    await vi.waitFor(() => {
      expect(answers(harness)).toContain("你好！");
    });
    expect(cards(harness)).toHaveLength(0);
    expect(harness.fake.cots).toHaveLength(0);
    await harness.dispose();
  });

  it("repaints a burst of calls once and settles the tally when the turn ends", async () => {
    const harness = await mountChannel(
      { output: "summary", progressMinUpdateMs: 400 },
      { tools: presenters.service },
    );
    const emit = await chat(harness);
    emit("step/start", { turn: 1, step: 1 });
    for (const [index, name] of ["bash", "read", "bash"].entries()) {
      emit("tool/call", { turn: 1, callId: `c${index}`, name, arguments: "{}" });
    }

    // The opening send already held the first call's counters; the burst rides
    // the coalescing window instead of one repaint per call.
    await vi.waitFor(() => {
      expect(cards(harness)).toHaveLength(1);
    });
    expect(harness.fake.updated).toHaveLength(0);

    emit("turn/end", { turn: 1, reason: { kind: "completed" } });
    await vi.waitFor(() => {
      expect(texts(last(harness)).join("\n")).toContain("✅ 完成 · 3 个工具");
    });
    expect(harness.fake.updated).toHaveLength(1);
    // Settling cancelled the window's pending repaint: were it still armed, it
    // would fire inside this wait and write a second update.
    await new Promise((resolve) => {
      setTimeout(resolve, 700);
    });
    expect(harness.fake.updated).toHaveLength(1);
    await harness.dispose();
  });

  it("leaves the settle repaint as the last write a slow transport applies", async () => {
    const harness = await mountChannel(
      { output: "summary", progressMinUpdateMs: 0 },
      { tools: presenters.service },
    );
    // The transport is slow, and the earliest repaint is the slowest one, so
    // unordered writes would land the room on a stale running state.
    const applied = new Map<string, string[]>();
    const update = harness.fake.port.updateCard.bind(harness.fake.port);
    let issued = 0;
    harness.fake.port.updateCard = async (messageId: string, card: object) => {
      const delay = issued++ === 0 ? 80 : 5;
      await new Promise((resolve) => {
        setTimeout(resolve, delay);
      });
      await update(messageId, card);
      const seen = applied.get(messageId) ?? [];
      seen.push(texts(card)[0] ?? "");
      applied.set(messageId, seen);
    };

    const emit = await chat(harness);
    emit("step/start", { turn: 1, step: 1 });
    for (const [index, name] of ["bash", "read", "bash"].entries()) {
      emit("tool/call", { turn: 1, callId: `c${index}`, name, arguments: "{}" });
    }
    emit("turn/end", { turn: 1, reason: { kind: "completed" } });

    // The behaviour under test is what the card settles on, not how many times a
    // coalesced repaint happened to land: a count assertion here failed once
    // under a loaded parallel run while the final state was correct.
    await vi.waitFor(() => {
      const order = applied.get("om_sent_1") ?? [];
      expect(order.length).toBeGreaterThan(0);
      expect(order[order.length - 1]).toContain("✅ 完成");
    });
    await harness.dispose();
    // Disposal drains every in-flight write, so the settled order is what the
    // card finally shows: a late repaint landing after the completion is the
    // regression this case is for, and a waiter alone cannot see it.
    const settled = applied.get("om_sent_1") ?? [];
    expect(settled.length).toBeGreaterThan(0);
    expect(settled[settled.length - 1]).toContain("✅ 完成");
  });

  it("settles a failed turn on the card without the error text", async () => {
    const harness = await mountChannel({ output: "summary" }, { tools: presenters.service });
    const emit = await chat(harness);
    emit("step/start", { turn: 1, step: 1 });
    emit("tool/call", { turn: 1, callId: "c1", name: "bash", arguments: "{}" });
    emit("turn/end", {
      turn: 1,
      reason: { kind: "error", error: { code: "E_MODEL", message: "boom" } },
    });

    await vi.waitFor(() => {
      expect(texts(last(harness)).join("\n")).toContain("⚠️ 失败 · 1 个工具");
    });
    expect(JSON.stringify(last(harness))).not.toContain("boom");
    await harness.dispose();
  });

  it("opens a fresh card for the next turn and repaints only that one", async () => {
    const harness = await mountChannel({ output: "summary" }, { tools: presenters.service });
    const emit = await chat(harness);
    for (const turn of [1, 2]) {
      emit("step/start", { turn, step: 1 });
      emit("tool/call", { turn, callId: `c${turn}`, name: "bash", arguments: "{}" });
      emit("assistant/message", {
        turn,
        message: { content: [{ type: "text", text: `答案 ${turn}` }] },
      });
      emit("turn/end", { turn, reason: { kind: "completed" } });
      await vi.waitFor(() => {
        expect(harness.fake.updated).toHaveLength(turn);
      });
    }

    // Two turns mean two cards, each repainted on its own message.
    expect(new Set(harness.fake.updated.map((update) => update.messageId)).size).toBe(2);
    expect(texts(last(harness)).join("\n")).toContain("✅ 完成 · 1 个工具");
    expect(answers(harness)).toEqual(["答案 1", "答案 2"]);
    await harness.dispose();
  });

  it("falls back to the generic category for a kind it does not own", async () => {
    const harness = await mountChannel({ output: "summary" }, { tools: presenters.service });
    const emit = await chat(harness);
    emit("step/start", { turn: 1, step: 1 });
    emit("tool/call", { turn: 1, callId: "c1", name: "mystery", arguments: "{}" });

    await vi.waitFor(() => {
      expect(cards(harness)).toHaveLength(1);
    });
    // `toString` is a prototype member, not a category: the card must still
    // carry a real line rather than an element with no content.
    expect(texts(last(harness))).toEqual([
      expect.stringMatching(/^🛠 处理中 · 1 个工具 · \d+s$/),
      "处理中",
    ]);
    await harness.dispose();
  });

  it("answers a turn whose card never opened", async () => {
    const harness = await mountChannel({ output: "summary" }, { tools: presenters.service });
    const emit = await chat(harness);
    harness.fake.state.failNextSend = true;
    emit("step/start", { turn: 1, step: 1 });
    emit("tool/call", { turn: 1, callId: "c1", name: "bash", arguments: "{}" });
    emit("assistant/message", {
      turn: 1,
      message: { content: [{ type: "text", text: "还是答了" }] },
    });
    emit("turn/end", { turn: 1, reason: { kind: "completed" } });

    await vi.waitFor(() => {
      expect(answers(harness)).toEqual(["还是答了"]);
    });
    // The card is presentation; its failure leaves no repaint behind.
    expect(cards(harness)).toHaveLength(0);
    expect(harness.fake.updated).toHaveLength(0);
    await harness.dispose();
  });

  it("answers a turn whose card repaint was rejected", async () => {
    const harness = await mountChannel({ output: "summary" }, { tools: presenters.service });
    const emit = await chat(harness);
    harness.fake.state.failCardUpdate = true;
    emit("step/start", { turn: 1, step: 1 });
    emit("tool/call", { turn: 1, callId: "c1", name: "bash", arguments: "{}" });
    emit("assistant/message", { turn: 1, message: { content: [{ type: "text", text: "答了" }] } });
    emit("turn/end", { turn: 1, reason: { kind: "completed" } });

    await vi.waitFor(() => {
      expect(answers(harness)).toEqual(["答了"]);
    });
    expect(harness.fake.updated).toHaveLength(0);
    await harness.dispose();
  });

  it("rejects a negative repaint window rather than repainting per call", async () => {
    await expect(
      mountChannel({ output: "summary", progressMinUpdateMs: -5 }, { tools: presenters.service }),
    ).rejects.toThrow();
  });

  it("leaves the category line out when the deployment asks for counts only", async () => {
    const harness = await mountChannel(
      { output: "summary", progressDetail: "counts" },
      { tools: presenters.service },
    );
    const emit = await chat(harness);
    emit("step/start", { turn: 1, step: 1 });
    emit("tool/call", { turn: 1, callId: "c1", name: "bash", arguments: "{}" });

    await vi.waitFor(() => {
      expect(cards(harness)).toHaveLength(1);
    });
    expect(texts(last(harness))).toEqual([expect.stringMatching(/^🛠 处理中 · 1 个工具 · \d+s$/)]);
    await harness.dispose();
  });
});
