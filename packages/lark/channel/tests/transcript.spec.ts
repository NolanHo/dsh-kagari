/**
 * The transcript: what the room said to the bot, and what the bot delivered.
 *
 * Before this milestone the store held exactly one kind of message — group
 * chatter the transport refused for a missing mention — so what a person asked
 * the bot and what the bot answered were both absent from it. M4-A turns that
 * store into a transcript: every inbound message an admitted turn consumed, and
 * every reply the channel delivered, each under the platform's own message id
 * so a sibling plugin can match a host `randomUUID()` against the room's log
 * (`docs/m4-transcript-spec.md` §4.2, §4.3; criteria M4-A2 and M4-A3).
 *
 * Every case drives the real plugin through the fake transport and reads the
 * rows back through a second connection to the file the deployment opened, so a
 * passing case means a row was written — not that the code reads as if it would.
 */

import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CardActionEvent, SendResult } from "@larksuite/channel";
import { afterEach, describe, expect, it, vi } from "vitest";
// Typed from the package root, which is the only path the sibling plugin that
// reads the route lookup has to it.
import type { LarkRoutes } from "../src/index.ts";
import { ObserveStore } from "../src/observe.ts";
import type { ObservedRecord } from "../src/observe.ts";
import type { HostApprovalOutcome, HostApprovalRequest } from "../src/host.ts";
import {
  cardControls,
  createFakeCommands,
  fakeMessage,
  mountChannel,
  SENDER_ID,
} from "./harness.ts";

/** What one mounted channel hands back, for the helpers below. */
type Harness = Awaited<ReturnType<typeof mountChannel>>;

/** Directories these tests wrote a database into, removed after each one. */
const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

/** A fresh database path under the OS temp directory; never a machine path. */
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "dsh-lark-transcript-"));
  directories.push(directory);
  return join(directory, "observe.db");
}

/** Every row one file holds, read through a second connection to it. */
function storedRows(path: string): ObservedRecord[] {
  const store = new ObserveStore({ path });
  try {
    return store.pending();
  } finally {
    store.close();
  }
}

/** The rows this assistant delivered, which the transcript marks as outbound. */
function outboundRows(path: string): ObservedRecord[] {
  return storedRows(path).filter((row) => row.direction === "out");
}

/** Let one fire-and-forget record settle; nothing on these paths is awaited. */
function settle(): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, 30);
  });
}

/**
 * The session-event emitter one bound conversation uses.
 * @param harness - the mounted channel.
 * @param index - which conversation, in the order the channel bound them.
 * @returns an emitter for that session's events, oldest first as the host sends them.
 */
function emitterFor(
  harness: Harness,
  index = 0,
): { session: { id: string }; emit: (type: string, data: unknown) => void } {
  const session = harness.agents.created[index]!.agent.session;
  return {
    session,
    emit: (type, data) => {
      harness.ctx.emit("session/event", session, { type, data });
    },
  };
}

/** A card action pressing one control, from the room the card was published to. */
function clickAction(value: unknown, chatId: string): CardActionEvent {
  return {
    messageId: "om_card_1",
    chatId,
    operator: { openId: SENDER_ID },
    action: { value, tag: "button" },
  };
}

/** Where one delivery attached its handlers: the port's promise, or a wrapper. */
interface ChainSite {
  /** The delivery chained the very promise the port returned. */
  onOriginal: boolean;
  /** The delivery chained a promise built from it, so identity was lost. */
  onWrapper: boolean;
}

/**
 * Watch which object the delivery chains onto.
 *
 * The recording decorator must hand the renderer the promise the port returned
 * (SPEC §4.3: "return the original promise object"), because a promise built
 * from it is a different object with different timing and error handling. A
 * delivery that chains this promise directly is the delivery the transport
 * already had; a delivery that chains a wrapper can only have been handed one.
 * @param result - the promise the port returned for one send.
 * @returns the two chain sites, read once the delivery settled.
 */
function watchSendChain(result: Promise<SendResult>): ChainSite {
  const site: ChainSite = { onOriginal: false, onWrapper: false };
  const target = result as unknown as {
    then: (...args: unknown[]) => unknown;
    catch: (...args: unknown[]) => unknown;
  };
  const then = target.then;
  const catcher = target.catch;
  const wrapper: { then: (...args: unknown[]) => unknown; catch: (...args: unknown[]) => unknown } =
    {
      then: (...args) => {
        site.onWrapper = true;
        return Reflect.apply(then, result, args);
      },
      catch: (...args) => {
        site.onWrapper = true;
        return Reflect.apply(catcher, result, args);
      },
    };
  target.then = (...args) => {
    // The chain the caller asked for still happens; this only records the
    // object a wrapper-building decorator would hand on instead.
    Reflect.apply(then, result, args);
    return wrapper;
  };
  target.catch = (...args) => {
    site.onOriginal = true;
    return Reflect.apply(catcher, result, args);
  };
  return site;
}

/**
 * Count the chains attached to one port promise.
 *
 * The streaming delivery chains with `.then`, so the identity of the object it
 * received is read off the count on the port's own promise: two chains when the
 * decorator attaches its passive `then(ok, noop)` and passes that same promise
 * on, one when it returns `promise.then(...)` instead.
 * @param result - the promise the port returned for one stream.
 * @returns a reader for the count, once the delivery settled.
 */
function countChains(result: Promise<SendResult>): () => number {
  const state = { chains: 0 };
  const target = result as unknown as { then: (...args: unknown[]) => unknown };
  const then = target.then;
  target.then = (...args) => {
    state.chains += 1;
    return Reflect.apply(then, result, args);
  };
  return () => state.chains;
}

/**
 * Watch which object a streamed delivery chains onto.
 *
 * The count above cannot tell the two shapes apart: `return streaming.then(…)`
 * chains the port's promise twice as well — once for the recorder, once to
 * build the object it hands on — so a count reads the same whether the renderer
 * was handed the port's promise or a promise derived from it. What separates
 * them is WHICH object the renderer chains, and that needs the trick the send
 * path uses: make `then` hand back something that reports being chained.
 *
 * The tag goes on the genuine promise the chain produced, never on a plain
 * thenable: the stream renderer AWAITS what it was handed, awaiting reads a
 * native promise's internals rather than its `then`, and a thenable would call
 * `then` on itself — reporting the very event this counts.
 * @param result - the promise the port returned for one stream.
 * @returns the two counts, read once the delivery settled.
 */
function watchStreamChain(result: Promise<SendResult>): { onOriginal: number; onWrapper: number } {
  const seen = { onOriginal: 0, onWrapper: 0 };
  const target = result as unknown as { then: (...args: unknown[]) => unknown };
  const then = target.then;
  target.then = (...args) => {
    seen.onOriginal += 1;
    const derived = Reflect.apply(then, result, args) as Promise<SendResult>;
    Object.defineProperty(derived, "then", {
      value: (...chained: unknown[]) => {
        seen.onWrapper += 1;
        return Reflect.apply(Promise.prototype.then, derived, chained);
      },
      writable: true,
      configurable: true,
    });
    return derived;
  };
  return seen;
}

describe("inbound capture", () => {
  it("stores a group message that addressed the bot under its platform id", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_group_ask",
          chatId: "oc_group_1",
          chatType: "group",
          senderId: "ou_alice",
          senderName: "Alice",
          // The transport's own policy admits a group message only when it
          // addresses the bot; the fake port bypasses that layer, so what this
          // pins is what the bridge does with an admitted message.
          mentionedBot: true,
          mentions: [{ key: "@_user_1", openId: "ou_bot" }],
          content: "群里点名这一条",
          createTime: 1_700_000_000_000,
        }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const agent = harness.agents.created[0]!.agent;
      expect(agent.followup).toHaveBeenCalledTimes(1);

      await vi.waitFor(() => {
        expect(storedRows(path)).toHaveLength(1);
      });
      const row = storedRows(path)[0]!;
      expect(row).toMatchObject({
        messageId: "om_group_ask",
        chatId: "oc_group_1",
        chatType: "group",
        senderId: "ou_alice",
        content: "群里点名这一条",
        createTime: 1_700_000_000_000,
        direction: "in",
        addressed: true,
        senderIsBot: false,
      });
      // The platform's id, not the host's: the message the agent was handed
      // carries a fresh `randomUUID()`, and a sibling plugin matching against
      // the room's log would find nothing under that one.
      expect(row.messageId).not.toBe(agent.followup.mock.calls[0]![0].id);

      // Visible to the reads a consumer makes, in the room it belongs to.
      const reader = new ObserveStore({ path });
      try {
        expect(reader.recent("oc_group_1").map((collected) => collected.messageId)).toEqual([
          "om_group_ask",
        ]);
        expect(reader.search("点名这一条").map((collected) => collected.messageId)).toEqual([
          "om_group_ask",
        ]);
        expect(reader.recent("oc_group_2")).toEqual([]);
      } finally {
        reader.close();
      }
    } finally {
      await harness.dispose();
    }
  });

  it("stores a direct message the same way", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_dm_1",
          chatId: "oc_dm_1",
          chatType: "p2p",
          content: "私聊这一条",
        }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      await vi.waitFor(() => {
        expect(storedRows(path)).toHaveLength(1);
      });

      // A p2p message and a group mention are the same thing here: what
      // `addressed` means is admitted to a turn, never "contained an @".
      expect(storedRows(path)[0]).toMatchObject({
        messageId: "om_dm_1",
        chatId: "oc_dm_1",
        chatType: "p2p",
        content: "私聊这一条",
        direction: "in",
        addressed: true,
        senderIsBot: false,
      });
    } finally {
      await harness.dispose();
    }
  });

  it("keeps collection chatter unaddressed", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      // The fetched copy names no room: the SDK fills the field with the empty
      // string, so the room on the row can only have come from the refusal.
      harness.fake.port.fetchMessage = async (messageId) =>
        fakeMessage({
          messageId,
          chatId: "",
          chatType: "group",
          content: "这句话没有 @ 机器人",
        });
      harness.fake.emitReject({
        messageId: "om_quiet",
        chatId: "oc_group_1",
        senderId: "ou_bob",
        reason: "no_mention",
      });
      await vi.waitFor(() => {
        expect(storedRows(path)).toHaveLength(1);
      });

      // Collected and never addressed: the same store now holds both, and the
      // flag is what tells a memory pass which of them the bot was asked.
      expect(storedRows(path)[0]).toMatchObject({
        messageId: "om_quiet",
        chatId: "oc_group_1",
        content: "这句话没有 @ 机器人",
        direction: "in",
        addressed: false,
      });
      expect(harness.agents.created).toHaveLength(0);
    } finally {
      await harness.dispose();
    }
  });

  it("records no slash line, while the message beside it is recorded", async () => {
    const path = databasePath();
    const commands = createFakeCommands();
    const harness = await mountChannel(
      { observe: { enabled: true, dbPath: path } },
      { commands: commands.service },
    );
    try {
      await harness.fake.emitMessage(
        fakeMessage({ messageId: "om_before_line", content: "先问一句" }),
      );
      await vi.waitFor(() => {
        expect(storedRows(path)).toHaveLength(1);
      });

      // A control line runs on the host without a model turn, so it is not a
      // message this room addressed to the bot — and the row above is what
      // makes the absence below about the line rather than about the store
      // (`docs/m4-transcript-spec.md` §4.2, SPEC A14).
      await harness.fake.emitMessage(fakeMessage({ messageId: "om_line", content: "/clear" }));
      await vi.waitFor(() => {
        expect(commands.executed).toEqual(["/clear"]);
      });
      await settle();
      expect(harness.agents.created[0]!.agent.followup).toHaveBeenCalledTimes(1);
      expect(storedRows(path).map((row) => row.messageId)).toEqual(["om_before_line"]);
    } finally {
      await harness.dispose();
    }
  });

  it("records no typed answer to an open question", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      await harness.fake.emitMessage(
        fakeMessage({ messageId: "om_before_answer", content: "先问一句" }),
      );
      await vi.waitFor(() => {
        expect(storedRows(path)).toHaveLength(1);
      });
      const created = harness.agents.created[0]!;

      // The model's own question tool, shadowed by this channel's layer.
      const shadow = created.registeredTools.find(
        (tool) => tool.name === "ask_user_question",
      ) as unknown as {
        execute(
          args: unknown,
          exec: unknown,
        ): Promise<{ answers: { id: string; custom?: string }[] }>;
      };
      const answered = shadow.execute(
        { questions: [{ id: "q1", question: "部署到生产？", options: [{ label: "部署" }] }] },
        { agent: created.agent },
      );
      await vi.waitFor(() => {
        expect(harness.fake.sent.some((sent) => "card" in sent.input)).toBe(true);
      });

      // The reply belongs to the question, not to a new turn, and control-plane
      // interactions stay out of the transcript (§4.2) — which is why the
      // question is read BEFORE the row is written, not after the session walk.
      await harness.fake.emitMessage(
        fakeMessage({ messageId: "om_answer", content: "先发预发环境" }),
      );
      expect(await answered).toEqual({
        answers: [{ id: "q1", selected: [], custom: "先发预发环境" }],
      });
      await settle();
      expect(created.agent.followup).toHaveBeenCalledTimes(1);
      expect(storedRows(path).map((row) => row.messageId)).toEqual(["om_before_answer"]);
    } finally {
      await harness.dispose();
    }
  });

  it("writes nothing for a room the allowlist leaves out", async () => {
    const path = databasePath();
    const harness = await mountChannel({
      observe: { enabled: true, dbPath: path, chats: ["oc_listed"] },
    });
    try {
      // A room nobody listed. The turn runs anyway — the allowlist bounds the
      // store, not the bot — so what this measures is the row, rather than a
      // turn that never started.
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_unlisted",
          chatId: "oc_unlisted",
          content: "这个房间没在白名单里",
        }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      expect(harness.agents.created[0]!.agent.followup).toHaveBeenCalledTimes(1);
      await settle();
      expect(storedRows(path)).toEqual([]);

      // The same deployment keeps the room it did list, so the absence above is
      // the allowlist rather than a store nothing reaches (SPEC A5, §4.6).
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_listed",
          chatId: "oc_listed",
          content: "这个房间在",
        }),
      );
      await vi.waitFor(() => {
        expect(storedRows(path)).toHaveLength(1);
      });
      expect(storedRows(path)[0]).toMatchObject({
        messageId: "om_listed",
        chatId: "oc_listed",
        direction: "in",
        addressed: true,
      });
    } finally {
      await harness.dispose();
    }
  });

  it("keeps the message when its turn never starts", async () => {
    const path = databasePath();
    // No provider or model configured and no default-model service composed:
    // the same creation failure the channel reports to the chat.
    const harness = await mountChannel({
      provider: undefined,
      model: undefined,
      observe: { enabled: true, dbPath: path },
    });
    try {
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_lost_turn",
          chatId: "oc_dm_9",
          chatType: "p2p",
          content: "这条没能开起回合",
        }),
      );

      // The failure the transcript write used to answer with silence: no
      // session, no dispatch, and the room told why.
      await vi.waitFor(() => {
        expect(harness.fake.sent).toHaveLength(1);
      });
      expect(harness.agents.created).toHaveLength(0);
      expect((harness.fake.sent[0]!.input as { text?: string }).text).toContain("无法启动会话");

      // Still a message this room addressed to the bot, so still a row.
      expect(storedRows(path)).toHaveLength(1);
      expect(storedRows(path)[0]).toMatchObject({
        messageId: "om_lost_turn",
        chatId: "oc_dm_9",
        direction: "in",
        addressed: true,
      });
    } finally {
      await harness.dispose();
    }
  });

  it("writes the row before the turn is dispatched", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      await harness.fake.emitMessage(fakeMessage({ messageId: "om_first", content: "第一句" }));
      await vi.waitFor(() => {
        expect(storedRows(path)).toHaveLength(1);
      });
      const agent = harness.agents.created[0]!.agent;

      // What the file held at the instant the turn was handed over. Read inside
      // the dispatch itself, because a row written one statement later would
      // already be there by the time this case's own awaits resumed.
      let atDispatch: string[] = [];
      agent.followup.mockImplementation(() => {
        atDispatch = storedRows(path).map((row) => row.messageId);
      });
      await harness.fake.emitMessage(fakeMessage({ messageId: "om_second", content: "第二句" }));
      await vi.waitFor(() => {
        expect(agent.followup).toHaveBeenCalledTimes(2);
      });

      expect(atDispatch).toContain("om_second");
      expect(atDispatch).toHaveLength(2);
    } finally {
      await harness.dispose();
    }
  });

  it("resolves the route id before the turn is dispatched", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      const routes = harness.ctx.get("larkRoutes") as LarkRoutes | undefined;
      expect(routes).toBeDefined();
      await harness.fake.emitMessage(fakeMessage({ messageId: "om_first", content: "第一句" }));
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const agent = harness.agents.created[0]!.agent;

      // What a turn's first step reads, sampled the way the case above samples
      // the file: the entry written one statement after the dispatch would be
      // in the map before any step actually ran, so only a read here separates
      // the two (SPEC A12, `docs/m4-transcript-spec.md` §4.4).
      let atDispatch: { messageId?: string } | undefined;
      agent.followup.mockImplementation(() => {
        atDispatch = routes!.chatOfSession(agent.session.id);
      });
      await harness.fake.emitMessage(fakeMessage({ messageId: "om_second", content: "第二句" }));
      await vi.waitFor(() => {
        expect(agent.followup).toHaveBeenCalledTimes(2);
      });

      expect(atDispatch?.messageId).toBe("om_second");
    } finally {
      await harness.dispose();
    }
  });

  it("does not stop the turn when the store throws, and warns once", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    const persist = vi.spyOn(ObserveStore.prototype, "persist").mockImplementation(() => {
      throw new Error("the store exploded (test)");
    });
    try {
      const mark = harness.logs.length;
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_unwritable",
          chatId: "oc_dm_2",
          content: "写不进去也照常回答",
        }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });

      // The turn still happens: a transcript is a record, not a gate, and the
      // write sits before the dispatch precisely so a failing store cannot cost
      // the room an answer.
      expect(harness.agents.created[0]!.agent.followup).toHaveBeenCalledTimes(1);
      const added = harness.logs.slice(mark);
      expect(added.filter((line) => line.type === "warn")).toHaveLength(1);
      expect(added.filter((line) => line.type === "error")).toEqual([]);
      expect(storedRows(path)).toEqual([]);
    } finally {
      persist.mockRestore();
      await harness.dispose();
    }
  });

  it("records no interaction, while the message beside it is recorded", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    const persist = vi.spyOn(ObserveStore.prototype, "persist");
    try {
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_before_click",
          chatId: "oc_chat_1",
          content: "在吗",
        }),
      );
      await vi.waitFor(() => {
        expect(storedRows(path)).toHaveLength(1);
      });
      // The positive half: the message this room sent IS recorded, so the
      // absence below is about the interaction rather than about a store
      // nothing reaches.
      expect(persist).toHaveBeenCalledTimes(1);

      // A control card in the room, and its refresh button pressed there. The
      // payload is the bridge's own, read off the card it sent.
      await harness.fake.emitMessage(fakeMessage({ chatId: "oc_chat_1", content: "/status" }));
      await vi.waitFor(() => {
        expect(harness.fake.sent.some((sent) => "card" in sent.input)).toBe(true);
      });
      const card = harness.fake.sent.at(-1)!.input as { card: object };
      const refresh = cardControls(card.card).find(
        (control) => (control.value as { kind?: string }).kind === "dsh-lark-channel/status",
      )!;
      expect(refresh).toBeDefined();

      const response = await harness.fake.emitCardAction(clickAction(refresh.value, "oc_chat_1"));
      expect(response).toBeDefined();
      await settle();

      // Interactions are out of v1 (SPEC §4.2): the action carries the CARD's
      // message id, which is already the outbound row's key, so recording one
      // would silently drop the other on the primary key.
      expect(persist).toHaveBeenCalledTimes(1);
      expect(storedRows(path).map((row) => row.messageId)).toEqual(["om_before_click"]);
    } finally {
      persist.mockRestore();
      await harness.dispose();
    }
  });
});

describe("outbound capture", () => {
  it("stores one row for a streamed reply, with the delivered text and the returned id", async () => {
    const path = databasePath();
    const harness = await mountChannel({
      output: "stream",
      observe: { enabled: true, dbPath: path },
    });
    const delivered: SendResult[] = [];
    const stream = harness.fake.port.stream.bind(harness.fake.port);
    harness.fake.port.stream = async (to, input, opts) => {
      const result = await stream(to, input, opts);
      delivered.push(result);
      return result;
    };
    try {
      const mark = Date.now();
      await harness.fake.emitMessage(
        fakeMessage({ messageId: "om_ask_1", chatId: "oc_chat_1", content: "在吗" }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const { emit } = emitterFor(harness);

      emit("step/start", { turn: 1, step: 1 });
      // Thinking first, then the answer in two chunks: the card the room ends
      // up reading is the answer, so that is what the transcript must hold —
      // and the whole stream is one delivery, not one row per chunk.
      emit("assistant/chunk", { turn: 1, chunk: { type: "reasoning-delta", text: "内心" } });
      emit("assistant/chunk", { turn: 1, chunk: { type: "text-delta", text: "答" } });
      emit("assistant/chunk", { turn: 1, chunk: { type: "text-delta", text: "案" } });
      emit("assistant/message", {
        turn: 1,
        message: { content: [{ type: "text", text: "答案" }] },
      });
      emit("turn/end", { turn: 1, reason: { kind: "completed" } });

      await vi.waitFor(() => {
        expect(harness.fake.streams).toHaveLength(1);
      });
      await vi.waitFor(() => {
        expect(harness.fake.streams[0]?.closed).toBe(true);
      });
      // What the room actually received, which is what the row has to hold: one
      // stream, one card, and the card body is the answer rather than the
      // thinking it replaced.
      const card = harness.fake.streams[0]!;
      expect(card.content).toBe("答案");
      await vi.waitFor(() => {
        expect(delivered).toHaveLength(1);
      });

      await vi.waitFor(() => {
        expect(outboundRows(path)).toHaveLength(1);
      });
      const row = outboundRows(path)[0]!;
      expect(row).toMatchObject({
        // The id the transport itself returned for the delivery.
        messageId: delivered[0]!.messageId,
        chatId: "oc_chat_1",
        content: "答案",
        direction: "out",
        senderIsBot: true,
        addressed: false,
      });
      // The transport's own id, not one the channel invented for the row.
      expect(delivered[0]!.messageId).toMatch(/^om_stream_/);
      // Stamped when it went out, not with the platform time an inbound row
      // carries (SPEC §4.3).
      expect(row.createTime).toBeGreaterThanOrEqual(mark);
      expect(row.createTime).toBeLessThanOrEqual(Date.now());
      // One delivery, one row: the inbound message beside it is the only other
      // row in the file.
      expect(storedRows(path)).toHaveLength(2);
      expect(storedRows(path).find((candidate) => candidate.direction === "in")).toMatchObject({
        messageId: "om_ask_1",
        addressed: true,
      });
    } finally {
      await harness.dispose();
    }
  });

  it("records no delivery into a room the allowlist leaves out", async () => {
    const path = databasePath();
    const harness = await mountChannel({
      observe: { enabled: true, dbPath: path, chats: ["oc_listed"] },
    });
    try {
      // One reply delivered into an unlisted room: the room reads it as always,
      // and the transcript gains nothing — neither the answer nor the ask.
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_out_unlisted",
          chatId: "oc_unlisted",
          content: "在吗",
        }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const unlisted = emitterFor(harness);
      unlisted.emit("assistant/message", {
        turn: 1,
        message: { content: [{ type: "text", text: "不记这句" }] },
      });
      unlisted.emit("turn/end", { turn: 1, reason: { kind: "completed" } });
      await vi.waitFor(() => {
        expect(
          harness.fake.sent.some(
            (sent) => "markdown" in sent.input && sent.input.markdown === "不记这句",
          ),
        ).toBe(true);
      });
      await settle();
      expect(storedRows(path)).toEqual([]);

      // The listed room gets both directions, so the absence above is the
      // allowlist rather than a recorder nothing reaches.
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_out_listed",
          chatId: "oc_listed",
          content: "在吗",
        }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(2);
      });
      const listed = emitterFor(harness, 1);
      listed.emit("assistant/message", {
        turn: 1,
        message: { content: [{ type: "text", text: "记这句" }] },
      });
      listed.emit("turn/end", { turn: 1, reason: { kind: "completed" } });

      await vi.waitFor(() => {
        expect(outboundRows(path)).toHaveLength(1);
      });
      expect(outboundRows(path)[0]).toMatchObject({
        chatId: "oc_listed",
        content: "记这句",
        direction: "out",
        senderIsBot: true,
      });
      // Both directions of the listed room, and nothing from the unlisted one.
      expect(storedRows(path).map((row) => row.messageId)).toContain("om_out_listed");
      expect(storedRows(path).map((row) => row.chatId)).toEqual(["oc_listed", "oc_listed"]);
    } finally {
      await harness.dispose();
    }
  });

  it("hands the renderer the port's own promise on the stream path", async () => {
    const path = databasePath();
    const harness = await mountChannel({
      output: "stream",
      observe: { enabled: true, dbPath: path },
    });
    let chain = { onOriginal: 0, onWrapper: 0 };
    const stream = harness.fake.port.stream.bind(harness.fake.port);
    harness.fake.port.stream = (to, input, opts) => {
      const result = stream(to, input, opts);
      chain = watchStreamChain(result);
      return result;
    };
    try {
      await harness.fake.emitMessage(
        fakeMessage({ messageId: "om_identity", chatId: "oc_chat_1", content: "在吗" }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const { emit } = emitterFor(harness);

      emit("step/start", { turn: 1, step: 1 });
      emit("assistant/chunk", { turn: 1, chunk: { type: "text-delta", text: "答案" } });
      emit("assistant/message", {
        turn: 1,
        message: { content: [{ type: "text", text: "答案" }] },
      });
      emit("turn/end", { turn: 1, reason: { kind: "completed" } });

      // The delivery really happened, so the counts below describe a stream that
      // ran rather than one nothing reached.
      await vi.waitFor(() => {
        expect(outboundRows(path)).toHaveLength(1);
      });

      // Both halves chained the port's own promise — the recorder's passive
      // attach and the renderer's settlement — and neither chained a promise
      // built from it. That second half is the pin the count cannot give:
      // `return streaming.then(…)` also chains the port's promise twice, and
      // only the object the renderer received tells the two apart (SPEC A15).
      expect(chain.onOriginal).toBe(2);
      expect(chain.onWrapper).toBe(0);
    } finally {
      await harness.dispose();
    }
  });

  it("stores a plain reply the CoT renderer sends", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    const delivered: SendResult[] = [];
    const send = harness.fake.port.send.bind(harness.fake.port);
    harness.fake.port.send = async (to, input, opts) => {
      const result = await send(to, input, opts);
      delivered.push(result);
      return result;
    };
    try {
      await harness.fake.emitMessage(
        fakeMessage({ messageId: "om_ask_0", chatId: "oc_chat_1", content: "在吗" }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const { emit } = emitterFor(harness);

      // The answer is the turn's last committed text, and the CoT renderer
      // sends it as its own message when the turn closes.
      emit("assistant/message", {
        turn: 1,
        message: { content: [{ type: "text", text: "答案" }] },
      });
      emit("turn/end", { turn: 1, reason: { kind: "completed" } });

      await vi.waitFor(() => {
        expect(delivered).toHaveLength(1);
      });
      await vi.waitFor(() => {
        expect(outboundRows(path)).toHaveLength(1);
      });
      expect(outboundRows(path)[0]).toMatchObject({
        messageId: delivered[0]!.messageId,
        chatId: "oc_chat_1",
        content: "答案",
        direction: "out",
        senderIsBot: true,
      });
    } finally {
      await harness.dispose();
    }
  });

  it("adds no row for an in-place card update", async () => {
    const path = databasePath();
    const harness = await mountChannel({
      output: "stream",
      observe: { enabled: true, dbPath: path },
    });
    try {
      await harness.fake.emitMessage(
        fakeMessage({ messageId: "om_ask_2", chatId: "oc_chat_1", content: "问一句" }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const created = harness.agents.created[0]!;
      const { emit } = emitterFor(harness);

      // One delivered reply first, so the file holds a delivery to compare
      // against: an update that recorded nothing and a store nothing reaches
      // are not the same claim.
      emit("step/start", { turn: 1, step: 1 });
      emit("assistant/chunk", { turn: 1, chunk: { type: "text-delta", text: "答案" } });
      emit("assistant/message", {
        turn: 1,
        message: { content: [{ type: "text", text: "答案" }] },
      });
      emit("turn/end", { turn: 1, reason: { kind: "completed" } });
      await vi.waitFor(() => {
        expect(harness.fake.streams[0]?.closed).toBe(true);
      });
      await vi.waitFor(() => {
        expect(outboundRows(path)).toHaveLength(1);
      });

      const controller = new AbortController();
      const outcome = harness.ctx.waterfall(
        "approval/request",
        {
          agent: created.agent,
          toolName: "bash",
          reason: "escalate sandbox to danger-full-access",
          signal: controller.signal,
        } as HostApprovalRequest,
        async (): Promise<HostApprovalOutcome> => "unavailable",
      );
      await vi.waitFor(() => {
        expect(harness.fake.sent.some((sent) => "card" in sent.input)).toBe(true);
      });

      // Withdrawing the question while its card is already in the room is the
      // one path that edits a card in place rather than sending a new one.
      const before = outboundRows(path);
      expect(before).toHaveLength(1);
      controller.abort();
      expect(await outcome).toBe("cancelled");
      await vi.waitFor(() => {
        expect(harness.fake.updated).toHaveLength(1);
      });
      await settle();

      // An edit is not a delivery: the transcript gains nothing from it.
      expect(outboundRows(path)).toEqual(before);
    } finally {
      await harness.dispose();
    }
  });

  it("adds no row for a send that failed", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    let chain: ChainSite = { onOriginal: false, onWrapper: false };
    const send = harness.fake.port.send.bind(harness.fake.port);
    let failNext = false;
    harness.fake.port.send = (to, input, opts) => {
      const result = failNext
        ? Promise.reject<SendResult>(new Error("send failed (test)"))
        : send(to, input, opts);
      failNext = false;
      chain = watchSendChain(result);
      return result;
    };
    try {
      await harness.fake.emitMessage(
        fakeMessage({ messageId: "om_ask_3", chatId: "oc_chat_1", content: "问一句" }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const { emit } = emitterFor(harness);

      // One reply that did reach the room, so the file holds a delivery for the
      // failure below to be measured against.
      emit("assistant/message", {
        turn: 1,
        message: { content: [{ type: "text", text: "这条发出去了" }] },
      });
      emit("turn/end", { turn: 1, reason: { kind: "completed" } });
      await vi.waitFor(() => {
        expect(outboundRows(path)).toHaveLength(1);
      });
      const delivered = outboundRows(path);

      // The next delivery fails in the transport.
      emit("assistant/message", {
        turn: 2,
        message: { content: [{ type: "text", text: "发不出去的回答" }] },
      });
      failNext = true;
      emit("turn/end", { turn: 2, reason: { kind: "completed" } });
      await vi.waitFor(() => {
        expect(chain.onOriginal || chain.onWrapper).toBe(true);
      });
      await settle();

      // Only what reached the room is recorded: nothing is written for a send
      // the transport refused.
      expect(harness.fake.sent.map((sent) => sent.input)).toEqual([{ markdown: "这条发出去了" }]);
      expect(outboundRows(path)).toEqual(delivered);
      // And the failure changed nothing about the promise the delivery got:
      // the renderer chained the port's own object, not one built from it.
      expect(chain.onOriginal).toBe(true);
      expect(chain.onWrapper).toBe(false);
    } finally {
      await harness.dispose();
    }
  });

  it("keeps the delivery and the port's own promise when the store throws", async () => {
    const path = databasePath();
    const harness = await mountChannel({
      output: "stream",
      observe: { enabled: true, dbPath: path },
    });
    const persist = vi.spyOn(ObserveStore.prototype, "persist").mockImplementation(() => {
      throw new Error("the store exploded (test)");
    });
    let chains: () => number = () => 0;
    const stream = harness.fake.port.stream.bind(harness.fake.port);
    harness.fake.port.stream = (to, input, opts) => {
      const result = stream(to, input, opts);
      chains = countChains(result);
      return result;
    };
    try {
      await harness.fake.emitMessage(
        fakeMessage({ messageId: "om_ask_4", chatId: "oc_chat_1", content: "在吗" }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const { emit } = emitterFor(harness);

      const mark = harness.logs.length;
      emit("step/start", { turn: 1, step: 1 });
      emit("assistant/chunk", { turn: 1, chunk: { type: "text-delta", text: "答案" } });
      emit("assistant/message", {
        turn: 1,
        message: { content: [{ type: "text", text: "答案" }] },
      });
      emit("turn/end", { turn: 1, reason: { kind: "completed" } });

      await vi.waitFor(() => {
        expect(harness.fake.streams[0]?.closed).toBe(true);
      });
      await settle();

      // The room got its answer, whole: recording is attached to a delivery,
      // never a step of it.
      expect(harness.fake.streams[0]!.content).toBe("答案");
      // No fallback message either — a stream that settled is not retried
      // because the transcript could not be written.
      expect(harness.fake.sent).toEqual([]);
      expect(outboundRows(path)).toEqual([]);
      // Two chains on the port's own promise: the decorator's passive attach
      // and the delivery's own. One would mean the delivery was handed a
      // wrapper, which is the timing change §4.3 forbids.
      expect(chains()).toBe(2);
      // Reported, and nothing louder than one warn.
      const added = harness.logs.slice(mark);
      expect(added.filter((line) => line.type === "warn").length).toBeLessThanOrEqual(1);
      expect(added.filter((line) => line.type === "error")).toEqual([]);
    } finally {
      persist.mockRestore();
      await harness.dispose();
    }
  });
});
