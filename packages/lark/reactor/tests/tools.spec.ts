/**
 * The three read-only reactor tools (SPEC §4.2 tools): their names and
 * arguments, what they report, and that the two room-scoped answers —
 * `reactor_preview` and `reactor_audit` — read **the calling turn's own room**,
 * resolved from the execution's agent, while `reactor_preview` writes no audit
 * row and touches no turn and the in-process `larkReactor.audit` service stays
 * unscoped for the operator (M4 §4.7).
 */
import { afterEach, describe, expect, it } from "vitest";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import {
  firePreStep,
  mount,
  observedRow,
  readAuditFile,
  reactorMessages,
  route,
  SESSION_ID,
  textOf,
  userMessage,
  auditPath,
  cleanupTempDirs,
  fakeAgent,
  fakeObserve,
  fakeRoutes,
  seedDatabase,
} from "./harness.ts";
import type { Mounted } from "./harness.ts";
import type { ReactorAudit, ReactorPreview, ReactorStatus } from "../src/index.ts";

/** The room every case below binds the session to. */
const ROOM = "oc_team";

/** A second room the store holds rows for, which no case may ever read. */
const OTHER_ROOM = "oc_other";

/** A second session, bound to the second room — the one a call from the first must never read. */
const OTHER_SESSION = "lark-oc_other";

let mounted: Mounted | undefined;

afterEach(async () => {
  await mounted?.dispose();
  mounted = undefined;
  await cleanupTempDirs();
});

/**
 * The execution context a spec's tool call runs under.
 *
 * Only `signal` and `agent` are read: the registry sets `agent` from the agent
 * loop, which is where `reactor_preview` gets its room.
 * @param agent - the agent the call runs on behalf of; absent is a call the
 *   registry made outside any agent loop.
 * @returns the execution context, typed as the host's.
 */
function exec(agent?: Agent): ToolRunContext {
  const base = { signal: new AbortController().signal };
  return (agent === undefined ? base : { ...base, agent }) as unknown as ToolRunContext;
}

/** A call with no agent behind it — every tool answers for the calling turn's room, so all three refuse this shape. */
const EXEC = exec();

/** A call the agent loop made on behalf of the session under test. */
const CALLER = exec(fakeAgent(SESSION_ID));

/** The rooms this process bound for the session under test. */
function bound() {
  return fakeRoutes({ [SESSION_ID]: route(ROOM) });
}

/** The two rooms two sessions are bound to, for the callers that must not see across them. */
function boundBoth() {
  return fakeRoutes({ [SESSION_ID]: route(ROOM), [OTHER_SESSION]: route(OTHER_ROOM) });
}

/**
 * Put both rooms on the record through the plugin's own writer: two addressed
 * turns in the first room, then one in the second, so the newest row overall
 * belongs to the other room.
 * @param path - the audit database to mount over.
 * @returns the scripted lookup, the observe service, and the questions asked.
 */
async function seedTwoRooms(path: string): Promise<{
  routes: ReturnType<typeof boundBoth>;
  observe: ReturnType<typeof fakeObserve>;
  asked: { first: UserMessage; second: UserMessage; other: UserMessage };
}> {
  const routes = boundBoth();
  const observe = fakeObserve([
    observedRow({ chatId: ROOM, senderName: "Alice", content: "ROOM-A history" }),
    observedRow({ chatId: OTHER_ROOM, senderName: "Mallory", content: "OTHER-ROOM sentinel" }),
  ]);
  mounted = await mount({ config: { dbPath: path }, routes, observe });
  const first = userMessage("room A first question");
  const second = userMessage("room A second question");
  const other = userMessage("room B question");
  await firePreStep(mounted, { messages: [first], agent: fakeAgent(SESSION_ID) });
  await firePreStep(mounted, { messages: [second], agent: fakeAgent(SESSION_ID) });
  await firePreStep(mounted, { messages: [other], agent: fakeAgent(OTHER_SESSION) });
  return { routes, observe, asked: { first, second, other } };
}

/**
 * Put one more row on the record, in the **other** room, as the newest row of
 * the whole table and with values the first room never had.
 *
 * A case that only seeds both rooms cannot tell "this room's newest row" from
 * "the table's newest row" apart: the rows exist, but a scoped answer and an
 * unscoped one look alike. This row carries a far-future `at` and the `disabled`
 * outcome, neither of which the room under test ever records, so either value
 * appearing in a scoped answer is the leak the case is looking for.
 * @param path - the audit database to append to.
 * @returns the `at` the seeded row carries.
 */
function seedOtherRoomNewest(path: string): number {
  const at = 9_999_999_999_999;
  seedDatabase(
    path,
    `INSERT INTO audit (at, session_id, chat_id, message_id, outcome, rows_used, chars) VALUES ` +
      `(${String(at)}, '${OTHER_SESSION}', '${OTHER_ROOM}', 'msg_other_newest', 'disabled', 0, 0)`,
  );
  return at;
}

/**
 * Run one tool call that must fail, and report what it failed with.
 * @param run - the call under test.
 * @returns the failure's message.
 */
async function failureMessage(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the call to fail, but it answered");
}

/** One registered tool, or a failure naming the tool that is missing. */
function tool(name: string) {
  const definition = mounted?.tools.get(name);
  if (definition === undefined) throw new Error(`${name} is not registered`);
  return definition;
}

describe("reactor tools", () => {
  it("registers the three read-only tools with their arguments", async () => {
    mounted = await mount({
      config: { dbPath: auditPath() },
      routes: bound(),
      observe: fakeObserve([]),
    });

    expect([...mounted.tools.keys()].sort()).toEqual([
      "reactor_audit",
      "reactor_preview",
      "reactor_status",
    ]);
    expect(tool("reactor_preview").parameters).toMatchObject({
      type: "object",
      properties: { limit: { type: expect.stringMatching(/integer|number/) } },
    });
    // No room id, ever: the tool reads the turn's own room from its agent, and a
    // schema that could name one would be a cross-room read any chat user could
    // ask the model for (SPEC §4.2 tools).
    expect(tool("reactor_preview").parameters?.properties).not.toHaveProperty("chatId");
    expect(tool("reactor_preview").parameters?.required ?? []).toEqual([]);
    // Both budgets are optional: the tool falls back to the configured values.
    expect(tool("reactor_audit").parameters?.required ?? []).toEqual([]);
    expect(tool("reactor_audit").parameters).toMatchObject({
      properties: { limit: { type: expect.stringMatching(/integer|number/) } },
    });
  });

  it("reactor_status reports the deployment and the newest row, with no content", async () => {
    const path = auditPath();
    const observe = fakeObserve([
      observedRow({ chatId: ROOM, content: "SENTINEL room said something" }),
    ]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });

    const empty = (await tool("reactor_status").execute({}, CALLER)) as ReactorStatus;
    expect(empty).toEqual({ enabled: true, dbPath: path, rows: 0 });

    await firePreStep(mounted, { messages: [userMessage("question")] });

    const after = (await tool("reactor_status").execute({}, CALLER)) as ReactorStatus;
    expect(after.rows).toBe(1);
    expect(typeof after.lastAt).toBe("number");
    expect(after.lastOutcome).toBe("injected");
    // A status line names counts, never what was said.
    expect(JSON.stringify(after)).not.toContain("SENTINEL");
  });

  it("reactor_audit returns the newest rows of the calling room, newest first, and honours a limit", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    const first = userMessage("first question");
    const second = userMessage("second question");
    await firePreStep(mounted, { messages: [first] });
    await firePreStep(mounted, { messages: [second] });

    const value = (await tool("reactor_audit").execute({}, CALLER)) as ReactorAudit;
    expect(value.count).toBe(2);
    expect(value.rows.map((row) => row.messageId)).toEqual([second.id, first.id]);
    expect(value.rows[0]).toMatchObject({
      sessionId: SESSION_ID,
      chatId: ROOM,
      outcome: "injected",
      rowsUsed: 1,
      chars: expect.any(Number),
    });

    const one = (await tool("reactor_audit").execute({ limit: 1 }, CALLER)) as ReactorAudit;
    expect(one.count).toBe(1);
    expect(one.rows.map((row) => row.messageId)).toEqual([second.id]);
  });

  it("reactor_audit reads 20 rows by default", async () => {
    const path = auditPath();
    mounted = await mount({ config: { dbPath: path }, routes: bound() });
    // Rows written by another writer, as a previous boot's would be.
    const values = Array.from(
      { length: 25 },
      (_unused, index) =>
        `(${String(index)}, 'lark-${ROOM}', '${ROOM}', 'msg-${String(index)}', 'injected', 1, 10)`,
    );
    seedDatabase(
      path,
      `INSERT INTO audit (at, session_id, chat_id, message_id, outcome, rows_used, chars) VALUES ${values.join(",")}`,
    );

    const value = (await tool("reactor_audit").execute({}, CALLER)) as ReactorAudit;

    expect(value.count).toBe(20);
    expect(value.rows.map((row) => row.messageId)).toEqual(
      Array.from({ length: 20 }, (_unused, index) => `msg-${String(24 - index)}`),
    );
  });

  it("reactor_preview composes exactly the text a turn would carry, and writes nothing", async () => {
    const path = auditPath();
    const rows = [
      observedRow({ chatId: ROOM, senderName: "Alice", content: "灰度定在周四" }),
      observedRow({ chatId: ROOM, senderName: "Bob", content: "先放 5% 流量" }),
    ];
    const observe = fakeObserve(rows);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });

    const value = (await tool("reactor_preview").execute({}, CALLER)) as ReactorPreview;

    expect(value.rows).toBe(2);
    expect(value.text).toContain("Alice: 灰度定在周四");
    expect(value.text).toContain("Bob: 先放 5% 流量");
    // Nothing is written and no turn is touched: a preview is a read.
    expect(readAuditFile(path).rows).toEqual([]);
    expect(observe.calls).toHaveLength(1);
    expect(observe.calls[0]?.chatId).toBe(ROOM);
    expect(observe.calls[0]?.options?.limit).toBe(20);
    const since = observe.calls[0]?.options?.sinceMs;
    expect(typeof since).toBe("number");
    expect(since as number).toBeGreaterThan(Date.now() - 21_600_000 - 10_000);
    expect(since as number).toBeLessThan(Date.now() - 21_600_000 + 10_000);

    // The exact text: the same note the hook puts into a turn in that room.
    const decision = await firePreStep(mounted, { messages: [userMessage("question")] });
    if (decision.kind !== "enter") throw new Error("expected an enter decision");
    expect(textOf(reactorMessages(decision.messages).at(-1))).toBe(value.text);

    // A caller's own budget is passed through.
    const limited = (await tool("reactor_preview").execute({ limit: 1 }, CALLER)) as ReactorPreview;
    expect(limited.rows).toBe(1);
    // Call 0 is the first preview, call 1 is the hook's own per-step room read
    // (fired above), so the caller's budget is the third read.
    expect(observe.calls[2]?.options?.limit).toBe(1);
  });

  it("reactor_preview composes the calling turn's own room, resolved from its agent", async () => {
    const path = auditPath();
    const routes = bound();
    const observe = fakeObserve([
      observedRow({ chatId: ROOM, senderName: "Alice", content: "CALLER-ROOM line" }),
    ]);
    mounted = await mount({ config: { dbPath: path }, routes, observe });

    const value = (await tool("reactor_preview").execute({}, CALLER)) as ReactorPreview;

    expect(value.rows).toBe(1);
    expect(value.text).toContain("CALLER-ROOM line");
    // The room came from the execution's agent, through the same lookup the
    // reply path uses — not from anywhere the caller could choose.
    expect(routes.calls).toEqual([SESSION_ID]);
    expect(observe.calls.map((call) => call.chatId)).toEqual([ROOM]);
    expect(readAuditFile(path).rows).toEqual([]);
  });

  it("reactor_preview never shows one room the collected messages of another", async () => {
    const path = auditPath();
    const observe = fakeObserve([
      observedRow({ chatId: ROOM, senderName: "Alice", content: "CALLER-ROOM line" }),
      observedRow({ chatId: OTHER_ROOM, senderName: "Mallory", content: "OTHER-ROOM sentinel" }),
    ]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });

    const value = (await tool("reactor_preview").execute({}, CALLER)) as ReactorPreview;

    expect(value.text).toContain("CALLER-ROOM line");
    // Two rooms' rows are in the store; the caller sees its own and nothing else.
    expect(value.text).not.toContain("OTHER-ROOM sentinel");
    expect(value.text).not.toContain("Mallory");
    expect(observe.calls.map((call) => call.chatId)).toEqual([ROOM]);
  });

  it("reactor_preview fails naming why when the call has no room behind it", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "CALLER-ROOM line" })]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });

    // An execution the agent loop never stamped: nothing says which turn this is.
    await expect(tool("reactor_preview").execute({}, EXEC)).rejects.toThrow(
      /needs the calling turn's room, but this call carries no agent/,
    );
    // An agent whose session this process never bound to a room.
    await expect(
      tool("reactor_preview").execute({}, exec(fakeAgent("lark-oc_stranger"))),
    ).rejects.toThrow(/needs the calling turn's room, but session "lark-oc_stranger" has no route/);

    // Neither refusal reads a room, and both name the reason rather than
    // answering with some other room's conversation.
    expect(observe.calls).toEqual([]);

    // And a process where `lark-channel` never provided the lookup at all.
    await mounted.dispose();
    mounted = await mount({ config: { dbPath: path }, observe });
    await expect(tool("reactor_preview").execute({}, CALLER)).rejects.toThrow(
      /needs the calling turn's room, but this process provides no larkRoutes/,
    );
    expect(observe.calls).toEqual([]);
  });

  it("reactor_preview cannot be handed a room: no chatId in the schema, and an extra one is ignored", async () => {
    const path = auditPath();
    const observe = fakeObserve([
      observedRow({ chatId: ROOM, content: "CALLER-ROOM line" }),
      observedRow({ chatId: OTHER_ROOM, content: "OTHER-ROOM sentinel" }),
    ]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });

    const parameters = tool("reactor_preview").parameters;
    expect(parameters?.properties).not.toHaveProperty("chatId");
    expect(parameters?.required ?? []).not.toContain("chatId");

    // `defineTool` compiles the parameter map into an open object root (no
    // `additionalProperties: false`), so an undeclared `chatId` passes argument
    // validation rather than being rejected. What the framework does is therefore
    // "ignore it", and this case pins that: the call succeeds, and the body never
    // reads the arguments for a room — so the smuggled id changes nothing.
    const smuggled = { chatId: OTHER_ROOM };
    const value = (await tool("reactor_preview").execute(smuggled, CALLER)) as ReactorPreview;

    expect(value.text).toContain("CALLER-ROOM line");
    expect(value.text).not.toContain("OTHER-ROOM sentinel");
    expect(observe.calls.map((call) => call.chatId)).toEqual([ROOM]);
  });

  it("refuses arguments it cannot honour instead of answering with nothing", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    const service = mounted.service();

    // A tool call has a caller waiting for the failure — unlike the hook, which
    // skips silently.
    await expect(tool("reactor_preview").execute({ limit: 0 }, CALLER)).rejects.toThrow(/limit/i);
    await expect(tool("reactor_preview").execute({ limit: 1.5 }, CALLER)).rejects.toThrow(/limit/i);
    // The caller is named so the refusal can only be about the budget: the
    // room-scoped answers refuse an agentless call for a different reason.
    await expect(tool("reactor_audit").execute({ limit: 0 }, CALLER)).rejects.toThrow(/limit/i);
    // The room parameter the tool does not have still guards the in-process
    // service, whose caller is free to name anything.
    expect(() => service?.preview("")).toThrow(/chatId/i);
    expect(() => service?.preview("   ")).toThrow(/chatId/i);

    // A refused call reads nothing and records nothing.
    expect(observe.calls).toEqual([]);
    expect(readAuditFile(path).rows).toEqual([]);
  });

  it("reactor_preview fails loudly when no observe service is installed", async () => {
    mounted = await mount({ config: { dbPath: auditPath() }, routes: bound() });

    await expect(tool("reactor_preview").execute({}, CALLER)).rejects.toThrow(/larkObserve/);
  });

  it("provides the same three answers as the larkReactor service", async () => {
    const path = auditPath();
    const observe = fakeObserve([observedRow({ chatId: ROOM, content: "room said something" })]);
    mounted = await mount({ config: { dbPath: path }, routes: bound(), observe });
    const service = mounted.service();
    expect(service).toBeDefined();
    if (service === undefined) return;

    expect(service.status()).toEqual({ enabled: true, dbPath: path, rows: 0 });
    const preview = service.preview(ROOM);
    expect(preview.rows).toBe(1);
    expect(preview.text).toBe(
      ((await tool("reactor_preview").execute({}, CALLER)) as ReactorPreview).text,
    );

    await firePreStep(mounted, { messages: [userMessage("question")] });
    expect(service.audit(5).rows).toHaveLength(1);
    expect(service.status()).toEqual({
      enabled: true,
      dbPath: path,
      rows: 1,
      lastAt: expect.any(Number),
      lastOutcome: "injected",
    });
  });
});

/**
 * `reactor_audit` follows the caller's room (M4 §4.7). An audit row names a
 * session, a room and a message id, so an unscoped read answers "what has this
 * assistant done in every room it is in" to a model a chat user drives. The
 * room comes from `exec.agent` through `larkRoutes`, exactly as
 * `reactor_preview` resolves it, and a call that cannot name one fails instead
 * of answering with every room. The in-process `larkReactor.audit` service is
 * the deliberate exception: it is not reachable by a model, it is the operator's
 * own audit surface, and it keeps answering across rooms.
 */
describe("reactor_audit room scope", () => {
  it("answers only the calling turn's own room", async () => {
    const path = auditPath();
    const { routes, asked } = await seedTwoRooms(path);
    // Both rooms are genuinely on the record — through the plugin's own writer,
    // newest row last — so a scoped answer is a filter, not an empty table.
    expect(readAuditFile(path).rows.map((row) => row.chat_id)).toEqual([ROOM, ROOM, OTHER_ROOM]);

    const before = routes.calls.length;
    const mine = (await tool("reactor_audit").execute({}, CALLER)) as ReactorAudit;

    expect(mine.count).toBe(2);
    expect(mine.rows.map((row) => row.messageId)).toEqual([asked.second.id, asked.first.id]);
    expect(mine.rows.map((row) => row.chatId)).toEqual([ROOM, ROOM]);
    // The other room is absent under every name it has.
    expect(JSON.stringify(mine)).not.toContain(OTHER_ROOM);
    expect(JSON.stringify(mine)).not.toContain(OTHER_SESSION);
    expect(JSON.stringify(mine)).not.toContain(asked.other.id);
    // The room came from the execution's agent, through the same lookup the
    // reply path uses — never from an argument.
    expect(routes.calls.slice(before)).toEqual([SESSION_ID]);

    // A budget cuts the caller's own rows, newest first — even though the
    // newest row in the table belongs to the other room.
    const limited = (await tool("reactor_audit").execute({ limit: 1 }, CALLER)) as ReactorAudit;
    expect(limited.count).toBe(1);
    expect(limited.rows.map((row) => row.messageId)).toEqual([asked.second.id]);

    // And the symmetric call: the other room's turn sees its own row and nothing
    // from the first room.
    const theirs = (await tool("reactor_audit").execute(
      {},
      exec(fakeAgent(OTHER_SESSION)),
    )) as ReactorAudit;
    expect(theirs.rows.map((row) => row.chatId)).toEqual([OTHER_ROOM]);
    expect(theirs.rows.map((row) => row.messageId)).toEqual([asked.other.id]);
    expect(JSON.stringify(theirs)).not.toContain(ROOM);
  });

  it("cannot be handed a room: no room field in the schema, and a smuggled one changes nothing", async () => {
    const path = auditPath();
    const { asked } = await seedTwoRooms(path);

    const parameters = tool("reactor_audit").parameters;
    // The budget is the only thing this tool takes. A room parameter would turn
    // the audit surface into a cross-room read any chat user could ask the model
    // for (SPEC §4.2 tools).
    expect(parameters?.properties).not.toHaveProperty("chatId");
    expect(parameters?.properties).not.toHaveProperty("roomId");
    expect(parameters?.properties).not.toHaveProperty("room");
    expect(Object.keys(parameters?.properties ?? {})).toEqual(["limit"]);
    expect(parameters?.required ?? []).toEqual([]);

    // `defineTool` compiles the parameter map into an open object root (no
    // `additionalProperties: false`), so an undeclared `chatId` passes argument
    // validation rather than being rejected. What the framework does is therefore
    // "ignore it", and this case pins that: the smuggled id changes nothing.
    const smuggled = { chatId: OTHER_ROOM };
    const value = (await tool("reactor_audit").execute(smuggled, CALLER)) as ReactorAudit;

    expect(value.rows.map((row) => row.chatId)).toEqual([ROOM, ROOM]);
    expect(value.rows.map((row) => row.messageId)).not.toContain(asked.other.id);
  });

  it("fails naming why when the call has no room behind it", async () => {
    const path = auditPath();
    await seedTwoRooms(path);

    // An execution the agent loop never stamped: nothing says which turn this
    // is, and "every room" is exactly the answer that must not come back.
    const noAgent = await failureMessage(tool("reactor_audit").execute({}, EXEC));
    expect(noAgent).toMatch(/agent/);
    expect(noAgent).toMatch(/room/);

    // An agent whose session this process never bound to a room.
    const unbound = await failureMessage(
      tool("reactor_audit").execute({}, exec(fakeAgent("lark-oc_stranger"))),
    );
    expect(unbound).toMatch(/lark-oc_stranger/);
    expect(unbound).toMatch(/no route/);

    // And a process where `lark-channel` never provided the lookup at all.
    await mounted?.dispose();
    mounted = await mount({ config: { dbPath: path }, observe: fakeObserve([]) });
    const noRoutes = await failureMessage(tool("reactor_audit").execute({}, CALLER));
    expect(noRoutes).toMatch(/larkRoutes/);
  });

  it("keeps the in-process service unscoped for the operator", async () => {
    const path = auditPath();
    const { asked } = await seedTwoRooms(path);
    const service = mounted?.service();
    expect(service).toBeDefined();
    if (service === undefined) return;

    // The decided exception (M4 §4.7): the service is the operator's audit
    // surface, not a model-reachable tool, and it still answers across rooms.
    const every = service.audit();
    expect(every.count).toBe(3);
    expect(every.rows.map((row) => row.chatId)).toEqual([OTHER_ROOM, ROOM, ROOM]);
    expect(every.rows.map((row) => row.messageId)).toEqual([
      asked.other.id,
      asked.second.id,
      asked.first.id,
    ]);

    // A budget cuts the same cross-room list, newest first.
    const newest = service.audit(1);
    expect(newest.count).toBe(1);
    expect(newest.rows.map((row) => row.chatId)).toEqual([OTHER_ROOM]);
  });
});

/**
 * `reactor_status` follows the caller's room as well (M4 §4.7: tools obey the
 * room rule, "including the ones that only report metadata"). A count and the
 * newest turn's time and outcome describe every room the assistant is in when
 * they are not counted per room, and a chat user drives the model that reads
 * them, so the tool counts **the calling turn's own room** — resolved from
 * `exec.agent` through `larkRoutes`, exactly as `reactor_audit` and
 * `reactor_preview` resolve theirs, and failing the same three ways. The
 * in-process `larkReactor.status()` service is the deliberate exception, like
 * `larkReactor.audit`: the operator's own surface, unreachable by a model, still
 * counting every room.
 */
describe("reactor_status room scope", () => {
  it("counts only the calling turn's own room, never the table's newest row", async () => {
    const path = auditPath();
    const { routes } = await seedTwoRooms(path);
    const newestOverall = seedOtherRoomNewest(path);

    const before = routes.calls.length;
    const mine = (await tool("reactor_status").execute({}, CALLER)) as ReactorStatus;

    expect(mine).toEqual({
      enabled: true,
      dbPath: path,
      rows: 2,
      lastAt: expect.any(Number),
      lastOutcome: "injected",
    });
    // The other room's count, instant and outcome are absent under every name:
    // the table holds two rows of this room's own, one turn in the other room,
    // and the seeded `disabled` row that only the other room has.
    expect(mine.rows).toBe(2);
    expect(mine.lastAt).not.toBe(newestOverall);
    expect(mine.lastAt).toBeLessThan(newestOverall);
    expect(JSON.stringify(mine)).not.toContain(OTHER_ROOM);
    expect(JSON.stringify(mine)).not.toContain(OTHER_SESSION);
    expect(JSON.stringify(mine)).not.toContain("disabled");
    expect(JSON.stringify(mine)).not.toContain("msg_other_newest");

    // The room came from the execution's agent, through the same lookup the
    // reply path uses — never from an argument, and a smuggled one changes
    // nothing.
    expect(routes.calls.slice(before)).toEqual([SESSION_ID]);
    const smuggled = (await tool("reactor_status").execute(
      { chatId: OTHER_ROOM },
      CALLER,
    )) as ReactorStatus;
    expect(smuggled).toEqual(mine);

    // The symmetric call: the other room's turn answers with that room's own
    // newest row — the seeded one — not with the first room's newest turn.
    const theirs = (await tool("reactor_status").execute(
      {},
      exec(fakeAgent(OTHER_SESSION)),
    )) as ReactorStatus;
    expect(theirs.rows).toBe(2);
    expect(theirs.lastAt).toBe(newestOverall);
    expect(theirs.lastOutcome).toBe("disabled");
    expect(mine.lastAt).not.toBe(theirs.lastAt);
  });

  it("fails naming why when the call has no room behind it", async () => {
    const path = auditPath();
    await seedTwoRooms(path);
    const rowsBefore = readAuditFile(path).rows.length;

    // An execution the agent loop never stamped: nothing says which turn this
    // is, and every room's counters are exactly the answer that must not come
    // back.
    const noAgent = await failureMessage(tool("reactor_status").execute({}, EXEC));
    expect(noAgent).toMatch(/agent/);
    expect(noAgent).toMatch(/room/);

    // An agent whose session this process never bound to a room.
    const unbound = await failureMessage(
      tool("reactor_status").execute({}, exec(fakeAgent("lark-oc_stranger"))),
    );
    expect(unbound).toMatch(/lark-oc_stranger/);
    expect(unbound).toMatch(/no route/);

    // And a process where `lark-channel` never provided the lookup at all.
    await mounted?.dispose();
    mounted = await mount({ config: { dbPath: path }, observe: fakeObserve([]) });
    const noRoutes = await failureMessage(tool("reactor_status").execute({}, CALLER));
    expect(noRoutes).toMatch(/larkRoutes/);

    // A refused call records nothing.
    expect(readAuditFile(path).rows).toHaveLength(rowsBefore);
  });

  it("keeps the in-process status unscoped for the operator", async () => {
    const path = auditPath();
    const { asked } = await seedTwoRooms(path);
    const newestOverall = seedOtherRoomNewest(path);
    const service = mounted?.service();
    expect(service).toBeDefined();
    if (service === undefined) return;

    // The decided exception (M4 §4.7): the service is the operator's status
    // surface, not a model-reachable tool, and it still counts every room —
    // including the newest row the scoped tool must not report.
    expect(service.status()).toEqual({
      enabled: true,
      dbPath: path,
      rows: 4,
      lastAt: newestOverall,
      lastOutcome: "disabled",
    });

    // The same process, through the model-reachable tool, answers its own room.
    const mine = (await tool("reactor_status").execute({}, CALLER)) as ReactorStatus;
    expect(mine.rows).toBe(2);
    expect(mine.lastOutcome).toBe("injected");
    expect(JSON.stringify(mine)).not.toContain(asked.other.id);
  });
});
