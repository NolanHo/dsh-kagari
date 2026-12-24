import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import {
  buildSessionHeader,
  checkSessionLog,
  SessionId,
  SessionLogOffset,
  type SessionEvent,
  type SessionHeader,
} from "@deepseek-ai/dsh-session";
import {
  ArraySessionData,
  SessionDataService,
  type ReadonlySessionData,
  type SessionData,
  type SessionDataCreateOptions,
  type SessionDataReadOptions,
  type SessionDataWriteOptions,
} from "@deepseek-ai/dsh-session-data";
import { pluginRecordOf, Session } from "@deepseek-ai/dsh-session-store";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentPortError } from "../src/error.ts";
import { AgentPortService } from "../src/service.ts";
import type {
  AgentPortActivityRecord,
  ExternalAdapter,
  ExternalEvent,
  ExternalSession,
} from "../src/types.ts";

const cleanup: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of cleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

let fakeSessionCount = 0;

class FakeSession {
  readonly id = SessionId(`child-${++fakeSessionCount}`);
  readonly header = {
    createdAt: Date.now(),
    cwd: "/tmp",
    version: 4 as const,
    id: this.id,
    isSeeded: false,
  };
  readonly events: Array<{ type: string; data: unknown; options?: unknown }> = [];

  append(type: string, data: unknown, options?: unknown): SessionEvent {
    this.events.push({ type, data, options });
    return { seq: this.events.length - 1, type, data } as unknown as SessionEvent;
  }

  snapshotEvents(): readonly SessionEvent[] {
    return this.events.map(
      (event, seq) => ({ seq, type: event.type, data: event.data }) as unknown as SessionEvent,
    );
  }
}

function fakeAdapter(events: ExternalEvent[]): ExternalAdapter {
  const session: ExternalSession = { remoteId: "remote-1", cwd: "/tmp" };
  return {
    id: "fake",
    label: "Fake",
    async available() {
      return true;
    },
    async start() {
      return session;
    },
    async *prompt() {
      for (const event of events) yield event;
    },
    async cancel() {},
    async dispose() {},
  };
}

interface ToolLifecycleEntry {
  readonly index: number;
  readonly call: { readonly callId: string; readonly name: string; readonly arguments: string };
}

interface ToolResultEntry {
  readonly index: number;
  readonly callId: string;
  readonly isError: boolean;
}

interface AdvertisedToolCall {
  readonly index: number;
  readonly block: { readonly id: string; readonly name: string; readonly arguments: string };
}

/**
 * Assert the session-format V4 tool lifecycle over one child transcript: every
 * call is advertised by an earlier `assistant/message`, every result follows
 * its own call, and no advertised call stays unresolved at `step/end`.
 */
function expectToolLifecycle(events: readonly SessionEvent[]): {
  readonly calls: ToolLifecycleEntry[];
  readonly results: ToolResultEntry[];
  readonly advertised: AdvertisedToolCall[];
} {
  const calls = events.flatMap((event, index) =>
    event.type === "tool/call" ? [{ index, call: event.data }] : [],
  );
  const results = events.flatMap((event, index) =>
    event.type === "tool/result"
      ? [
          {
            index,
            callId: event.data.message.toolCallId,
            isError: event.data.message.isError === true,
          },
        ]
      : [],
  );
  const stepEnds = events.flatMap((event, index) => (event.type === "step/end" ? [index] : []));
  const advertised = events.flatMap((event, index) =>
    event.type === "assistant/message"
      ? event.data.message.content.flatMap((block) =>
          block.type === "tool-call" ? [{ index, block }] : [],
        )
      : [],
  );
  expect(stepEnds.length).toBeGreaterThan(0);

  for (const entry of calls) {
    const earlier = advertised.find(
      (candidate) =>
        candidate.index < entry.index &&
        candidate.block.id === entry.call.callId &&
        candidate.block.name === entry.call.name &&
        candidate.block.arguments === entry.call.arguments,
    );
    expect(
      earlier,
      `tool/call ${entry.call.callId} is not advertised by an earlier assistant/message`,
    ).toBeDefined();
  }

  for (const entry of results) {
    const call = calls.find((candidate) => candidate.call.callId === entry.callId);
    expect(call, `tool/result ${entry.callId} answers no tool/call`).toBeDefined();
    expect(call!.index, `tool/result ${entry.callId} does not follow its tool/call`).toBeLessThan(
      entry.index,
    );
  }

  for (const stepEnd of stepEnds) {
    for (const entry of advertised.filter((candidate) => candidate.index < stepEnd)) {
      const closed = results.some(
        (candidate) =>
          candidate.callId === entry.block.id &&
          candidate.index > entry.index &&
          candidate.index < stepEnd,
      );
      expect(closed, `advertised call ${entry.block.id} is never closed before step/end`).toBe(
        true,
      );
    }
  }

  return { calls, results, advertised };
}

function mountTestSessionEnv(
  ctx: Context,
  fixedChildId: SessionId,
  options: { readonly onClose?: () => void } = {},
): Session {
  class CloseableSessionData extends ArraySessionData {
    override async close(): Promise<void> {
      options.onClose?.();
    }
  }
  const childSessionBox: { current?: Session } = {};
  class TestSessionData extends SessionDataService {
    protected override async createData(
      header: SessionHeader,
      createOptions: SessionDataCreateOptions,
    ): Promise<SessionData> {
      const log = checkSessionLog(
        header.id,
        header,
        createOptions.seed,
        createOptions.inheritedEventCount,
        "snapshot",
      );
      return new CloseableSessionData(log, this);
    }
    override open(id: SessionId, openOptions: SessionDataWriteOptions): Promise<SessionData>;
    override open(id: SessionId, openOptions: SessionDataReadOptions): Promise<ReadonlySessionData>;
    override async open(): Promise<ReadonlySessionData> {
      const current = childSessionBox.current!;
      const log = checkSessionLog(
        current.id,
        current.header,
        current.snapshotEvents(),
        SessionLogOffset(0),
        "snapshot",
      );
      return new CloseableSessionData(log, this);
    }
  }
  const dataService = new TestSessionData(ctx);
  const initialData = new CloseableSessionData(
    checkSessionLog(
      fixedChildId,
      buildSessionHeader(fixedChildId),
      undefined,
      undefined,
      "snapshot",
    ),
    dataService,
  );
  const childSession = Session.fromData(initialData, { mode: "create" });
  childSessionBox.current = childSession;
  ctx.provide("sessions", {
    prepare: () => childSession,
    enter: () => () => undefined,
    announce: () => undefined,
    flush: async () => true,
  });
  return childSession;
}

describe("AgentPortService", () => {
  it("writes a native child transcript for a delegate and a follow-up", async () => {
    const home = await mkdtemp(join(tmpdir(), "agentport-service-"));
    cleanup.push(home);
    vi.stubEnv("DSH_HOME", home);

    const parentSession = new FakeSession();
    const parent = { id: parentSession.id, session: parentSession } as unknown as Agent;
    const disposers: Array<() => void> = [];
    const ctx = new Context();
    const childSession = mountTestSessionEnv(ctx, SessionId("child-service"));
    ctx.provide("agents", {
      enter: () => {
        disposers.push(() => undefined);
        return () => undefined;
      },
      announce: async () => undefined,
    });

    const adapter = fakeAdapter([
      { kind: "text_delta", text: "hello" },
      { kind: "usage", inputTokens: 7, outputTokens: 11, cacheReadTokens: 3, cacheWriteTokens: 0 },
      { kind: "tool_start", id: "tool-1", name: "bash", input: { command: "echo hi" } },
      { kind: "tool_end", id: "tool-1", output: "hi", isError: false },
      { kind: "turn_end", stopReason: "end_turn" },
    ]);

    const service = new AgentPortService(ctx, 4, new Map([["fake", adapter]]), () => ({
      command: "fake",
      args: [],
      env: {},
    }));
    await service.init();
    const frames: Array<{ type?: string }> = [];
    const started = await service.start({
      adapter,
      runtime: { command: "fake", args: [], env: {} },
      parent,
      task: "say hello",
      label: "fake task",
    });
    const child = service.get(started.childId);
    expect(child).toBeDefined();
    child!.agent.ctx.on("agent/assistant-stream", (payload) => {
      frames.push(payload.frame as { type?: string });
    });
    await child!.agent.whenIdle();

    const events = childSession.snapshotEvents();
    const types = events.map((event) => event.type);
    expect(types).toContain("turn/start");
    expect(types).toContain("user/message");
    expect(types).toContain("step/start");
    expect(types).toContain("tool/call");
    expect(types).toContain("tool/result");
    expect(types).toContain("assistant/message");
    expect(types).toContain("step/end");
    expect(types).toContain("turn/end");
    const catalog = parentSession.events.find((event) => event.type === "subagent/catalog");
    expect(catalog?.data).toMatchObject({ mode: "continuable", label: "fake task" });
    expect(frames.map((frame) => frame.type)).toEqual(expect.arrayContaining(["chunk", "end"]));
    const header = events.find((event) => event.type === "request/header");
    expect(header?.data).toMatchObject({
      reason: "initial",
      header: { config: { provider: "agentport", model: "fake" } },
    });
    const assistant = events.find((event) => event.type === "assistant/message");
    expect(assistant?.data).toMatchObject({
      stream: expect.any(Array),
      usage: { inputTokens: 7, outputTokens: 11, cacheReadTokens: 3, cacheWriteTokens: 0 },
    });

    const first = await service.wait(parent, started.childId, 1_000);
    expect(first.settled).toBe(true);
    expect(first.output).toBe("hello");
    expect(first.terminal).toMatchObject({
      childId: started.childId,
      sessionId: "remote-1",
      outcome: "success",
      stopReason: "completed",
      output: "hello",
      turn: 1,
    });
    expect(service.record(started.childId)?.terminal).toEqual(first.terminal);
    expect(child!.agent.terminalFact()).toEqual(first.terminal);
    expect(service.interrupt(parent, started.childId)).toBe(false);

    await service.send(parent, started.childId, [{ type: "text", text: "again" }]);
    await child!.agent.whenIdle();
    const turns = childSession.snapshotEvents().filter((event) => event.type === "turn/start");
    expect(turns).toHaveLength(2);
    expect(disposers).toHaveLength(1);
  });

  it("advertises every external tool call before its tool/call and resolves it before step/end", async () => {
    const home = await mkdtemp(join(tmpdir(), "agentport-tool-order-"));
    cleanup.push(home);
    vi.stubEnv("DSH_HOME", home);
    const parentSession = new FakeSession();
    const parent = { id: parentSession.id, session: parentSession } as unknown as Agent;
    const ctx = new Context();
    const childSession = mountTestSessionEnv(ctx, SessionId("child-tool-order"));
    ctx.provide("agents", { enter: () => () => undefined, announce: async () => undefined });
    const adapter = fakeAdapter([
      { kind: "text_delta", text: "checking the tree" },
      { kind: "tool_start", id: "call-ok", name: "bash", input: { command: "ls" } },
      { kind: "tool_end", id: "call-ok", output: "README.md", isError: false },
      { kind: "tool_start", id: "call-err", name: "read", input: { path: "missing.txt" } },
      { kind: "tool_end", id: "call-err", output: "no such file", isError: true },
      { kind: "turn_end", stopReason: "end_turn" },
    ]);
    const service = new AgentPortService(ctx, 4, new Map([["fake", adapter]]), () => ({
      command: "fake",
      args: [],
      env: {},
    }));
    await service.init();
    const started = await service.start({
      adapter,
      runtime: { command: "fake", args: [], env: {} },
      parent,
      task: "check the tree",
      label: "tool order",
    });
    const child = service.get(started.childId);
    expect(child).toBeDefined();
    await child!.agent.whenIdle();

    const events = childSession.snapshotEvents();
    const { calls } = expectToolLifecycle(events);
    expect(calls.map((entry) => entry.call.callId)).toEqual(["call-ok", "call-err"]);

    const blocks = events.flatMap((event) =>
      event.type === "assistant/message" ? event.data.message.content : [],
    );
    expect(blocks.flatMap((block) => (block.type === "text" ? [block.text] : []))).toContain(
      "checking the tree",
    );
    expect(blocks.flatMap((block) => (block.type === "tool-call" ? [block.id] : []))).toEqual([
      "call-ok",
      "call-err",
    ]);
  });

  it("leaves no unresolved tool call at step/end when a turn is interrupted between tool start and tool end", async () => {
    const home = await mkdtemp(join(tmpdir(), "agentport-interrupt-tool-"));
    cleanup.push(home);
    vi.stubEnv("DSH_HOME", home);
    const parentSession = new FakeSession();
    const parent = { id: parentSession.id, session: parentSession } as unknown as Agent;
    const ctx = new Context();
    const childSession = mountTestSessionEnv(ctx, SessionId("child-interrupt-tool"));
    ctx.provide("agents", { enter: () => () => undefined, announce: async () => undefined });
    // Readiness signal: the generator resumes after a `yield` only once the
    // bridge has consumed that event, so this resolves after `tool_start`.
    let toolStartConsumed: () => void = () => undefined;
    const consumed = new Promise<void>((resolve) => {
      toolStartConsumed = resolve;
    });
    const adapter: ExternalAdapter = {
      id: "hanging",
      label: "Hanging",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-hanging", cwd: "/tmp" };
      },
      async *prompt(_session, _content, signal) {
        yield { kind: "text_delta", text: "partial" };
        yield {
          kind: "tool_start",
          id: "call-hang",
          name: "bash",
          input: { command: "sleep 600" },
        };
        toolStartConsumed();
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      async cancel() {},
      async dispose() {},
    };
    const service = new AgentPortService(ctx, 2, new Map([["hanging", adapter]]), () => ({
      command: "hanging",
      args: [],
      env: {},
    }));
    await service.init();
    const started = await service.start({
      adapter,
      runtime: { command: "hanging", args: [], env: {} },
      parent,
      task: "hang",
      label: "hang",
    });
    const child = service.get(started.childId);
    expect(child).toBeDefined();
    await consumed;
    expect(service.interrupt(parent, started.childId)).toBe(true);
    await child!.agent.whenIdle();

    const events = childSession.snapshotEvents();
    const { calls, results } = expectToolLifecycle(events);
    // The interrupted call must survive the turn: dropping it would also make
    // every lifecycle loop above vacuous.
    expect(calls.map((entry) => entry.call.callId)).toEqual(["call-hang"]);
    expect(results).toEqual([{ index: expect.any(Number), callId: "call-hang", isError: true }]);

    const blocks = events.flatMap((event) =>
      event.type === "assistant/message" ? event.data.message.content : [],
    );
    expect(blocks.flatMap((block) => (block.type === "text" ? [block.text] : []))).toContain(
      "partial",
    );
    const turnEnds = events.flatMap((event) => (event.type === "turn/end" ? [event.data] : []));
    expect(turnEnds.at(-1)?.reason).toMatchObject({ kind: "aborted" });
  });

  it("reports interrupt as a boolean and terminal failure for an active turn", async () => {
    const home = await mkdtemp(join(tmpdir(), "agentport-interrupt-"));
    cleanup.push(home);
    vi.stubEnv("DSH_HOME", home);
    const parentSession = new FakeSession();
    const parent = { id: parentSession.id, session: parentSession } as unknown as Agent;
    const ctx = new Context();
    mountTestSessionEnv(ctx, SessionId("child-interrupt"));
    ctx.provide("agents", { enter: () => () => undefined, announce: async () => undefined });
    const adapter: ExternalAdapter = {
      id: "hanging",
      label: "Hanging",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-hanging", cwd: "/tmp" };
      },
      async *prompt(_session, _content, signal) {
        yield { kind: "text_delta", text: "partial" };
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      async cancel() {},
      async dispose() {},
    };
    const service = new AgentPortService(ctx, 2, new Map([["hanging", adapter]]), () => ({
      command: "hanging",
      args: [],
      env: {},
    }));
    await service.init();
    const started = await service.start({
      adapter,
      runtime: { command: "hanging", args: [], env: {} },
      parent,
      task: "hang",
      label: "hang",
    });
    const child = service.get(started.childId);
    expect(child).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.interrupt(parent, started.childId)).toBe(true);
    await child!.agent.whenIdle();
    const result = await service.wait(parent, started.childId, 1_000);
    expect(result.terminal).toMatchObject({
      childId: started.childId,
      outcome: "failure",
      stopReason: "aborted",
      output: "partial",
      failure: { message: "child was interrupted: user" },
    });
    expect(service.interrupt(parent, started.childId)).toBe(false);
  });
  it("marks a completed turn with no final output as failure", async () => {
    const home = await mkdtemp(join(tmpdir(), "agentport-empty-"));
    cleanup.push(home);
    vi.stubEnv("DSH_HOME", home);
    const parentSession = new FakeSession();
    const parent = { id: parentSession.id, session: parentSession } as unknown as Agent;
    const ctx = new Context();
    mountTestSessionEnv(ctx, SessionId("child-empty"));
    ctx.provide("agents", { enter: () => () => undefined, announce: async () => undefined });
    const adapter = fakeAdapter([{ kind: "turn_end", stopReason: "end_turn" }]);
    const service = new AgentPortService(ctx, 2, new Map([["fake", adapter]]), () => ({
      command: "fake",
      args: [],
      env: {},
    }));
    await service.init();
    const started = await service.start({
      adapter,
      runtime: { command: "fake", args: [], env: {} },
      parent,
      task: "empty",
      label: "empty",
    });
    const result = await service.wait(parent, started.childId, 1_000);
    expect(result.terminal).toMatchObject({
      outcome: "failure",
      stopReason: "completed",
      output: "",
      failure: { message: "child produced no closing text" },
    });
  });
});

interface IsolatedService {
  readonly service: AgentPortService;
  readonly parent: Agent;
  readonly childSession: Session;
  start(adapter: ExternalAdapter): Promise<string>;
}

interface IsolatedOptions {
  /** Turn-level watchdog deadline in ms; the service default is 900_000 and `0` disables it. */
  readonly turnWatchdogMs?: number;
  /** Optional hook invoked when a created persistence handle closes. */
  readonly onStoredClose?: () => void;
}

/** Minimal service host for one child transcript and one fake adapter. */
async function isolatedService(
  adapter: ExternalAdapter,
  options: IsolatedOptions = {},
): Promise<IsolatedService> {
  const home = await mkdtemp(join(tmpdir(), "agentport-isolated-"));
  cleanup.push(home);
  vi.stubEnv("DSH_HOME", home);
  const parentSession = new FakeSession();
  const parent = { id: parentSession.id, session: parentSession } as unknown as Agent;
  const ctx = new Context();
  const childSession = mountTestSessionEnv(ctx, SessionId(`child-isolated-${++fakeSessionCount}`), {
    onClose: options.onStoredClose,
  });
  ctx.provide("agents", { enter: () => () => undefined, announce: async () => undefined });
  // Lifecycle knobs travel as one object (R14), so this call site cannot shift
  // a positional slot; an omitted deadline keeps the service default.
  const service = new AgentPortService(
    ctx,
    2,
    new Map([[adapter.id, adapter]]),
    () => ({ command: adapter.id, args: [], env: {} }),
    undefined,
    { turnWatchdogMs: options.turnWatchdogMs },
  );
  await service.init();
  return {
    service,
    parent,
    childSession,
    start: async (target: ExternalAdapter) => {
      const started = await service.start({
        adapter: target,
        runtime: { command: target.id, args: [], env: {} },
        parent,
        task: "task",
        label: target.id,
      });
      return started.childId;
    },
  };
}

/** Adapter that streams one thinking delta, then waits for cancellation. */
function hangingAdapter(): ExternalAdapter {
  return {
    id: "hang",
    label: "Hang",
    async available() {
      return true;
    },
    async start() {
      return { remoteId: "remote-hang", cwd: "/tmp" };
    },
    async *prompt(_session, _content, signal) {
      yield { kind: "thinking_delta", text: "partial" };
      const aborted = Promise.withResolvers<void>();
      if (signal.aborted) aborted.resolve();
      else signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      await aborted.promise;
    },
    async cancel() {},
    async dispose() {},
  };
}

function activityRecordOf(event: SessionEvent): AgentPortActivityRecord | undefined {
  const record = pluginRecordOf(event);
  if (record?.type !== "plugin:agentport/activity") return undefined;
  const data = record.data;
  if (data === null || typeof data !== "object" || !("at" in data) || !("kind" in data)) {
    return undefined;
  }
  const { at, kind } = data;
  if (typeof at !== "number") return undefined;
  if (kind === "text" || kind === "thinking" || kind === "tool") return { at, kind };
  return undefined;
}

function activityRecords(session: Session): readonly AgentPortActivityRecord[] {
  return session.snapshotEvents().flatMap((event) => {
    const record = activityRecordOf(event);
    return record === undefined ? [] : [record];
  });
}

function turnEndReasons(session: Session): readonly unknown[] {
  return session
    .snapshotEvents()
    .flatMap((event) => (event.type === "turn/end" ? [event.data.reason] : []));
}

/**
 * Adapter whose turn streams one delta and then never yields again. The stalled
 * stream ignores the abort signal on purpose: a wedged product process is
 * exactly the case no adapter-side deadline can rescue, so the only thing that
 * can end this turn is a deadline one layer up.
 */
function stalledAdapter(): ExternalAdapter {
  return {
    id: "stall",
    label: "Stalled",
    async available() {
      return true;
    },
    async start() {
      return { remoteId: "remote-stall", cwd: "/tmp" };
    },
    async *prompt() {
      yield { kind: "text_delta", text: "partial" };
      await new Promise<void>(() => undefined);
    },
    async cancel() {},
    async dispose() {},
  };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Await `promise`, or fail this case with a named message once `budgetMs` has
 * passed. A turn nothing ends leaves `whenIdle()` open forever, and a bare
 * `await` would surface as an anonymous runner timeout instead of naming what
 * went wrong.
 */
async function within<T>(promise: Promise<T>, what: string, budgetMs = 2_000): Promise<T> {
  const expiry = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    expiry.reject(new Error(`waited ${budgetMs}ms for ${what}; it never happened`));
  }, budgetMs);
  timer.unref?.();
  try {
    return await Promise.race([promise, expiry.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(condition: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 5);
    await tick.promise;
  }
  throw new Error(`timed out waiting for ${description}`);
}

describe("AgentPortService turn watchdog", () => {
  it("ends a stalled turn with a watchdog failure and leaves the child idle", async () => {
    const adapter = stalledAdapter();
    const h = await isolatedService(adapter, { turnWatchdogMs: 60 });
    const childId = await h.start(adapter);
    const child = h.service.get(childId)!;
    expect(child).toBeDefined();

    // The adapter streams one delta and then never yields again, so nothing but
    // the turn-level deadline can close this turn. A wrong implementation hangs
    // here; `within` turns that into a named assertion failure instead of a
    // runner timeout.
    await within(
      child.agent.whenIdle(),
      "the turn watchdog to end the stalled turn and return the child to idle",
    );

    const reasons = turnEndReasons(h.childSession);
    expect(reasons, "the watchdog-closed turn ends exactly once").toHaveLength(1);
    expect(reasons[0]).toMatchObject({
      kind: "error",
      error: { message: expect.stringMatching(/watchdog/i) },
    });

    const types = h.childSession.snapshotEvents().map((event) => event.type);
    expect(types, "the watchdog must close the open step before the turn").toContain("step/end");
    expect(types.lastIndexOf("step/end")).toBeLessThan(types.lastIndexOf("turn/end"));
    expect(child.agent.status).toBe("idle");

    const result = await h.service.wait(h.parent, childId, 1_000);
    expect(result.settled).toBe(true);
    expect(result.stopReason).toBe("error");
    expect(result.terminal).toMatchObject({ outcome: "failure", stopReason: "error" });
    expect(result.terminal?.failure?.message).toMatch(/watchdog/i);
    await h.service.disposeAll();
  });

  it("leaves a stalled turn open when the turn watchdog is disabled", async () => {
    const adapter = stalledAdapter();
    const h = await isolatedService(adapter, { turnWatchdogMs: 0 });
    const childId = await h.start(adapter);
    const child = h.service.get(childId)!;
    await waitFor(
      () => h.childSession.snapshotEvents().some((event) => event.type === "turn/start"),
      "the stalled turn to open",
    );

    // Same adapter, same stall: only the deadline differs, so silence well past
    // a firing threshold must leave the turn open.
    await delay(300);
    expect(
      turnEndReasons(h.childSession),
      "turnWatchdogMs: 0 must disable the turn deadline",
    ).toHaveLength(0);
    expect(child.agent.status).toBe("running");
    await h.service.disposeAll();
  });

  it("refreshes the turn watchdog deadline on streamed activity", async () => {
    const adapter: ExternalAdapter = {
      id: "chatty",
      label: "Chatty",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-chatty", cwd: "/tmp" };
      },
      async *prompt() {
        // 400ms of streaming against a 250ms deadline: each 20ms gap sits far
        // inside the deadline, so one delayed timer cannot flake this case,
        // while a deadline that is armed once and never refreshed still fires.
        for (let index = 0; index < 20; index += 1) {
          await delay(20);
          yield { kind: "text_delta", text: `${index} ` };
        }
        yield { kind: "turn_end", stopReason: "end_turn" };
      },
      async cancel() {},
      async dispose() {},
    };
    const h = await isolatedService(adapter, { turnWatchdogMs: 250 });
    const childId = await h.start(adapter);
    const child = h.service.get(childId)!;

    await within(child.agent.whenIdle(), "the streaming turn to run to completion");
    expect(
      turnEndReasons(h.childSession),
      "streamed activity must keep the deadline alive",
    ).toEqual([{ kind: "completed" }]);
    expect(JSON.stringify(h.childSession.snapshotEvents())).not.toMatch(/watchdog/i);

    const result = await h.service.wait(h.parent, childId, 1_000);
    expect(result.settled).toBe(true);
    expect(result.terminal).toMatchObject({ outcome: "success", stopReason: "completed" });
    expect(result.terminal?.failure).toBeUndefined();
    await h.service.disposeAll();
  });

  it("keeps an abandoned turn open when the agent is disposed before the deadline", async () => {
    const adapter = stalledAdapter();
    const turnWatchdogMs = 60;
    const h = await isolatedService(adapter, { turnWatchdogMs });
    const childId = await h.start(adapter);
    const child = h.service.get(childId)!;
    // The deadline is armed before the stream's first event, so waiting for the
    // delta proves a live deadline is in flight when `dispose` lands.
    await waitFor(
      () => child.agent.lastActivityAt() !== undefined,
      "the stalled turn to stream its first delta",
    );

    await child.agent.dispose();
    expect(child.agent.status).toBe("idle");
    expect(
      turnEndReasons(h.childSession),
      "dispose must not close the turn it abandoned",
    ).toHaveLength(0);
    const afterDispose = h.childSession.snapshotEvents().length;

    // Three deadlines of silence: a deadline dispose failed to disarm would
    // have fired by now, writing step/end and turn/end into a closed session.
    await delay(turnWatchdogMs * 3);
    expect(
      turnEndReasons(h.childSession),
      "a watchdog disarmed by dispose must never fire",
    ).toHaveLength(0);
    expect(
      h.childSession.snapshotEvents(),
      "a disposed agent must not append to the closed session",
    ).toHaveLength(afterDispose);
    await h.service.disposeAll();
  });

  it("closes a stalled turn even when releasing the abandoned stream rejects", async () => {
    const adapter: ExternalAdapter = {
      id: "unreleasable",
      label: "Unreleasable",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-unreleasable", cwd: "/tmp" };
      },
      // A wedged stream whose own release fails too: the deadline must still
      // close the turn, so releasing an abandoned stream stays best-effort.
      prompt() {
        return {
          [Symbol.asyncIterator](): AsyncIterator<ExternalEvent> {
            return {
              next() {
                return new Promise<never>(() => undefined);
              },
              return() {
                return Promise.reject(new Error("releasing the stream failed"));
              },
            };
          },
        };
      },
      async cancel() {},
      async dispose() {},
    };
    const h = await isolatedService(adapter, { turnWatchdogMs: 60 });
    const childId = await h.start(adapter);
    const child = h.service.get(childId)!;

    await within(child.agent.whenIdle(), "the watchdog to close a turn whose release fails");
    const reasons = turnEndReasons(h.childSession);
    expect(reasons, "a failed release must not keep the turn open").toHaveLength(1);
    expect(reasons[0]).toMatchObject({
      kind: "error",
      error: { message: expect.stringMatching(/watchdog/i) },
    });
    expect(child.agent.status).toBe("idle");

    const result = await h.service.wait(h.parent, childId, 1_000);
    expect(result.settled).toBe(true);
    expect(result.terminal).toMatchObject({ outcome: "failure", stopReason: "error" });
    expect(result.terminal?.failure?.message).toMatch(/watchdog/i);
    await h.service.disposeAll();
  });

  it("aborts the turn signal, calls adapter.cancel(), runs adapter finally, and records TURN_WATCHDOG", async () => {
    let signalAborted = false;
    let cancelCalls = 0;
    let finallyRan = false;
    const adapter: ExternalAdapter = {
      id: "stalled-abortable",
      label: "Stalled abortable",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-abortable", cwd: "/tmp" };
      },
      async *prompt(_session, _content, signal) {
        try {
          yield { kind: "text_delta", text: "working..." };
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                signalAborted = true;
                reject(new Error("adapter observed abort"));
              },
              { once: true },
            );
          });
        } finally {
          finallyRan = true;
        }
      },
      async cancel() {
        cancelCalls += 1;
      },
      async dispose() {},
    };
    const h = await isolatedService(adapter, { turnWatchdogMs: 60 });
    const childId = await h.start(adapter);
    const child = h.service.get(childId)!;

    await within(child.agent.whenIdle(), "the watchdog to cancel and close the stalled turn");
    await waitFor(() => finallyRan, "the adapter prompt finally block to run");

    expect(signalAborted).toBe(true);
    expect(cancelCalls).toBe(1);
    expect(finallyRan).toBe(true);

    const reasons = turnEndReasons(h.childSession);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatchObject({
      kind: "error",
      error: { code: "TURN_WATCHDOG", message: expect.stringMatching(/watchdog/i) },
    });
    await h.service.disposeAll();
  });
});

describe("AgentPortService activity and turn causes", () => {
  it("appends at most one activity record per 10 seconds, only while the turn is active", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const firstGate = Promise.withResolvers<void>();
    const secondGate = Promise.withResolvers<void>();
    const textConsumed = Promise.withResolvers<void>();
    const adapter: ExternalAdapter = {
      id: "activity",
      label: "Activity",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-activity", cwd: "/tmp" };
      },
      async *prompt() {
        yield { kind: "thinking_delta", text: "think" };
        await firstGate.promise;
        yield { kind: "text_delta", text: "text" };
        textConsumed.resolve();
        await secondGate.promise;
        yield { kind: "tool_start", id: "tool-1", name: "bash", input: {} };
        yield { kind: "tool_end", id: "tool-1", output: "ok", isError: false };
        yield { kind: "turn_end", stopReason: "completed" };
      },
      async cancel() {},
      async dispose() {},
    };
    const h = await isolatedService(adapter);
    const childId = await h.start(adapter);
    await waitFor(() => activityRecords(h.childSession).length === 1, "first activity record");
    expect(activityRecords(h.childSession)[0]).toEqual({ at: 1_000_000, kind: "thinking" });

    // A second event inside the throttle window is suppressed.
    vi.setSystemTime(1_005_000);
    firstGate.resolve();
    await textConsumed.promise;
    expect(activityRecords(h.childSession)).toHaveLength(1);

    // Crossing the window emits one record for the tool activity.
    vi.setSystemTime(1_010_000);
    secondGate.resolve();
    await h.service.get(childId)!.agent.whenIdle();
    expect(activityRecords(h.childSession).map((record) => record.kind)).toEqual([
      "thinking",
      "tool",
    ]);
    expect(activityRecords(h.childSession).map((record) => record.at)).toEqual([
      1_000_000, 1_010_000,
    ]);

    const events = h.childSession.snapshotEvents();
    const lastActivity = events.findLastIndex(
      (event) => pluginRecordOf(event)?.type === "plugin:agentport/activity",
    );
    const lastTurnEnd = events.findLastIndex((event) => event.type === "turn/end");
    expect(lastActivity).toBeGreaterThanOrEqual(0);
    expect(lastActivity).toBeLessThan(lastTurnEnd);

    // A follow-up that starts inside the previous turn's 10s window still
    // records its first activity, because throttling resets per turn.
    await h.service.send(h.parent, childId, [{ type: "text", text: "again" }]);
    await h.service.get(childId)!.agent.whenIdle();
    expect(activityRecords(h.childSession).map((record) => record.kind)).toEqual([
      "thinking",
      "tool",
      "thinking",
    ]);
    const afterSecondTurn = h.childSession.snapshotEvents();
    const secondTurnStart = afterSecondTurn.findLastIndex((event) => event.type === "turn/start");
    const freshActivity = afterSecondTurn.findLastIndex(
      (event) => pluginRecordOf(event)?.type === "plugin:agentport/activity",
    );
    expect(freshActivity).toBeGreaterThan(secondTurnStart);
    await h.service.disposeAll();
  });

  it("preserves user, parent, hook, and disposed cancellation causes on turn/end", async () => {
    const cases: ReadonlyArray<{
      readonly cause: { readonly kind: string; readonly reason?: string };
      readonly cancel: (h: IsolatedService, childId: string) => void | Promise<void>;
    }> = [
      {
        cause: { kind: "user" },
        cancel: (h, childId) => {
          expect(h.service.interrupt(h.parent, childId)).toBe(true);
        },
      },
      {
        cause: { kind: "parent" },
        cancel: (h, childId) => h.service.cancel(h.parent, childId),
      },
      {
        cause: { kind: "hook", reason: "policy" },
        cancel: (h, childId) => {
          h.service.get(childId)!.agent.cancel({ kind: "hook", reason: "policy" });
        },
      },
      {
        cause: { kind: "disposed" },
        cancel: async (h, childId) => {
          await h.service.get(childId)!.agent.dispose();
        },
      },
    ];
    for (const testCase of cases) {
      const adapter = hangingAdapter();
      const h = await isolatedService(adapter);
      const childId = await h.start(adapter);
      await waitFor(
        () => h.service.get(childId)?.agent.status === "running",
        `${testCase.cause.kind} turn to start`,
      );
      await testCase.cancel(h, childId);
      await h.service.get(childId)!.agent.whenIdle();
      expect(turnEndReasons(h.childSession).at(-1)).toEqual({
        kind: "aborted",
        reason: testCase.cause,
      });
      await h.service.disposeAll();
    }
  });

  it("maps a failed or interrupted adapter turn_end to a terminal error", async () => {
    const cases = [
      { stopReason: "failed", code: "AGENTPORT_TURN_FAILED" },
      { stopReason: "interrupted", code: "AGENTPORT_TURN_ABORTED" },
    ] as const;
    for (const testCase of cases) {
      const message = `${testCase.stopReason} by product`;
      const adapter = fakeAdapter([
        { kind: "text_delta", text: "partial" },
        {
          kind: "turn_end",
          stopReason: testCase.stopReason,
          error: { message, httpStatusCode: 503 },
        },
      ]);
      const h = await isolatedService(adapter);
      const childId = await h.start(adapter);
      await h.service.get(childId)!.agent.whenIdle();
      const result = await h.service.wait(h.parent, childId, 1_000);
      expect(result.terminal).toMatchObject({
        outcome: "failure",
        stopReason: "error",
        output: "",
        failure: { message },
      });
      expect(turnEndReasons(h.childSession).at(-1)).toMatchObject({
        kind: "error",
        error: { message, code: testCase.code, status: 503 },
      });
      await h.service.disposeAll();
    }
  });

  it("keeps an adapter-thrown AgentPortError code on the failed turn", async () => {
    const adapter: ExternalAdapter = {
      id: "typed-failure",
      label: "Typed failure",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-typed", cwd: "/tmp" };
      },
      prompt() {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<ExternalEvent>> {
                throw new AgentPortError("AGENTPORT_TURN_FAILED", "product failed", {
                  adapter: "typed-failure",
                });
              },
            };
          },
        };
      },
      async cancel() {},
      async dispose() {},
    };
    const h = await isolatedService(adapter);
    const childId = await h.start(adapter);
    await h.service.get(childId)!.agent.whenIdle();
    expect(turnEndReasons(h.childSession).at(-1)).toMatchObject({
      kind: "error",
      error: { message: "product failed", code: "AGENTPORT_TURN_FAILED" },
    });
    await h.service.disposeAll();
  });

  it("does not publish a startManaged turn after a startup abort", async () => {
    const gate = Promise.withResolvers<void>();
    const adapter: ExternalAdapter = {
      id: "slow-start",
      label: "Slow start",
      async available() {
        return true;
      },
      async start() {
        await gate.promise;
        return { remoteId: "remote-slow", cwd: "/tmp" };
      },
      async *prompt() {
        yield { kind: "turn_end", stopReason: "completed" };
      },
      async cancel() {},
      async dispose() {},
    };
    const h = await isolatedService(adapter);
    const controller = new AbortController();
    const runPromise = h.service.startManaged({
      adapter,
      runtime: { command: "slow-start", args: [], env: {} },
      parent: h.parent,
      task: "task",
      label: "slow-start",
      signal: controller.signal,
    });
    await Promise.resolve();
    controller.abort();
    gate.resolve();
    const run = await runPromise;
    await expect(run.result).rejects.toThrow(/aborted before publication/);
    await h.service.disposeAll();
  });

  it("releases a resident child whose product process is no longer alive", async () => {
    const adapter: ExternalAdapter = {
      id: "dead-process",
      label: "Dead process",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-dead", cwd: "/tmp" };
      },
      prompt() {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<ExternalEvent>> {
                throw new Error("product exited");
              },
            };
          },
        };
      },
      isAlive() {
        return false;
      },
      async cancel() {},
      async dispose() {},
    };
    const h = await isolatedService(adapter);
    const childId = await h.start(adapter);
    await h.service.get(childId)!.agent.whenIdle();
    await waitFor(() => h.service.get(childId) === undefined, "dead child release");
    await h.service.disposeAll();
  });

  it("cold-resumes a dead resident instead of failing the follow-up", async () => {
    let resumed = 0;
    // The product process lives through the first turn and dies after it
    // settles. The test owns that fact instead of counting health checks, so the
    // follow-up cold-resumes exactly once however the two liveness readers are
    // interleaved. This case pins the restore check; the settlement tail's own
    // release branch is pinned by "releases a resident child whose product
    // process is no longer alive", whose process is dead from the start.
    let processAlive = true;
    const adapter: ExternalAdapter = {
      id: "dead-then-resumable",
      label: "Dead then resumable",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-dead-then-resumable", cwd: "/tmp" };
      },
      async resume() {
        resumed += 1;
        return { remoteId: "remote-resumed", cwd: "/tmp" };
      },
      async *prompt() {
        yield { kind: "turn_end", stopReason: "completed" };
      },
      isAlive() {
        return processAlive;
      },
      async cancel() {},
      async dispose() {},
    };
    const h = await isolatedService(adapter);
    const childId = await h.start(adapter);
    await h.service.get(childId)!.agent.whenIdle();
    await waitFor(() => h.service.record(childId)?.terminal !== undefined, "initial terminal fact");
    // The process dies after the first turn settled, so the resident the
    // follow-up meets is a dead one it must cold-resume instead of reusing.
    processAlive = false;
    await h.service.send(h.parent, childId, [{ type: "text" as const, text: "again" }]);
    expect(resumed).toBe(1);
    await h.service.disposeAll();
  });

  it("starts a turn for a steer delivery to a child that is between turns", async () => {
    // A settled child has no open step, so the delivery must not be parked as
    // input some later step would claim: it has to start the turn itself.
    const adapter = fakeAdapter([
      { kind: "text_delta", text: "followed up" },
      { kind: "turn_end", stopReason: "end_turn" },
    ]);
    const h = await isolatedService(adapter);
    const childId = await h.start(adapter);
    const agent = h.service.get(childId)!.agent;
    await agent.whenIdle();
    const before = h.childSession.snapshotEvents().length;

    const messageId = await h.service.send(
      h.parent,
      childId,
      [{ type: "text", text: "steer me" }],
      "steer",
    );
    await agent.whenIdle();

    const added = h.childSession.snapshotEvents().slice(before);
    expect(added.map((event) => event.type)).toContain("turn/start");
    expect(added.map((event) => event.type)).toContain("turn/end");
    const delivered = added.flatMap((event) => (event.type === "user/message" ? [event.data] : []));
    expect(delivered).toEqual([expect.objectContaining({ id: messageId })]);
    expect(delivered[0]!.content).toEqual([{ type: "text", text: "steer me" }]);
    expect(agent.inbox.hasPending).toBe(false);
    await h.service.disposeAll();
  });

  it("cold-resumes a released child for a steer delivery and runs its turn", async () => {
    // The settled child the scheduler meets after a release keeps only its
    // durable record and terminal fact; a follow-up must bring it back.
    let resumed = 0;
    const adapter: ExternalAdapter = {
      id: "released-resumable",
      label: "Released resumable",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-released", cwd: "/tmp" };
      },
      async resume() {
        resumed += 1;
        return { remoteId: "remote-released-again", cwd: "/tmp" };
      },
      async *prompt() {
        yield { kind: "text_delta", text: "resumed work" };
        yield { kind: "turn_end", stopReason: "completed" };
      },
      async cancel() {},
      async dispose() {},
    };
    const h = await isolatedService(adapter);
    const childId = await h.start(adapter);
    await h.service.get(childId)!.agent.whenIdle();
    await expect(h.service.release(h.parent, childId)).resolves.toMatchObject({
      released: true,
      state: "released",
    });
    expect(h.service.get(childId)).toBeUndefined();
    const before = h.childSession.snapshotEvents().length;

    await h.service.send(h.parent, childId, [{ type: "text", text: "again" }], "steer");
    await h.service.get(childId)!.agent.whenIdle();

    expect(resumed).toBe(1);
    expect(
      h.childSession
        .snapshotEvents()
        .slice(before)
        .map((event) => event.type),
    ).toEqual(
      expect.arrayContaining(["agent/inbox/spliced", "turn/start", "user/message", "turn/end"]),
    );
    await h.service.disposeAll();
  });

  it("starts a turn for a queue delivery to a child that is between turns", async () => {
    // The cold-resume path a follow-up already takes; a delivery change must
    // not regress it.
    const adapter = fakeAdapter([
      { kind: "text_delta", text: "followed up" },
      { kind: "turn_end", stopReason: "end_turn" },
    ]);
    const h = await isolatedService(adapter);
    const childId = await h.start(adapter);
    const agent = h.service.get(childId)!.agent;
    await agent.whenIdle();
    const turnsBefore = h.childSession
      .snapshotEvents()
      .filter((event) => event.type === "turn/start").length;

    await h.service.send(h.parent, childId, [{ type: "text", text: "queued" }], "queue");
    await agent.whenIdle();

    const turns = h.childSession.snapshotEvents().filter((event) => event.type === "turn/start");
    expect(turns).toHaveLength(turnsBefore + 1);
    await h.service.disposeAll();
  });

  it("cold-resumes a disposed resident instead of dropping the delivery", async () => {
    // #39 C2: a child can be disposed while it is still the resident its parent
    // routes deliveries to (the host holds the activation, the service holds the
    // child). The delivery must heal that zombie rather than be accepted and
    // discarded. This is the resumable half of the disposed branch in
    // `#restoreIfNeeded`: evict the resident, then `#restore` cold-resumes it.
    let resumed = 0;
    let prompts = 0;
    const adapter: ExternalAdapter = {
      id: "disposed-resumable",
      label: "Disposed resumable",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-disposed", cwd: "/tmp" };
      },
      async resume() {
        resumed += 1;
        return { remoteId: "remote-disposed-again", cwd: "/tmp" };
      },
      async *prompt() {
        prompts += 1;
        yield { kind: "text_delta", text: "resumed work" };
        yield { kind: "turn_end", stopReason: "completed" };
      },
      async cancel() {},
      async dispose() {},
    };
    const h = await isolatedService(adapter);
    const childId = await h.start(adapter);
    const zombie = h.service.get(childId)!;
    await zombie.agent.whenIdle();
    await zombie.agent.dispose();
    // Disposed, yet still the resident the service routes deliveries to.
    expect(h.service.get(childId)?.agent).toBe(zombie.agent);
    const before = h.childSession.snapshotEvents().length;

    const messageId = await h.service.send(h.parent, childId, [{ type: "text", text: "heal me" }]);
    expect(typeof messageId).toBe("string");

    const healed = h.service.get(childId);
    expect(healed).toBeDefined();
    expect(healed).not.toBe(zombie);
    expect(healed!.agent).not.toBe(zombie.agent);
    expect(resumed).toBe(1);
    await waitFor(
      () =>
        h.childSession
          .snapshotEvents()
          .slice(before)
          .some((event) => event.type === "turn/end"),
      "the healed child's turn to end",
    );
    const addedEvents = h.childSession.snapshotEvents().slice(before);
    const added = addedEvents.map((event) => event.type);
    expect(added).toEqual(expect.arrayContaining(["turn/start", "turn/end"]));
    // The delivery reached a real turn through the resumed resident, not just a
    // resumed process nobody fed.
    expect(prompts).toBe(2);
    const delivered = addedEvents.flatMap((event) =>
      event.type === "user/message" ? [event.data] : [],
    );
    expect(delivered).toEqual([
      expect.objectContaining({ id: messageId, content: [{ type: "text", text: "heal me" }] }),
    ]);
    await h.service.disposeAll();
  });

  it("rejects a delivery to a disposed resident that cannot be cold-resumed", async () => {
    // The non-resumable half of the same disposed branch: the eviction succeeds
    // and control falls into `#restore`, which throws because this adapter has
    // no `resume`. The rejection must name that path; nothing may be accepted.
    // (The separate "is disposed and cannot be evicted" throw is not reachable
    // here: `#releaseIfIdle` succeeds for a settled, published resident whose
    // agent is idle with no pending input.)
    const adapter = fakeAdapter([
      { kind: "text_delta", text: "first turn" },
      { kind: "turn_end", stopReason: "end_turn" },
    ]);
    const h = await isolatedService(adapter);
    const childId = await h.start(adapter);
    const agent = h.service.get(childId)!.agent;
    await agent.whenIdle();

    await agent.dispose();
    expect(h.service.get(childId)?.agent).toBe(agent);
    const before = h.childSession.snapshotEvents().length;

    await expect(
      h.service.send(h.parent, childId, [{ type: "text", text: "lost" }]),
    ).rejects.toThrow(/cannot resume/);

    const added = h.childSession.snapshotEvents().slice(before);
    expect(added.filter((event) => event.type === "turn/start")).toHaveLength(0);
    await h.service.disposeAll();
  });

  it("tears down subprocess and persistence handles deterministically when startManaged().dispose() runs before publication", async () => {
    const disposeStarted = Promise.withResolvers<void>();
    const releaseDispose = Promise.withResolvers<void>();
    let adapterDisposed = false;
    let promptCalls = 0;
    let storedClosed = false;

    const adapter: ExternalAdapter = {
      id: "pre-publish-dispose",
      label: "Pre-publish dispose",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-pre-publish", cwd: "/tmp" };
      },
      async *prompt() {
        promptCalls += 1;
        yield { kind: "turn_end", stopReason: "completed" };
      },
      async cancel() {},
      async dispose() {
        disposeStarted.resolve();
        await releaseDispose.promise;
        adapterDisposed = true;
      },
    };

    const h = await isolatedService(adapter, {
      onStoredClose: () => {
        storedClosed = true;
      },
    });

    const run = await h.service.startManaged({
      adapter,
      runtime: { command: "pre-publish-dispose", args: [], env: {} },
      parent: h.parent,
      task: "never publish",
      label: "pre-publish-dispose",
    });

    // Dispose immediately before the deferred publication timer fires.
    let runDisposeSettled = false;
    const runDisposePromise = run.dispose().then(() => {
      runDisposeSettled = true;
    });
    await disposeStarted.promise;
    // dispose() must await adapter.dispose() rather than returning while cleanup is still live.
    await Promise.resolve();
    expect(runDisposeSettled).toBe(false);

    // Concurrent disposeAll() must also await the in-flight pre-publish cleanup.
    let disposeAllSettled = false;
    const disposeAllPromise = h.service.disposeAll().then(() => {
      disposeAllSettled = true;
    });
    await Promise.resolve();
    expect(disposeAllSettled).toBe(false);

    releaseDispose.resolve();
    await runDisposePromise;
    await disposeAllPromise;

    expect(adapterDisposed).toBe(true);
    expect(storedClosed).toBe(true);
    expect(promptCalls).toBe(0);
    expect(h.service.get(run.childId)).toBeUndefined();
    expect(h.service.record(run.childId)).toBeUndefined();
    await expect(run.result).rejects.toThrow(/disposed before publication/);
  });

  it("unblocks concurrent send() and wait() ready waiters when dispose() runs before deferred publication", async () => {
    let promptCalls = 0;
    let adapterDisposed = false;
    const adapter: ExternalAdapter = {
      id: "pre-publish-service-dispose",
      label: "Pre-publish service dispose",
      async available() {
        return true;
      },
      async start() {
        return { remoteId: "remote-pre-publish-dispose", cwd: "/tmp" };
      },
      async *prompt() {
        promptCalls += 1;
        yield { kind: "turn_end", stopReason: "completed" };
      },
      async cancel() {},
      async dispose() {
        adapterDisposed = true;
      },
    };

    const h = await isolatedService(adapter);
    const run = await h.service.startManaged({
      adapter,
      runtime: { command: "pre-publish-service-dispose", args: [], env: {} },
      parent: h.parent,
      task: "never publish",
      label: "pre-publish-service-dispose",
    });

    // Attach concurrent waiters on child.ready before the deferred publication timer fires.
    const sendPromise = h.service.send(h.parent, run.childId, [
      { type: "text", text: "queued before publish" },
    ]);
    const waitPromise = h.service.wait(h.parent, run.childId, 5_000);

    const [sendAssertion, waitAssertion, resultAssertion] = [
      expect(sendPromise).rejects.toThrow(/disposed before publication/),
      expect(waitPromise).rejects.toThrow(/disposed before publication/),
      expect(run.result).rejects.toThrow(/disposed before publication/),
    ];

    await h.service.dispose(h.parent, run.childId);

    await Promise.all([sendAssertion, waitAssertion, resultAssertion]);
    expect(adapterDisposed).toBe(true);
    expect(promptCalls).toBe(0);
    expect(h.service.get(run.childId)).toBeUndefined();
    expect(h.service.record(run.childId)).toBeUndefined();
    await h.service.disposeAll();
  });
});
