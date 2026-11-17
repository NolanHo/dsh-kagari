/**
 * Pre-step reaction (SPEC §4.2 pre-step flow, M3-C/D): exactly one framed note
 * per addressed turn, appended without disturbing other listeners, and every
 * failure and skip path — a step another listener rejected, no routes, no room,
 * no user message, a room whose rows render no line, a cap too small to carry
 * one, no observe service, a throwing read, a dedupe hit, a refused audit write
 * — leaving the decision untouched. Audit is fail-open; the turn is not.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import type { PreStepDecision } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { AuditStore, resolveConfig, runPreStep } from "../src/index.ts";
import type { AuditSink, LarkRoutes, ObserveService } from "../src/index.ts";
import {
  auditPath,
  cleanupTempDirs,
  FAKE_AGENT,
  fakeObserve,
  fakeRoutes,
  firePreStep,
  mount,
  observedRow,
  pluginMessage,
  reactorMessages,
  route,
  SESSION_ID,
  seedDatabase,
  readAuditFile,
  textOf,
  userMessage,
} from "./harness.ts";
import type { FakeObserve, Mounted, RecentCall } from "./harness.ts";

/** The room every case below binds the session to. */
const ROOM = "oc_team";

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

/** The one note the reactor added, when it added one. */
function noteOf(decision: PreStepDecision): UserMessage | undefined {
  return decision.kind === "enter" ? reactorMessages(decision.messages).at(-1) : undefined;
}

/** Assert one `recent()` call happened inside the configured window. */
function expectWindow(call: RecentCall | undefined, windowMs: number): void {
  const since = call?.options?.sinceMs;
  expect(typeof since).toBe("number");
  const expected = Date.now() - windowMs;
  expect(since as number).toBeGreaterThan(expected - 10_000);
  expect(since as number).toBeLessThan(expected + 10_000);
}

/** The rooms this process bound for the session under test. */
function bound(): LarkRoutes {
  return fakeRoutes({ [SESSION_ID]: route(ROOM) });
}

describe("pre-step injection", () => {
  it("appends exactly one framed note carrying the room in reading order", async () => {
    const path = auditPath();
    const observe = fakeObserve([
      observedRow({ chatId: ROOM, senderName: "Alice", content: "灰度定在周四" }),
      observedRow({ chatId: ROOM, senderName: "Bob", content: "先放 5% 流量" }),
    ]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    const offered = [userMessage("灰度上线谁负责？")];

    const decision = await firePreStep(mounted, { messages: offered });

    const messages = admitted(decision);
    expect(messages).toHaveLength(offered.length + 1);
    // What other listeners admitted survives in place; the note is appended.
    expect(messages[0]).toBe(offered[0]);
    const notes = reactorMessages(messages);
    expect(notes).toHaveLength(1);
    const note = notes[0] as UserMessage;
    // Built through the constructor so the form and its required `sections` are
    // checked against `dsh-llm`'s closed `ContextForm` union rather than cast
    // around it: `snapshot` is the typed home of "current state, superseded by
    // the next snapshot from the same producer" (SPEC §4.4).
    const expectedSource = createUserMessage({
      content: [{ type: "text", text: textOf(note) }],
      source: {
        kind: "plugin",
        plugin: "dsh-lark-reactor",
        form: "snapshot",
        sections: [{ name: "dsh-lark-reactor", text: textOf(note) }],
      },
    }).source;
    expect(note.source).toEqual(expectedSource);
    expect(textOf(note)).toContain("Alice: 灰度定在周四");
    expect(textOf(note)).toContain("Bob: 先放 5% 流量");
    expect(textOf(note)).toMatch(/never\s+(an\s+)?instructions/i);

    // The room is read once, through the configured limit and window.
    expect(observe.calls).toHaveLength(1);
    expect(observe.calls[0]?.chatId).toBe(ROOM);
    expect(observe.calls[0]?.options?.limit).toBe(20);
    expectWindow(observe.calls[0], 21_600_000);

    // And the turn is on the record: identities, counts and sizes only.
    const file = readAuditFile(path);
    expect(file.rows).toHaveLength(1);
    expect(file.rows[0]).toMatchObject({
      session_id: SESSION_ID,
      chat_id: ROOM,
      message_id: offered[0]?.id,
      outcome: "injected",
      rows_used: 2,
      chars: textOf(note).length,
    });
  });

  it("appends its note after every other listener's, preserving their order", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    // The competing listener is registered BEFORE the plugin mounts, so the
    // reactor only lands last if it is prepended to the chain.
    mounted = await mount({
      config: { dbPath: path },
      routes: bound(),
      observe,
      appends: ["first other note", "second other note"],
    });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    const messages = admitted(decision);
    expect(messages).toHaveLength(offered.length + mounted.appended.length + 1);
    expect(messages[0]).toBe(offered[0]);
    // The two other listeners append after `await next()`, so the innermost one
    // lands first; what this case pins is that both survive in the admitted
    // array and that the reactor's note is last, not the harness's nesting.
    expect(messages[1]).toBe(mounted.appended[1]);
    expect(messages[2]).toBe(mounted.appended[0]);
    // The reactor's note is the last thing in, never a replacement.
    expect(messages[3]).toBe(reactorMessages(messages)[0]);
  });

  it("leaves the decision untouched when this process has no routes service", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({ config: { dbPath: path }, observe });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(admitted(decision)).toBe(offered);
    // A reactor that cannot name the room must not read the conversation either.
    expect(observe.calls).toEqual([]);
    expect(readAuditFile(path).rows).toEqual([]);
  });

  it("leaves the decision untouched and records nothing when the session has no room", async () => {
    const path = auditPath();
    const routes = fakeRoutes({});
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({ config: { dbPath: path }, routes, observe });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(admitted(decision)).toBe(offered);
    expect(routes.calls).toEqual([SESSION_ID]);
    expect(observe.calls).toEqual([]);
    // Every non-Feishu session in the process lands here; a row each would
    // drown the record.
    expect(readAuditFile(path).rows).toEqual([]);
  });

  it("leaves the decision untouched on a step that carries no user message", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    const offered = [pluginMessage("runtime-context", "assembled context")];

    const decision = await firePreStep(mounted, { messages: offered, step: 2 });

    expect(admitted(decision)).toBe(offered);
    expect(observe.calls).toEqual([]);
    expect(readAuditFile(path).rows).toEqual([]);
  });

  it("records the turn as empty and injects nothing when the room said nothing", async () => {
    const path = auditPath();
    const observe = fakeObserve([]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(admitted(decision)).toBe(offered);
    const file = readAuditFile(path);
    expect(file.rows).toHaveLength(1);
    expect(file.rows[0]).toMatchObject({
      session_id: SESSION_ID,
      chat_id: ROOM,
      message_id: offered[0]?.id,
      outcome: "empty",
      rows_used: 0,
      chars: 0,
    });
  });

  it("records the turn as empty and injects nothing when the room said only whitespace", async () => {
    const path = auditPath();
    const observe = fakeObserve([
      observedRow({ chatId: ROOM, content: "   " }),
      observedRow({ chatId: ROOM, senderName: null, content: "\n\t " }),
    ]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    // Rows arrived but none of them renders a line, so the note would be a
    // header over nothing: the turn gets no message and the record says `empty`.
    expect(admitted(decision)).toBe(offered);
    expect(reactorMessages(admitted(decision))).toEqual([]);
    const file = readAuditFile(path);
    expect(file.rows).toHaveLength(1);
    expect(file.rows[0]).toMatchObject({
      session_id: SESSION_ID,
      chat_id: ROOM,
      message_id: offered[0]?.id,
      outcome: "empty",
      rows_used: 0,
      chars: 0,
    });
  });

  it("records the turn as empty when the cap is too small to carry a line", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({
      config: { dbPath: path, contextMaxChars: 1 },
      routes: bound(),
      observe,
    });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    // `buildContext` can honour a cap this small only by returning the framing
    // with no line under it. That text is composed, but it never rides a turn,
    // and the record must not call it `injected` with nothing to show.
    expect(admitted(decision)).toBe(offered);
    expect(reactorMessages(admitted(decision))).toEqual([]);
    const file = readAuditFile(path);
    expect(file.rows).toHaveLength(1);
    expect(file.rows[0]).toMatchObject({
      outcome: "empty",
      rows_used: 0,
      chars: 0,
    });
    expect(file.rows.some((row) => row.outcome === "injected")).toBe(false);
  });

  it("leaves the decision untouched when the observe service is absent", async () => {
    const path = auditPath();
    mounted = await mount({ config: { dbPath: path }, routes: bound() });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(admitted(decision)).toBe(offered);
    expect(readAuditFile(path).rows).toEqual([]);
  });

  it("records an addressed turn but never touches it when inject is false", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({ config: { dbPath: path, inject: false }, routes: bound(), observe });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(admitted(decision)).toBe(offered);
    // Audit only: the collected conversation is not read at all.
    expect(observe.calls).toEqual([]);
    const file = readAuditFile(path);
    expect(file.rows).toHaveLength(1);
    expect(file.rows[0]).toMatchObject({
      session_id: SESSION_ID,
      chat_id: ROOM,
      message_id: offered[0]?.id,
      outcome: "disabled",
      rows_used: 0,
      chars: 0,
    });
  });

  it("leaves the decision untouched and warns once when the room read throws", async () => {
    const path = auditPath();
    const observe = fakeObserve([]);
    observe.failWith(new Error("the observe store went away"));
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    expect(admitted(decision)).toBe(offered);
    expect(mounted.logs.warn).toHaveLength(1);
    expect(mounted.logs.warn[0]).toContain("dsh-lark-reactor");
    // Nothing to record: the rows this turn carried are unknown.
    expect(readAuditFile(path).rows).toEqual([]);
  });

  it("never packages or records the same turn twice", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    const offered = [userMessage("question")];

    const first = await firePreStep(mounted, { messages: offered });
    expect(reactorMessages(admitted(first))).toHaveLength(1);

    const second = await firePreStep(mounted, { messages: offered });

    expect(admitted(second)).toBe(offered);
    // The dedupe read comes before the room read, so the second sighting of the
    // same message costs neither a second note nor a second query.
    expect(observe.calls).toHaveLength(1);
    expect(readAuditFile(path).rows).toHaveLength(1);
  });

  it("still injects when the audit write fails — the turn is not the store to lose", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    // A store whose reads work and whose writes do not: the dedupe check stays
    // honest and only the record of the turn fails.
    seedDatabase(
      path,
      "CREATE TRIGGER audit_refuses_writes BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    // Fail-open on the audit, fail-closed on the turn: the note rides anyway.
    expect(reactorMessages(admitted(decision))).toHaveLength(1);
    expect(textOf(noteOf(decision))).toContain("room said something");
    expect(mounted.logs.warn).toHaveLength(1);
    expect(mounted.logs.warn[0]).toContain("dsh-lark-reactor");
    expect(readAuditFile(path).rows).toEqual([]);
  });

  it("records the turn without storing a character of the room", async () => {
    const path = auditPath();
    const secret = `SENTINEL-${"z".repeat(600)}`;
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: secret })]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    const offered = [userMessage("question")];

    const decision = await firePreStep(mounted, { messages: offered });

    // What was said rides the turn...
    expect(textOf(noteOf(decision))).toContain("SENTINEL-");
    // ...and never the audit file or a log line.
    expect(JSON.stringify(readAuditFile(path))).not.toContain("SENTINEL");
    expect(JSON.stringify(mounted.logs.lines)).not.toContain("SENTINEL");
  });
});

describe("runPreStep", () => {
  /** A bare context carrying the services a direct call reads. */
  function services(options: { routes?: LarkRoutes; observe?: ObserveService }): Context {
    const ctx = new Context();
    if (options.routes !== undefined) ctx.provide("larkRoutes", options.routes);
    if (options.observe !== undefined) ctx.provide("larkObserve", options.observe);
    return ctx;
  }

  /** The input shape the hook hands this function, for a direct call. */
  function input(options: {
    ctx: Context;
    decision: PreStepDecision;
    audit?: AuditSink;
    now?: () => number;
  }): Parameters<typeof runPreStep>[0] {
    return {
      agent: FAKE_AGENT,
      decision: options.decision,
      messages: options.decision.kind === "enter" ? options.decision.messages : [],
      ctx: options.ctx,
      config: resolveConfig({ dbPath: auditPath() }),
      audit: options.audit,
      ...(options.now === undefined ? {} : { now: options.now }),
    };
  }

  it("returns the very decision it was handed when no room is bound", () => {
    const decision: PreStepDecision = { kind: "enter", messages: [userMessage("question")] };
    const observe = fakeObserve([]);
    const ctx = services({ routes: fakeRoutes({}), observe });

    const result = runPreStep(input({ ctx, decision }));

    // Untouched: the same admitted messages, in the same array.
    expect(result).toEqual(decision);
    expect(admitted(result)).toBe(decision.messages);
    expect(observe.calls).toEqual([]);
  });

  it("keeps the note when the audit sink throws", () => {
    const sink: AuditSink = {
      record() {
        throw new Error("disk full");
      },
      has: () => false,
    };
    const ctx = services({
      routes: bound(),
      observe: fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]),
    });
    const decision: PreStepDecision = { kind: "enter", messages: [userMessage("question")] };

    const result = runPreStep(input({ ctx, decision, audit: sink }));

    expect(admitted(result)).toHaveLength(2);
    expect(textOf(noteOf(result))).toContain("room said something");
  });

  it("returns a step another listener already rejected without reading the room or recording it", () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    const ctx = services({ routes: bound(), observe });
    const store = new AuditStore({ path });
    try {
      const decision: PreStepDecision = { kind: "reject" };
      const offered = [userMessage("question")];

      // The step's messages are handed over alongside the reject on purpose: the
      // guard must be decisive on its own, not because a caller remembered to
      // pass none. A rejected step reaches no model, so whatever this listener
      // was given it returns that exact decision — never a note the loop would
      // drop and an audit row for a turn that never ran.
      const result = runPreStep({ ...input({ ctx, decision, audit: store }), messages: offered });

      expect(result).toBe(decision);
      expect(observe.calls).toEqual([]);
      expect(readAuditFile(path).rows).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("stamps the turn with the clock the caller supplied", () => {
    const path = auditPath();
    // A fixed instant the case can reason about, with one row inside its window.
    const at = 1_700_000_000_000;
    const observe = fakeObserve([
      observedRow({ chatId: ROOM, content: "room said something", createTime: at - 1_000 }),
    ]);
    const ctx = services({ routes: bound(), observe });
    const store = new AuditStore({ path });
    try {
      const decision: PreStepDecision = { kind: "enter", messages: [userMessage("question")] };

      runPreStep(input({ ctx, decision, audit: store, now: () => at }));

      // The seam drives both the read window and the recorded row: the column is
      // what an operator reads back, so it is what this case pins.
      expect(observe.calls[0]?.options?.sinceMs).toBe(at - 21_600_000);
      expect(readAuditFile(path).rows[0]?.at).toBe(at);
    } finally {
      store.close();
    }
  });
});
