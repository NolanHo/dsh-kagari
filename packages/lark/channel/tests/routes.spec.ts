/**
 * Where a session's replies go, as a sibling plugin reads it.
 *
 * The bridge already keeps one binding per session — the room and the kind its
 * replies render into — and this service is a read-only door onto that same
 * map, so a reactor can never believe a different room than the one the answer
 * lands in (`packages/lark-reactor/SPEC.md` §4.1, M3-A). Two things are under
 * test: `installBridge` hands back a handle instead of `void`, and the plugin
 * puts that handle on the context as `larkRoutes` from the same synchronous
 * block that installs the bridge.
 *
 * Every case mounts the real plugin over the fake transport and reads the
 * service off the context, the way the sibling plugin will, so a passing case
 * means the lookup answered — not that the code reads as if it would.
 */

import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CardActionEvent } from "@larksuite/channel";
import { afterEach, describe, expect, it, vi } from "vitest";
// Typed from the package root, which is the only path a sibling plugin has to
// it — the point of exporting it at all.
import type { LarkRoutes } from "../src/index.ts";
import {
  cardControls,
  createFakeSessionQuery,
  createFakeSettings,
  fakeMessage,
  INBOUND_SUBSCRIPTIONS,
  mountChannel,
  SENDER_ID,
} from "./harness.ts";

/** What one mounted channel hands back, for the helpers below. */
type Harness = Awaited<ReturnType<typeof mountChannel>>;

/** Directories these tests let the channel write a database into, removed after each one. */
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

/** A fresh database path under the OS temp directory; never a machine path. */
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "dsh-lark-routes-"));
  directories.push(directory);
  return join(directory, "observe.db");
}

/**
 * The route lookup this deployment put on the context.
 *
 * Read the way the reactor reads it: the untyped service name, asserted onto
 * the interface the package exports.
 * @param harness - the mounted channel.
 * @returns the lookup, or undefined on a deployment that installed no bridge.
 */
function routesOf(harness: Harness): LarkRoutes | undefined {
  return harness.ctx.get("larkRoutes") as LarkRoutes | undefined;
}

/**
 * A card action pressing one session row, from the room the card was published
 * to — the payload's own room has to match the click's, exactly as a message's
 * would.
 * @param value - the row's callback payload.
 * @param chatId - the room the card was sent to.
 * @returns the event the fake transport replays.
 */
function clickAction(value: unknown, chatId: string): CardActionEvent {
  return {
    messageId: "om_card_1",
    chatId,
    operator: { openId: SENDER_ID },
    action: { value, tag: "button" },
  };
}

describe("larkRoutes service", () => {
  it("anchors on the message the running turn claimed, not a queued follow-up", async () => {
    const harness = await mountChannel();
    try {
      const routes = routesOf(harness);
      await harness.fake.emitMessage(fakeMessage({ messageId: "om_first", content: "第一条" }));
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const created = harness.agents.created[0]!;
      await vi.waitFor(() => {
        expect(created.agent.followup).toHaveBeenCalledTimes(1);
      });
      const sessionId = created.sessionId;

      // The turn claims its message: that is the anchor a transcript read uses.
      const claimedId = created.agent.followup.mock.calls[0]![0].id;
      // The host emits this from the agent loop; a test names the event directly
      // and the agent identity the payload carries is the fake one.
      const emit = harness.ctx as unknown as { emit(name: string, payload: unknown): void };
      emit.emit("agent/inbox/claimed", { agent: created.agent, message: { id: claimedId } });
      expect(routes?.chatOfSession(sessionId)?.messageId).toBe("om_first");

      // A second message queues behind the running turn. The latest dispatch
      // moves, but the running turn is still answering the first one.
      await harness.fake.emitMessage(fakeMessage({ messageId: "om_second", content: "第二条" }));
      expect(routes?.chatOfSession(sessionId)?.messageId).toBe("om_first");

      // A new turn has claimed nothing yet: the previous turn's anchor must not
      // survive into it, or a transcript read would answer with the message the
      // last turn consumed.
      (emit.emit as unknown as (name: string, ...args: unknown[]) => void)(
        "session/event",
        { id: sessionId },
        { type: "turn/start", data: { turn: 2 } },
      );
      expect(routes?.chatOfSession(sessionId)?.messageId).toBe("om_second");
    } finally {
      await harness.dispose();
    }
  });

  it("answers with the room a session was bound to by its inbound message", async () => {
    const harness = await mountChannel();
    try {
      const routes = routesOf(harness);
      expect(routes).toBeDefined();

      // The room and kind are the ones the message carried: the same binding
      // the reply path renders through, not a guess from the session id. The
      // message id is the PLATFORM's, which is what lets a sibling plugin tie
      // the turn it sees back to the room's own log (M4-A4).
      await harness.fake.emitMessage(
        fakeMessage({
          chatId: "oc_group_1",
          chatType: "group",
          senderName: "Alice",
          content: "hi all",
        }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const sessionId = harness.agents.created[0]!.sessionId;
      expect(routes!.chatOfSession(sessionId)).toEqual({
        chatId: "oc_group_1",
        chatType: "group",
        messageId: "om_in_1",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("answers undefined for a session id this process never bound", async () => {
    const harness = await mountChannel();
    try {
      const routes = routesOf(harness);
      expect(routes).toBeDefined();
      // One bound session, so the answer below is a miss rather than an empty
      // map: a lookup that answered nothing at all would pass the weak version.
      await harness.fake.emitMessage(fakeMessage({ chatId: "oc_chat_1", content: "hello" }));
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      expect(routes!.chatOfSession(harness.agents.created[0]!.sessionId)).toBeDefined();

      // A session another process opened, and an id that names nothing at all:
      // both are answered, neither throws.
      expect(routes!.chatOfSession("session-from-another-process")).toBeUndefined();
      expect(routes!.chatOfSession("")).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  });

  it("answers before any message arrives, for an id it has never seen", async () => {
    const harness = await mountChannel();
    try {
      const routes = routesOf(harness);
      expect(routes).toBeDefined();
      expect(harness.agents.created).toHaveLength(0);
      // Startup is not a special case: the lookup is a read of an empty map, so
      // it answers rather than throwing before the first message exists.
      expect(routes!.chatOfSession("lark-oc_chat_1")).toBeUndefined();
      expect(routes!.chatOfSession("session-web-ui")).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  });

  it("answers with the room of a session the operator pinned", async () => {
    // The picker's own corpus: the row a person presses is a session that
    // belongs to no chat — which is the whole reason a pick exists.
    const { query } = createFakeSessionQuery([
      {
        id: "session-web-ui",
        cwd: process.cwd(),
        createdAt: Date.now() - 3_600_000,
        messages: [{ text: "在网页上开的那一段", at: Date.now() - 600_000 }],
      },
    ]);
    const harness = await mountChannel({}, { sessionQuery: query });
    try {
      const routes = routesOf(harness);
      expect(routes).toBeDefined();

      // `/sessions` is a channel-owned command: it runs BEFORE acquisition, so
      // nothing is bound yet when the card goes out.
      await harness.fake.emitMessage(fakeMessage({ chatId: "oc_chat_2", content: "/sessions" }));
      await vi.waitFor(() => {
        expect(harness.fake.sent.some((m) => "card" in m.input)).toBe(true);
      });
      const card = (harness.fake.sent.at(-1)!.input as { card: object }).card;
      const row = cardControls(card).find(
        (control) => (control.value as { session?: string }).session === "session-web-ui",
      )!;
      expect(row).toBeDefined();
      await harness.fake.emitCardAction(clickAction(row.value, "oc_chat_2"));

      // The next message continues the pinned session rather than the id this
      // room derives, so that is the id the reply path binds.
      harness.agents.resumable.add("session-web-ui");
      await harness.fake.emitMessage(fakeMessage({ chatId: "oc_chat_2", content: "go on" }));
      await vi.waitFor(() => {
        expect(harness.agents.resumed).toContain("session-web-ui");
      });

      // The pinned session answers with the room its replies are rendered into
      // — and the platform message id of the message that reached it, so the
      // pick moves the identity rather than erasing it.
      expect(routes!.chatOfSession("session-web-ui")).toEqual({
        chatId: "oc_chat_2",
        chatType: "p2p",
        messageId: "om_in_1",
      });
      expect(routes!.chatOfSession("lark-oc_chat_2")).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  });

  it("answers the platform id of the message it dispatched, not the host message id", async () => {
    const harness = await mountChannel();
    try {
      const routes = routesOf(harness);
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_platform_7",
          chatId: "oc_group_7",
          chatType: "group",
          content: "hi all",
        }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const agent = harness.agents.created[0]!.agent;

      // The host mints a fresh `randomUUID()` for every delivery it hands an
      // agent, which no other process can match to anything. The room's own id
      // is the platform's, and that is the one the route has to carry.
      const hostId = agent.followup.mock.calls[0]![0].id;
      expect(routes!.chatOfSession(agent.session.id)).toEqual({
        chatId: "oc_group_7",
        chatType: "group",
        messageId: "om_platform_7",
      });
      expect(routes!.chatOfSession(agent.session.id)!.messageId).not.toBe(hostId);
    } finally {
      await harness.dispose();
    }
  });

  it("answers the newest message dispatched to the session", async () => {
    const harness = await mountChannel();
    try {
      const routes = routesOf(harness);
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_first",
          chatId: "oc_dm",
          chatType: "p2p",
          content: "first",
        }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      const agent = harness.agents.created[0]!.agent;

      // The same conversation, so the same session: a redelivered or repeated
      // ask must move the identity rather than leave the first one behind.
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_second",
          chatId: "oc_dm",
          chatType: "p2p",
          content: "second",
        }),
      );
      await vi.waitFor(() => {
        expect(agent.followup).toHaveBeenCalledTimes(2);
      });
      expect(routes!.chatOfSession(agent.session.id)).toEqual({
        chatId: "oc_dm",
        chatType: "p2p",
        messageId: "om_second",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("answers no id for a conversation a control line never bound", async () => {
    const harness = await mountChannel();
    try {
      const routes = routesOf(harness);
      // A channel command runs BEFORE acquisition, so it binds no session: the
      // conversation has no message the reply path is answering, and the lookup
      // answers nothing at all rather than inventing one.
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_control",
          chatId: "oc_chat_9",
          content: "/status",
        }),
      );
      await vi.waitFor(() => {
        expect(harness.fake.sent.length).toBeGreaterThan(0);
      });
      expect(harness.agents.created).toHaveLength(0);
      expect(routes!.chatOfSession("lark-oc_chat_9")).toBeUndefined();

      // The next real message is what gives that conversation an identity — and
      // the identity is that message's platform id.
      await harness.fake.emitMessage(
        fakeMessage({
          messageId: "om_real",
          chatId: "oc_chat_9",
          content: "在吗",
        }),
      );
      await vi.waitFor(() => {
        expect(harness.agents.created).toHaveLength(1);
      });
      expect(routes!.chatOfSession("lark-oc_chat_9")).toEqual({
        chatId: "oc_chat_9",
        chatType: "p2p",
        messageId: "om_real",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("provides the lookup on a deployment that collects nothing", async () => {
    // Collection is off by default and this deployment names no database. The
    // route lookup is not gated on it: replies are routed either way, so a
    // reactor in a collecting-free process still learns the room.
    const harness = await mountChannel();
    try {
      expect(routesOf(harness)).toBeDefined();
      expect(harness.ctx.get("larkObserve")).toBeUndefined();
    } finally {
      await harness.dispose();
    }
    // The service is the fiber's, like the bridge it reads: nothing outlives
    // the channel that installed it.
    expect(routesOf(harness)).toBeUndefined();
  });

  it("provides the lookup when only the settings document brings the deployment up", async () => {
    const path = databasePath();
    const store = createFakeSettings({ observe: { enabled: true, dbPath: path } });
    const harness = await mountChannel({}, { settings: store.settings });
    try {
      await vi.waitFor(() => {
        expect(harness.fake.state.subscriptions).toBe(INBOUND_SUBSCRIPTIONS);
      });
      expect(routesOf(harness)).toBeDefined();
      // Both services, from the one start that installed the bridge.
      expect(harness.ctx.get("larkObserve")).toBeDefined();
    } finally {
      await harness.dispose();
    }
  });

  it("provides nothing when a deployment role refuses the install", async () => {
    const previous = process.env.DSH_ROLE;
    try {
      process.env.DSH_ROLE = "dev";
      const store = createFakeSettings({ requireRole: "ops" });
      const harness = await mountChannel({}, { settings: store.settings });
      try {
        await vi.waitFor(() => {
          expect(harness.notices.some((line) => line.includes("not installing"))).toBe(true);
        });
        // No bridge, so no routes: a handle here would name rooms for a channel
        // that answers nobody.
        expect(routesOf(harness)).toBeUndefined();
        expect(harness.portConfigs).toHaveLength(0);
      } finally {
        await harness.dispose();
      }
    } finally {
      if (previous === undefined) delete process.env.DSH_ROLE;
      else process.env.DSH_ROLE = previous;
    }
  });

  it("provides nothing when the collection store could not be opened", async () => {
    // Collection turned on in the settings document with nowhere to write: the
    // refusal happens in `bootstrap`, which installs nothing at all — so the
    // lookup that would have been provided beside the bridge is absent too.
    const store = createFakeSettings({ observe: { enabled: true, dbPath: "" } });
    const harness = await mountChannel({}, { settings: store.settings });
    try {
      await vi.waitFor(() => {
        expect(harness.notices.some((line) => line.includes("not installing"))).toBe(true);
      });
      expect(routesOf(harness)).toBeUndefined();
      expect(harness.ctx.get("larkObserve")).toBeUndefined();
      expect(harness.portConfigs).toHaveLength(0);
    } finally {
      await harness.dispose();
    }
  });
});
