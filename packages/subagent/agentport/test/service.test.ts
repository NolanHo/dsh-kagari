import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import { Session, SessionId } from "@deepseek-ai/dsh-session";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentPortService } from "../src/service.ts";
import type { ExternalAdapter, ExternalEvent, ExternalSession } from "../src/types.ts";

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

describe("AgentPortService", () => {
  it("writes a native child transcript for a delegate and a follow-up", async () => {
    const home = await mkdtemp(join(tmpdir(), "agentport-service-"));
    cleanup.push(home);
    vi.stubEnv("DSH_HOME", home);

    const parentSession = new FakeSession();
    const parent = { id: parentSession.id, session: parentSession } as unknown as Agent;
    const childSession = Session.create(SessionId("child-service"));
    const disposers: Array<() => void> = [];
    const ctx = new Context();
    ctx.provide("sessions", {
      prepare: () => childSession,
      enter: () => () => undefined,
      announce: () => undefined,
    });
    ctx.provide("sessionPersistence", {
      async create() {
        return { async close() {}, async flush() {} };
      },
    });
    ctx.provide("agents", {
      register: () => {
        disposers.push(() => undefined);
        return () => undefined;
      },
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
    const childSession = Session.create(SessionId("child-tool-order"));
    const ctx = new Context();
    ctx.provide("sessions", {
      prepare: () => childSession,
      enter: () => () => undefined,
      announce: () => undefined,
    });
    ctx.provide("sessionPersistence", {
      async create() {
        return { async close() {}, async flush() {} };
      },
    });
    ctx.provide("agents", { register: () => () => undefined });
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
    const childSession = Session.create(SessionId("child-interrupt-tool"));
    const ctx = new Context();
    ctx.provide("sessions", {
      prepare: () => childSession,
      enter: () => () => undefined,
      announce: () => undefined,
    });
    ctx.provide("sessionPersistence", {
      async create() {
        return { async close() {}, async flush() {} };
      },
    });
    ctx.provide("agents", { register: () => () => undefined });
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
    const childSession = Session.create(SessionId("child-interrupt"));
    const ctx = new Context();
    ctx.provide("sessions", {
      prepare: () => childSession,
      enter: () => () => undefined,
      announce: () => undefined,
    });
    ctx.provide("sessionPersistence", {
      async create() {
        return { async close() {}, async flush() {} };
      },
    });
    ctx.provide("agents", { register: () => () => undefined });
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
      failure: { message: "child was interrupted" },
    });
    expect(service.interrupt(parent, started.childId)).toBe(false);
  });
  it("marks a completed turn with no final output as failure", async () => {
    const home = await mkdtemp(join(tmpdir(), "agentport-empty-"));
    cleanup.push(home);
    vi.stubEnv("DSH_HOME", home);
    const parentSession = new FakeSession();
    const parent = { id: parentSession.id, session: parentSession } as unknown as Agent;
    const childSession = Session.create(SessionId("child-empty"));
    const ctx = new Context();
    ctx.provide("sessions", {
      prepare: () => childSession,
      enter: () => () => undefined,
      announce: () => undefined,
    });
    ctx.provide("sessionPersistence", {
      async create() {
        return { async close() {}, async flush() {} };
      },
    });
    ctx.provide("agents", { register: () => () => undefined });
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
