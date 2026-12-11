import { Context } from "@deepseek-ai/cordis";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import {
  buildSessionHeader,
  checkSessionLog,
  SessionId,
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
import { Session } from "@deepseek-ai/dsh-session-store";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeAgent } from "../src/bridge-agent.ts";
import type {
  ExternalAdapter,
  ExternalEvent,
  ExternalSession,
  ProviderRuntimeOptions,
} from "../src/types.ts";

const runtime: ProviderRuntimeOptions = { command: "fake", args: [], env: {} };
let sessionCounter = 0;

class GatedAdapter implements ExternalAdapter {
  readonly id = "fake";
  readonly label = "Fake";
  readonly prompts: ContentBlock[][] = [];
  readonly gates: Array<PromiseWithResolvers<void>> = [];
  throwOnPrompt = false;

  async available(): Promise<boolean> {
    return true;
  }

  async start(): Promise<ExternalSession> {
    return { remoteId: "remote", cwd: "/tmp" };
  }

  async resume(_options: ProviderRuntimeOptions, remoteId: string): Promise<ExternalSession> {
    return { remoteId, cwd: "/tmp" };
  }

  async *prompt(
    _session: ExternalSession,
    content: readonly ContentBlock[],
    signal: AbortSignal,
  ): AsyncIterable<ExternalEvent> {
    this.prompts.push([...content]);
    if (this.throwOnPrompt) throw new Error("adapter failed");
    const gate = Promise.withResolvers<void>();
    this.gates.push(gate);
    const aborted = Promise.withResolvers<never>();
    if (signal.aborted) aborted.reject(signal.reason);
    else signal.addEventListener("abort", () => aborted.reject(signal.reason), { once: true });
    await Promise.race([gate.promise, aborted.promise]);
    yield { kind: "text_delta", text: "done" };
    yield { kind: "turn_end", stopReason: "end_turn" };
  }

  async cancel(): Promise<void> {}

  async dispose(): Promise<void> {}

  finishNext(): void {
    this.gates.pop()?.resolve();
  }

  waitForPrompt(count: number): Promise<void> {
    return waitFor(() => this.prompts.length >= count, `prompt ${count}`);
  }
}

class MemoryDataService extends SessionDataService {
  protected override async createData(
    header: SessionHeader,
    options: SessionDataCreateOptions,
  ): Promise<SessionData> {
    const log = checkSessionLog(
      header.id,
      header,
      options.seed,
      options.inheritedEventCount,
      "snapshot",
    );
    return new ArraySessionData(log, this);
  }
  override open(id: SessionId, options: SessionDataWriteOptions): Promise<SessionData>;
  override open(id: SessionId, options: SessionDataReadOptions): Promise<ReadonlySessionData>;
  override async open(): Promise<ReadonlySessionData> {
    throw new Error("not used in parity tests");
  }
}

function makeAgent(adapter: GatedAdapter): {
  readonly ctx: Context;
  readonly session: Session;
  readonly agent: BridgeAgent;
} {
  const ctx = new Context();
  const dataService = new MemoryDataService(ctx);
  const id = SessionId(`parity-${++sessionCounter}`);
  const data = new ArraySessionData(
    checkSessionLog(id, buildSessionHeader(id), undefined, undefined, "snapshot"),
    dataService,
  );
  const session = Session.fromData(data, { mode: "create" });
  const agent = new BridgeAgent(
    ctx,
    session,
    adapter,
    { remoteId: "remote", cwd: "/tmp" },
    runtime,
  );
  return { ctx, session, agent };
}

function textMessage(text: string) {
  return createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error(`timed out waiting for ${label}`);
}

const cleanup: BridgeAgent[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((agent) => agent.dispose()));
});

describe("AgentPort parity", () => {
  it("persists inbox splices and replays pending work", async () => {
    const adapter = new GatedAdapter();
    const { ctx, session, agent } = makeAgent(adapter);
    cleanup.push(agent);
    const inserted: string[] = [];
    ctx.on("agent/inbox/inserted", (payload) => void inserted.push(payload.message.id));

    const pending = textMessage("queued context");
    agent.inject(pending);

    expect(agent.inbox.nextStep.map((message) => message.id)).toEqual([pending.id]);
    expect(inserted).toEqual([pending.id]);
    expect(session.snapshotEvents().some((event) => event.type === "agent/inbox/spliced")).toBe(
      true,
    );

    const replayAdapter = new GatedAdapter();
    const replay = new BridgeAgent(
      ctx,
      session,
      replayAdapter,
      { remoteId: "remote", cwd: "/tmp" },
      runtime,
    );
    cleanup.push(replay);
    expect(replay.inbox.nextStep.map((message) => message.id)).toEqual([pending.id]);
  });

  it("claims input after turn/start and before step/start", async () => {
    const adapter = new GatedAdapter();
    const { ctx, session, agent } = makeAgent(adapter);
    cleanup.push(agent);
    const claimed: Array<{ messageId: string; turn: number }> = [];
    ctx.on(
      "agent/inbox/claimed",
      (payload) => void claimed.push({ messageId: payload.message.id, turn: payload.turn }),
    );

    agent.followup(textMessage("first task"));
    await adapter.waitForPrompt(1);

    const types = session.snapshotEvents().map((event) => event.type);
    expect(types.indexOf("turn/start")).toBeLessThan(types.indexOf("step/start"));
    expect(types.indexOf("step/start")).toBeLessThan(types.indexOf("user/message"));
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.turn).toBe(1);

    adapter.finishNext();
    await agent.whenIdle();
    const completed = session.snapshotEvents().map((event) => event.type);
    expect(completed.indexOf("request/header")).toBeLessThan(
      completed.indexOf("assistant/message"),
    );
    expect(agent.status).toBe("idle");
  });

  it("keeps running across queued turns and follows replacement work in whenIdle", async () => {
    const adapter = new GatedAdapter();
    const { agent } = makeAgent(adapter);
    cleanup.push(agent);

    agent.followup(textMessage("first task"));
    await adapter.waitForPrompt(1);
    let settled = false;
    const idle = agent.whenIdle().then(() => {
      settled = true;
    });

    agent.followup(textMessage("second task"));
    expect(agent.status).toBe("running");
    adapter.finishNext();
    await adapter.waitForPrompt(2);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(agent.status).toBe("running");

    adapter.finishNext();
    await idle;
    expect(settled).toBe(true);
    expect(agent.status).toBe("idle");
  });

  it("retargets waking input to the next turn after cancellation", async () => {
    const adapter = new GatedAdapter();
    const { agent } = makeAgent(adapter);
    cleanup.push(agent);

    agent.followup(textMessage("first task"));
    await adapter.waitForPrompt(1);
    agent.cancel({ kind: "user" }, { keepInbox: true });
    agent.steer(textMessage("new task"));

    await adapter.waitForPrompt(2);
    expect(adapter.prompts[1]?.map((block) => (block.type === "text" ? block.text : ""))).toEqual([
      "new task",
    ]);
    adapter.finishNext();
    await agent.whenIdle();
  });

  it("holds waking work behind maintenance while keeping public status idle", async () => {
    const adapter = new GatedAdapter();
    const { agent } = makeAgent(adapter);
    cleanup.push(agent);
    const gate = Promise.withResolvers<void>();
    const maintenance = agent.runMaintenance(async (signal) => {
      const aborted = Promise.withResolvers<never>();
      signal.addEventListener("abort", () => aborted.reject(signal.reason), { once: true });
      await Promise.race([gate.promise, aborted.promise]);
    });

    expect(agent.status).toBe("idle");
    agent.followup(textMessage("queued task"));
    await Promise.resolve();
    expect(adapter.prompts).toHaveLength(0);

    gate.resolve();
    await maintenance;
    await adapter.waitForPrompt(1);
    expect(adapter.prompts[0]?.map((block) => (block.type === "text" ? block.text : ""))).toEqual([
      "queued task",
    ]);
    adapter.finishNext();
    await agent.whenIdle();
  });

  it("emits agent/error for a failed external turn", async () => {
    const adapter = new GatedAdapter();
    adapter.throwOnPrompt = true;
    const { ctx, agent } = makeAgent(adapter);
    cleanup.push(agent);
    const failures: string[] = [];
    ctx.on(
      "agent/error",
      (payload) =>
        void failures.push(payload.error instanceof Error ? payload.error.message : "unknown"),
    );

    agent.followup(textMessage("fail"));
    await agent.whenIdle();

    expect(failures).toEqual(["adapter failed"]);
    expect(agent.session.snapshotEvents().map((event) => event.type)).toContain(
      "assistant/attempt",
    );
  });
});
