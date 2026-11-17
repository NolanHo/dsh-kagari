/**
 * M4-A5, the platform message id (spec `docs/m4-transcript-spec.md` §4.4):
 * the reactor reads a full transcript, so the message a turn answers is in the
 * room *before* the turn reads it, and the id the room knows it by is the one
 * the channel stores.
 *
 * Two identities exist for one question. The host's `UserMessage.id` is a fresh
 * `randomUUID()` per delivery (SPEC §4.6.3), so a redelivered platform event
 * looks like a new turn under it; the platform id the route carries is stable
 * across deliveries and is the only one a later reader can tie back to Feishu.
 * Hence: dedupe and the audit row key on the route's id, the read excludes that
 * same id so the note never quotes the question back, and the host id remains
 * only as the fallback for a session bound outside an inbound message.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { PreStepDecision } from "@deepseek-ai/dsh-agent";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import {
  auditPath,
  cleanupTempDirs,
  fakeObserve,
  fakeRoutes,
  firePreStep,
  mount,
  observedRow,
  reactorMessages,
  readAuditFile,
  route,
  SESSION_ID,
  textOf,
  userMessage,
} from "./harness.ts";
import type { Mounted } from "./harness.ts";

/** The room every case below binds the session to. */
const ROOM = "oc_team";

/** The platform id of the message the addressed turn is answering. */
const PLATFORM_ID = "om_platform_1";

let mounted: Mounted | undefined;

afterEach(async () => {
  await mounted?.dispose();
  mounted = undefined;
  await cleanupTempDirs();
});

/** The messages a decision admitted; a case that expects one is a case that says so. */
function admitted(decision: PreStepDecision): UserMessage[] {
  if (decision.kind !== "enter")
    throw new Error(`expected an enter decision, got "${decision.kind}"`);
  return decision.messages;
}

/** The text of the one note the reactor appended. */
function noteText(decision: PreStepDecision): string {
  const note = reactorMessages(admitted(decision)).at(-1);
  if (note === undefined) throw new Error("expected the reactor to append a note");
  return textOf(note);
}

/**
 * The rooms this process bound, with the platform id the route carries.
 * @param messageId - the platform id of the message just dispatched, when the
 *   case is about a turn that arrived as an inbound message.
 * @returns the scripted lookup.
 */
function bound(messageId?: string) {
  return fakeRoutes({ [SESSION_ID]: route(ROOM, "group", messageId) });
}

describe("the platform message id", () => {
  it("stamps the audit row with the id the route carries", async () => {
    const path = auditPath();
    const observe = fakeObserve([
      observedRow({ chatId: ROOM, senderName: "Alice", content: "灰度定在周四" }),
    ]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(PLATFORM_ID), observe });
    const offered = [userMessage("灰度上线谁负责？")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(noteText(decision)).toContain("Alice: 灰度定在周四");
    // The host's own id names nothing in the room — it is a fresh UUID per
    // delivery — so the record has to carry the platform's id instead.
    expect(offered[0]?.id).not.toBe(PLATFORM_ID);
    const file = readAuditFile(path);
    expect(file.rows).toHaveLength(1);
    expect(file.rows[0]).toMatchObject({
      session_id: SESSION_ID,
      chat_id: ROOM,
      message_id: PLATFORM_ID,
      outcome: "injected",
    });
  });

  it("names the message being answered in the room read, so the store can leave it out", async () => {
    const path = auditPath();
    const observe = fakeObserve([
      observedRow({ chatId: ROOM, senderName: "Alice", content: "灰度定在周四" }),
    ]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(PLATFORM_ID), observe });

    await firePreStep(mounted, { messages: [userMessage("灰度上线谁负责？")] });

    // The room read names the message being answered, so the store leaves it out
    // of the newest-N selection (M4 §4.1 `exclude`) rather than the reactor
    // filtering afterwards: the question must not take a slot, and must not come
    // back as a line of the note.
    expect(observe.calls).toHaveLength(1);
    expect(observe.calls[0]?.chatId).toBe(ROOM);
    expect(observe.calls[0]?.options?.exclude).toEqual([PLATFORM_ID]);
  });

  it("falls back to the host message id, and excludes nothing, when the route carries none", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    // A session this process bound outside an inbound message: no platform id
    // was ever dispatched on it, so the host's own id is all the record can carry.
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    const offered = [userMessage("灰度上线谁负责？")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(noteText(decision)).toContain("room said something");
    const file = readAuditFile(path);
    expect(file.rows).toHaveLength(1);
    expect(file.rows[0]?.message_id).toBe(offered[0]?.id);
    // Nothing to exclude: no platform id belongs to this turn.
    expect(observe.calls[0]?.options?.exclude).toBeUndefined();
  });

  it("does not package or record a redelivered platform event twice", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(PLATFORM_ID), observe });
    // One platform event, delivered twice: the channel builds the host message
    // fresh on each delivery, so the two ids differ while the room's message —
    // and therefore the route's id — does not.
    const first = userMessage("灰度上线谁负责？");
    const redelivered = userMessage("灰度上线谁负责？");
    expect(redelivered.id).not.toBe(first.id);

    const firstDecision = await firePreStep(mounted, { messages: [first] });
    expect(reactorMessages(admitted(firstDecision))).toHaveLength(1);

    const secondOffered = [redelivered];
    const secondDecision = await firePreStep(mounted, { messages: secondOffered });

    // Untouched, and neither packaged nor recorded a second time: the second
    // sighting is the same platform message, not a second turn.
    expect(admitted(secondDecision)).toBe(secondOffered);
    expect(reactorMessages(admitted(secondDecision))).toEqual([]);
    expect(observe.calls).toHaveLength(1);
    const file = readAuditFile(path);
    expect(file.rows).toHaveLength(1);
    expect(file.rows[0]?.message_id).toBe(PLATFORM_ID);
    expect(file.rows[0]?.outcome).toBe("injected");
  });

  it("never quotes the message being answered back into the note", async () => {
    const path = auditPath();
    const question = "SENTINEL-QUESTION 灰度上线谁负责？";
    // A full transcript: the question is in the store before the turn reads it —
    // that is what M4-A adds — under the same platform id the route carries.
    const observe = fakeObserve([
      observedRow({ chatId: ROOM, senderName: "Alice", content: "灰度定在周四" }),
      observedRow({ chatId: ROOM, senderName: "Bob", content: question, messageId: PLATFORM_ID }),
    ]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(PLATFORM_ID), observe });
    const offered = [userMessage(question)];

    const decision = await firePreStep(mounted, { messages: offered });

    const note = noteText(decision);
    // The room's history is the note's job...
    expect(note).toContain("Alice: 灰度定在周四");
    // ...and the question is not: quoting it back frames the current request as
    // room chatter, which is exactly what the note must not do.
    expect(note).not.toContain("SENTINEL-QUESTION");
    expect(note).not.toContain("Bob");
    // The note carries the history and only the history — the answered row was
    // dropped before the newest-N selection, not after it.
    expect(readAuditFile(path).rows[0]).toMatchObject({
      outcome: "injected",
      rows_used: 1,
      chars: note.length,
    });
  });
});
