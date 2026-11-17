/**
 * The channel's send surface: one message into one room, through the port the
 * replies use.
 *
 * `installBridge` hands back a handle carrying both surfaces, and the plugin
 * provides both to its siblings from the same synchronous block as the install
 * (`docs/m4c-delivery-spec.md` §3.1, criteria M4-C1/M4-C2). What a delivery
 * has to be is what the replies already are: the recording port, so the
 * transcript gains the row; the transport's own failure, neither swallowed nor
 * retried; and no tool anywhere, because a model that could post would be a
 * model that can speak in any room it names.
 *
 * Every case mounts the real plugin over the fake transport and calls the
 * service off the context, the way a sibling plugin does, so a passing case
 * means the lookup answered — not that the code reads as if it would.
 */

import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SendInput, SendOptions, SendResult } from "@larksuite/channel";
import { afterEach, describe, expect, it, vi } from "vitest";
// Typed from the package root, which is the only path a sibling plugin has to
// it — the point of exporting the handle at all.
import type { LarkBridge, LarkRoutes, LarkSendInput } from "../src/index.ts";
import { ObserveStore } from "../src/observe.ts";
import type { ObservedRecord } from "../src/observe.ts";
import { createFakeSettings, createFakeTools, fakeMessage, mountChannel } from "./harness.ts";

/** What one mounted channel hands back, for the helpers below. */
type Harness = Awaited<ReturnType<typeof mountChannel>>;

/** The send half of the handle, as the plugin puts it on the context. */
type LarkSendService = Pick<LarkBridge, "send">;

/** Directories these tests let the channel write a database into, removed after each one. */
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

/** A fresh database path under the OS temp directory; never a machine path. */
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "dsh-lark-send-"));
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

/** The rows this channel delivered, which the transcript marks as outbound. */
function outboundRows(path: string): ObservedRecord[] {
  return storedRows(path).filter((row) => row.direction === "out");
}

/**
 * The send surface this deployment put on the context.
 *
 * Read the way a sibling plugin reads it: the untyped service name, asserted
 * onto the handle the package exports.
 * @param harness - the mounted channel.
 * @returns the send surface, or undefined on a deployment that installed no bridge.
 */
function sendOf(harness: Harness): LarkSendService | undefined {
  return harness.ctx.get("larkSend") as LarkSendService | undefined;
}

/**
 * The route lookup this deployment put on the context, read the same way.
 * @param harness - the mounted channel.
 * @returns the lookup, or undefined on a deployment that installed no bridge.
 */
function routesOf(harness: Harness): LarkRoutes | undefined {
  return harness.ctx.get("larkRoutes") as LarkRoutes | undefined;
}

/**
 * Watch every call the transport itself receives.
 *
 * The fake records only the sends that succeeded, and a failing transport
 * records nothing at all — while "exactly one call" and "no retry" are claims
 * about calls, not about successes. The spy counts both, and keeps each
 * answer's identity so a case can compare the caller's value against what the
 * transport returned rather than against an id this suite typed in.
 * @param harness - the mounted channel.
 * @returns the calls in order, and the results the transport answered with.
 */
function watchTransport(harness: Harness): {
  calls: { to: string; input: SendInput; opts: SendOptions | undefined }[];
  delivered: SendResult[];
} {
  const calls: { to: string; input: SendInput; opts: SendOptions | undefined }[] = [];
  const delivered: SendResult[] = [];
  const transport = harness.fake.port.send.bind(harness.fake.port);
  harness.fake.port.send = async (to, input, opts) => {
    calls.push({ to, input, opts });
    const result = await transport(to, input, opts);
    delivered.push(result);
    return result;
  };
  return { calls, delivered };
}

describe("larkSend service", () => {
  it("is provided after a successful start and answers one delivery", async () => {
    const harness = await mountChannel();
    try {
      const send = sendOf(harness);
      expect(send).toBeDefined();
      // Both surfaces come from the one install: a caller that found the routes
      // has found the send, in the same synchronous block.
      expect(routesOf(harness)).toBeDefined();
      const { calls, delivered } = watchTransport(harness);

      const result = await send!.send("oc_group_1", { markdown: "**报告**" });

      // One call, into the room named, carrying the body as given.
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ to: "oc_group_1", input: { markdown: "**报告**" } });
      expect(harness.fake.sent).toHaveLength(1);
      expect(harness.fake.sent[0]).toMatchObject({
        to: "oc_group_1",
        input: { markdown: "**报告**" },
      });
      // The value the caller gets carries the transport's own id — the same
      // fact the transcript records — rather than one the channel minted.
      expect(delivered).toHaveLength(1);
      expect(result).toEqual({ messageId: delivered[0]!.messageId });
    } finally {
      await harness.dispose();
    }
  });

  it("records the delivery in the transcript, with the text and the returned id", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      const send = sendOf(harness);
      expect(send).toBeDefined();
      // One bound room first, so the row below is a delivery the recorder
      // reached rather than a store nothing had opened, and so the room the
      // send names is the room this session's own route names.
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_ask_1",
          chatId: "oc_chat_1",
          content: "在吗",
        }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const sessionId = harness.agents.created[0]!.sessionId;
      expect(routesOf(harness)!.chatOfSession(sessionId)?.chatId).toBe("oc_chat_1");

      const result = await send!.send("oc_chat_1", { markdown: "**本周报告**" });
      expect(harness.fake.sent).toHaveLength(1);
      // The transport's own id, not one the channel invented for the caller.
      expect(result.messageId).toMatch(/^om_sent_\d+$/);

      // The channel's existing outbound capture, which is the whole point: a
      // delivered report is a delivery like any other, so the transcript holds
      // what the room saw under the platform's own id (M4-C1).
      await vi.waitFor(() => {
        expect(outboundRows(path)).toHaveLength(1);
      });
      const row = outboundRows(path)[0]!;
      expect(row).toMatchObject({
        messageId: result.messageId,
        chatId: "oc_chat_1",
        content: "**本周报告**",
        direction: "out",
        senderIsBot: true,
        addressed: false,
      });
      // One delivery beside the ask, not a rewrite of it.
      expect(storedRows(path)).toHaveLength(2);
      expect(storedRows(path).find((candidate) => candidate.direction === "in")).toMatchObject({
        messageId: "om_ask_1",
        chatId: "oc_chat_1",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("provides neither service when a deployment role refuses the install", async () => {
    const previous = process.env.DSH_ROLE;
    try {
      process.env.DSH_ROLE = "dev";
      const store = createFakeSettings({ requireRole: "ops" });
      const harness = await mountChannel({}, { settings: store.settings });
      try {
        await vi.waitFor(() => {
          expect(harness.notices.some((line) => line.includes("not installing"))).toBe(true);
        });
        // No bridge, so neither surface: a caller tells "no channel here" from
        // the absence of both, and a send that answered would reach for a
        // transport nothing installed.
        expect(routesOf(harness)).toBeUndefined();
        expect(sendOf(harness)).toBeUndefined();
        expect(harness.portConfigs).toHaveLength(0);
      } finally {
        await harness.dispose();
      }
    } finally {
      if (previous === undefined) delete process.env.DSH_ROLE;
      else process.env.DSH_ROLE = previous;
    }
  });

  it("takes both surfaces down with the fiber", async () => {
    const harness = await mountChannel();
    try {
      expect(routesOf(harness)).toBeDefined();
      expect(sendOf(harness)).toBeDefined();
    } finally {
      await harness.dispose();
    }
    // Nothing outlives the channel that installed it: a stopped channel answers
    // nobody, so a send that still resolved here would deliver into a transport
    // that is gone.
    expect(routesOf(harness)).toBeUndefined();
    expect(sendOf(harness)).toBeUndefined();
  });

  it("rejects a failed delivery without retrying or swallowing it", async () => {
    const harness = await mountChannel();
    try {
      const send = sendOf(harness);
      expect(send).toBeDefined();
      const { calls } = watchTransport(harness);
      harness.fake.state.failNextSend = true;

      // The transport's own failure, told to the caller: the channel decides
      // nothing on its behalf (M4-C §3.1).
      await expect(send!.send("oc_chat_1", { text: "送不出去" })).rejects.toThrow(/send failed/);

      // Once, and never again: `failNextSend` is one-shot, so a second call
      // would have SUCCEEDED and been recorded — an empty log beside the one
      // counted call is what tells a retry, or a queue behind the rejection,
      // from the transport's single answer.
      await new Promise((done) => {
        setTimeout(done, 30);
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.to).toBe("oc_chat_1");
      expect(harness.fake.sent).toHaveLength(0);
    } finally {
      await harness.dispose();
    }
  });

  it("rejects an empty room naming it, and never reaches the transport", async () => {
    const harness = await mountChannel();
    try {
      const send = sendOf(harness);
      expect(send).toBeDefined();
      const { calls } = watchTransport(harness);

      // The caller's own mistake, told to the caller: the rejection names the
      // room the call was missing, and the transport is never asked to deliver
      // into nothing (M4-C2).
      await expect(send!.send("", { text: "给谁" })).rejects.toThrow(/room|chat/i);
      expect(calls).toHaveLength(0);
      expect(harness.fake.sent).toHaveLength(0);
    } finally {
      await harness.dispose();
    }
  });

  it("registers no tool for the send surface", async () => {
    const tools = createFakeTools();
    const harness = await mountChannel({}, { tools: tools.service });
    try {
      // The layer the bridge itself describes calls through took nothing: a
      // tool for this surface is exactly what a mount would register, and a
      // model holding one could post into any room it names (M4-C2). The
      // capture is the registry this mount really reads, so an empty list is
      // evidence rather than a service the plugin never saw.
      expect(harness.ctx.get("tools")).toBe(tools.service);
      expect(tools.registered).toEqual([]);

      // The other place it could appear is a chat agent's own layer, so compose
      // one and read that layer whole. This is the exact set the suite's mount
      // already expects — questions shadowed here, artifacts sent here — and it
      // did not grow.
      await harness.fake.emitMessage(fakeMessage());
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const created = harness.agents.created[0]!;
      expect([...created.registeredTools.map((tool) => tool.name)].sort()).toEqual([
        "ask_user_question",
        "send_file",
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("accepts both body shapes without the reply path's options", async () => {
    const harness = await mountChannel();
    try {
      const send = sendOf(harness);
      expect(send).toBeDefined();

      // The two bodies a sibling hands over, each called with the room and
      // nothing else: the reply path aims its sends at a message it answers
      // (`replyTo`), and this caller has none to name.
      const markdownBody: LarkSendInput = { markdown: "# 报告" };
      const textBody: LarkSendInput = { text: "纯文本" };
      const markdown = await send!.send("oc_dm_1", markdownBody);
      const text = await send!.send("oc_dm_2", textBody);

      const sent = harness.fake.sent;
      expect(sent).toHaveLength(2);
      expect(sent[0]).toMatchObject({ to: "oc_dm_1", input: { markdown: "# 报告" } });
      expect(sent[1]).toMatchObject({ to: "oc_dm_2", input: { text: "纯文本" } });
      expect(sent[0]!.opts?.replyTo).toBeUndefined();
      expect(sent[0]!.opts?.replyInThread).toBeUndefined();
      expect(sent[1]!.opts?.replyTo).toBeUndefined();
      expect(sent[1]!.opts?.replyInThread).toBeUndefined();
      // One delivery per call: each answer carries its own id.
      expect(markdown.messageId).not.toBe(text.messageId);
    } finally {
      await harness.dispose();
    }
  });

  it("records an unbound room s kind as unknown, not as a guess", async () => {
    const path = databasePath();
    const harness = await mountChannel({ observe: { enabled: true, dbPath: path } });
    try {
      const send = sendOf(harness);
      // No inbound message first: this process has never bound the room, so it
      // cannot know whether it is a group or a direct message. The row says so
      // by carrying no kind rather than asserting `p2p` — a wrong label would
      // also become what `rooms()` reports for the room (it reads the newest
      // row's kind).
      await send!.send("oc_never_bound", { markdown: "**周报**" });
      await vi.waitFor(() => {
        expect(outboundRows(path)).toHaveLength(1);
      });
      // `null` is this store's spelling of "no kind known"; the point is that the
      // row does not assert one.
      expect(outboundRows(path)[0]).toMatchObject({ chatId: "oc_never_bound", chatType: null });
    } finally {
      await harness.dispose();
    }
  });

  it("refuses a transport answer that carries no message id", async () => {
    const harness = await mountChannel({});
    try {
      const send = sendOf(harness);
      // The transport answers without an id: the shape a caller must never be
      // handed as `{ messageId }`, because it would be recorded as one.
      harness.fake.state.sendWithoutId = true;
      await expect(send!.send("oc_chat_1", { text: "hi" })).rejects.toThrow(/message id/i);
    } finally {
      await harness.dispose();
    }
  });

  it("answers each service name with exactly its own half", async () => {
    const harness = await mountChannel();
    try {
      // The install hands back one handle carrying both halves, but the two
      // service names are separate contracts: a sibling reading `larkRoutes`
      // must not find `send` on it, or "only a caller that asked for the send
      // surface can post" would be a story about the types rather than a fact
      // about the object it holds.
      expect(Object.keys(routesOf(harness) as object)).toEqual(["chatOfSession"]);
      expect(Object.keys(sendOf(harness) as object)).toEqual(["send"]);
    } finally {
      await harness.dispose();
    }
  });
});
