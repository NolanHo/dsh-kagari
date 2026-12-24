import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import {
  buildSessionHeader,
  checkSessionLog,
  SessionId,
  SessionLogOffset,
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
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentPortError } from "../src/error.ts";
import { AgentPortRegistry } from "../src/registry.ts";
import { AgentPortService } from "../src/service.ts";
import type {
  ExternalAdapter,
  ExternalEvent,
  ExternalSession,
  ProviderRuntimeOptions,
} from "../src/types.ts";

const cleanup: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const dir of cleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  }
});

const runtime: ProviderRuntimeOptions = { command: "fake", args: [], env: {} };

class FakeAdapter implements ExternalAdapter {
  readonly id = "fake";
  readonly label = "Fake";
  readonly resumeCalls: string[] = [];
  readonly disposeCalls: string[] = [];
  readonly prompts: ContentBlock[][] = [];
  holdOpen = false;
  holdResume = false;
  #next = 0;
  #pending: Array<() => void> = [];
  #pendingResume: Array<() => void> = [];

  async available(): Promise<boolean> {
    return true;
  }

  async start(): Promise<ExternalSession> {
    return { remoteId: `remote-${++this.#next}`, cwd: "/tmp" };
  }

  async resume(_options: ProviderRuntimeOptions, remoteId: string): Promise<ExternalSession> {
    this.resumeCalls.push(remoteId);
    if (this.holdResume) {
      await new Promise<void>((resolve) => {
        this.#pendingResume.push(resolve);
      });
    }
    return { remoteId, cwd: "/tmp" };
  }

  get pendingResumes(): number {
    return this.#pendingResume.length;
  }

  finishResume(): void {
    this.holdResume = false;
    for (const resolve of this.#pendingResume.splice(0)) resolve();
  }

  async *prompt(
    _session: ExternalSession,
    content: readonly ContentBlock[],
  ): AsyncIterable<ExternalEvent> {
    this.prompts.push([...content]);
    yield { kind: "text_delta", text: "done" };
    if (this.holdOpen) {
      await new Promise<void>((resolve) => {
        this.#pending.push(resolve);
      });
    }
    yield { kind: "turn_end", stopReason: "end_turn" };
  }

  finishPending(): void {
    this.holdOpen = false;
    for (const resolve of this.#pending.splice(0)) resolve();
  }

  async cancel(): Promise<void> {}

  async dispose(session: ExternalSession): Promise<void> {
    this.disposeCalls.push(session.remoteId);
  }
}

interface Harness {
  readonly ctx: Context;
  readonly service: AgentPortService;
  readonly adapter: FakeAdapter;
  readonly parent: Agent;
  readonly registry: AgentPortRegistry;
  readonly sessions: Map<string, Session>;
}

class FakeParentSession {
  readonly id = SessionId("parent-lifecycle");
  readonly header = {
    createdAt: Date.now(),
    cwd: "/tmp",
    version: 4 as const,
    id: this.id,
    isSeeded: false,
  };
  readonly events: Array<{ type: string; data: unknown }> = [];

  append(type: string, data: unknown): void {
    this.events.push({ type, data });
  }
}

async function harness(
  maxConcurrent: number,
  idleTimeoutMs: number,
  capacityHint?: () => string,
  options?: { flushDelayMs?: readonly number[] },
  adapterLimits?: ReadonlyMap<string, number>,
): Promise<Harness> {
  const home = await mkdtemp(join(tmpdir(), "agentport-lifecycle-"));
  cleanup.push(home);
  vi.stubEnv("DSH_HOME", home);
  const parentSession = new FakeParentSession();
  const parent = { id: parentSession.id, session: parentSession } as unknown as Agent;
  const sessions = new Map<string, Session>();
  const flushDelays = new Map<string, number>();
  // One delay slot per created child, in creation order, for per-child flush delays.
  let handles = 0;
  const ctx = new Context();
  class MemorySessionData extends SessionDataService {
    protected override async createData(
      header: SessionHeader,
      createOptions: SessionDataCreateOptions,
    ): Promise<SessionData> {
      const delayMs = createOptions.seed === undefined ? (flushDelayList?.[handles++] ?? 0) : 0;
      flushDelays.set(String(header.id), delayMs);
      const log = checkSessionLog(
        header.id,
        header,
        createOptions.seed,
        createOptions.inheritedEventCount,
        "snapshot",
      );
      return new ArraySessionData(log, this);
    }
    override open(id: SessionId, openOptions: SessionDataWriteOptions): Promise<SessionData>;
    override open(id: SessionId, openOptions: SessionDataReadOptions): Promise<ReadonlySessionData>;
    override async open(id: SessionId): Promise<ReadonlySessionData> {
      const session = sessions.get(String(id));
      const header = session?.header ?? buildSessionHeader(id, { cwd: "/tmp" });
      const log = checkSessionLog(
        id,
        header,
        session?.snapshotEvents() ?? [],
        session?.inheritedEventCount ?? SessionLogOffset(0),
        "snapshot",
      );
      return new ArraySessionData(log, this);
    }
  }
  const flushDelayList = options?.flushDelayMs;
  new MemorySessionData(ctx);
  ctx.provide("sessions", {
    prepare: (data: SessionData, constructOptions: { readonly mode: "create" | "restore" }) => {
      const created = Session.fromData(data, constructOptions);
      sessions.set(String(data.header.id), created);
      return created;
    },
    enter: () => () => undefined,
    announce: () => undefined,
    async flush(session: Session) {
      const delayMs = flushDelays.get(String(session.id)) ?? 0;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return true;
    },
  });
  ctx.provide("agents", { enter: () => () => undefined, announce: async () => undefined });
  const adapter = new FakeAdapter();
  const registry = new AgentPortRegistry();
  const service = new AgentPortService(
    ctx,
    maxConcurrent,
    new Map([["fake", adapter]]),
    () => runtime,
    registry,
    { idleTimeoutMs, capacityHint, adapterLimits },
  );
  await service.init();
  return { ctx, service, adapter, parent, registry, sessions };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await tick();
  }
  return condition();
}

async function delegate(h: Harness, label: string): Promise<string> {
  const started = await h.service.start({
    adapter: h.adapter,
    runtime,
    parent: h.parent,
    task: label,
    label,
  });
  return started.childId;
}

describe("AgentPortService residency", () => {
  it("releases an idle child after the idle timeout but keeps its durable record", async () => {
    const h = await harness(2, 100);
    const childId = await delegate(h, "idle child");
    await h.service.get(childId)!.agent.whenIdle();
    expect(await until(() => h.registry.get(childId)?.terminal !== undefined)).toBe(true);
    expect(h.service.get(childId) !== undefined).toBe(true);

    expect(await until(() => h.service.get(childId) === undefined)).toBe(true);
    expect(await until(() => h.adapter.disposeCalls.includes("remote-1"))).toBe(true);
    expect(h.registry.get(childId)?.terminal?.output === "done").toBe(true);
  });

  it("evicts the longest-idle resident child when a new child needs the slot", async () => {
    const h = await harness(2, 0);
    const first = await delegate(h, "first");
    await h.service.get(first)!.agent.whenIdle();
    expect(await until(() => h.registry.get(first)?.terminal !== undefined)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const second = await delegate(h, "second");
    await h.service.get(second)!.agent.whenIdle();
    expect(await until(() => h.registry.get(second)?.terminal !== undefined)).toBe(true);

    const third = await delegate(h, "third");
    expect(h.service.get(first) === undefined).toBe(true);
    expect(h.service.get(second) !== undefined).toBe(true);
    expect(h.adapter.disposeCalls.includes("remote-1")).toBe(true);
    expect(h.registry.get(first)?.terminal?.output === "done").toBe(true);
    const firstRow = h.service.list(h.parent).find((record) => record.childId === first);
    expect(firstRow?.terminal?.output === "done").toBe(true);

    await h.service.get(second)!.agent.whenIdle();
    await h.service.get(third)!.agent.whenIdle();
    await h.service.disposeAll();
  });

  it("rejects admission while every resident child is busy", async () => {
    const h = await harness(1, 0);
    h.adapter.holdOpen = true;
    const first = await delegate(h, "busy");
    await expect(delegate(h, "waiting")).rejects.toThrow(
      /agentport: concurrency limit reached \(1 live children\)/,
    );
    h.adapter.finishPending();
    await h.service.get(first)!.agent.whenIdle();
    await h.service.disposeAll();
  });

  it("cold-resumes a released child on send", async () => {
    const h = await harness(1, 0);
    const first = await delegate(h, "first");
    await h.service.get(first)!.agent.whenIdle();
    await tick();
    const second = await delegate(h, "second");
    expect(h.service.get(first) === undefined).toBe(true);
    await h.service.get(second)!.agent.whenIdle();
    expect(await until(() => h.registry.get(second)?.terminal !== undefined)).toBe(true);

    await h.service.send(h.parent, first, [{ type: "text", text: "again" }]);
    expect(h.adapter.resumeCalls).toEqual(["remote-1"]);
    expect(h.service.get(first) !== undefined).toBe(true);
    // The resume competes for the same resident slot, so the newer idle child
    // gives way instead of exceeding maxConcurrent.
    expect(h.service.get(second) === undefined).toBe(true);
    expect(
      await until(() =>
        h.adapter.prompts.some((blocks) => JSON.stringify(blocks).includes("again")),
      ),
    ).toBe(true);
    await h.service.get(first)!.agent.whenIdle();
    expect(await until(() => h.registry.get(first)?.terminal?.output === "done")).toBe(true);
    await h.service.disposeAll();
  });

  it("reports a released child's terminal fact without resuming the product process", async () => {
    const h = await harness(1, 0);
    const first = await delegate(h, "first");
    await h.service.get(first)!.agent.whenIdle();
    await tick();
    await delegate(h, "second");
    expect(h.service.get(first) === undefined).toBe(true);

    const result = await h.service.wait(h.parent, first, 0);
    expect(result.settled).toBe(true);
    expect(result.output).toBe("done");
    expect(h.adapter.resumeCalls).toEqual([]);
    await h.service.disposeAll();
  });

  it("never evicts a child whose inbox still has pending work", async () => {
    const h = await harness(1, 0);
    const first = await delegate(h, "first");
    await h.service.get(first)!.agent.whenIdle();
    expect(await until(() => h.registry.get(first)?.terminal !== undefined)).toBe(true);
    h.service.get(first)!.agent.inject(
      createUserMessage({
        content: [{ type: "text", text: "queued" }],
        source: { kind: "user" },
      }),
    );

    await expect(delegate(h, "second")).rejects.toThrow(/concurrency limit reached/);
    expect(h.service.get(first) !== undefined).toBe(true);
    await h.service.disposeAll();
  });

  it("evicts by last activity, not by insertion order", async () => {
    const h = await harness(2, 0);
    const older = await delegate(h, "older");
    await h.service.get(older)!.agent.whenIdle();
    expect(await until(() => h.registry.get(older)?.terminal !== undefined)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const newer = await delegate(h, "newer");
    await h.service.get(newer)!.agent.whenIdle();
    expect(await until(() => h.registry.get(newer)?.terminal !== undefined)).toBe(true);

    // Refresh the older child's activity; FIFO would still evict it, LRU keeps it.
    await h.service.send(h.parent, older, [{ type: "text", text: "again" }]);
    await h.service.get(older)!.agent.whenIdle();
    await tick();

    await delegate(h, "third");
    expect(h.service.get(older) !== undefined).toBe(true);
    expect(h.service.get(newer) === undefined).toBe(true);
    expect(h.adapter.disposeCalls.includes("remote-2")).toBe(true);
    await h.service.disposeAll();
  });

  it("stamps activity when the turn ends, not when a slow settlement tail finishes", async () => {
    // A settlement tail persists the terminal fact and flushes the store before
    // it used to stamp the activity clock. With a slow flush that stamp lands
    // after a follow-up the caller already sent to the other child, which makes
    // the finished child look more recently active and evicts the wrong one.
    const h = await harness(2, 0, undefined, { flushDelayMs: [0, 150] });
    const older = await delegate(h, "older");
    await h.service.get(older)!.agent.whenIdle();
    expect(await until(() => h.registry.get(older)?.terminal !== undefined)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const newer = await delegate(h, "newer");
    await h.service.get(newer)!.agent.whenIdle();
    expect(await until(() => h.registry.get(newer)?.terminal !== undefined)).toBe(true);

    await h.service.send(h.parent, older, [{ type: "text", text: "again" }]);
    await h.service.get(older)!.agent.whenIdle();
    // Let the newer child's flush-bound tail finish: a stamp taken there is
    // later than the send above and would invert the LRU order.
    await new Promise((resolve) => setTimeout(resolve, 150));

    await delegate(h, "third");
    expect(h.service.get(older) !== undefined).toBe(true);
    expect(h.service.get(newer) === undefined).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await h.service.disposeAll();
  });

  it("aborts deferred publication when a managed run is disposed before publication lands", async () => {
    const h = await harness(2, 0);
    const started = await h.service.startManaged({
      adapter: h.adapter,
      runtime,
      parent: h.parent,
      task: "managed-early",
      label: "managed-early",
    });
    await started.dispose();
    await expect(started.result).rejects.toThrow(/disposed before publication/);
    expect(await until(() => h.service.get(started.childId) === undefined)).toBe(true);
    expect(await until(() => h.adapter.disposeCalls.length === 1)).toBe(true);
    expect(await until(() => h.registry.get(started.childId) === undefined)).toBe(true);
    expect(h.adapter.disposeCalls).toEqual(["remote-1"]);
    expect(h.adapter.prompts).toEqual([]);
    await h.service.disposeAll();
  });

  it("releases a managed run's process once its turn settles", async () => {
    const h = await harness(2, 0);
    const started = await h.service.startManaged({
      adapter: h.adapter,
      runtime,
      parent: h.parent,
      task: "managed",
      label: "managed",
    });
    await started.result;
    expect(h.service.get(started.childId) !== undefined).toBe(true);
    await started.dispose();
    expect(await until(() => h.service.get(started.childId) === undefined)).toBe(true);
    expect(await until(() => h.adapter.disposeCalls.length === 1)).toBe(true);
    expect(h.adapter.disposeCalls).toEqual(["remote-1"]);
    expect(h.registry.get(started.childId)?.terminal?.output === "done").toBe(true);
  });
});

describe("AgentPortService.release", () => {
  it("stops an idle resident process and keeps the durable child", async () => {
    const h = await harness(2, 0);
    const childId = await delegate(h, "idle child");
    await h.service.get(childId)!.agent.whenIdle();
    expect(await until(() => h.registry.get(childId)?.terminal !== undefined)).toBe(true);

    expect(await h.service.release(h.parent, childId)).toEqual({
      released: true,
      state: "released",
    });
    expect(h.service.get(childId)).toBeUndefined();
    expect(h.adapter.disposeCalls).toEqual(["remote-1"]);
    expect(h.registry.get(childId)?.terminal?.output).toBe("done");
    // A released child is addressable: wait reads the terminal, send resumes.
    expect(await h.service.release(h.parent, childId)).toEqual({
      released: false,
      state: "released",
    });
    const waited = await h.service.wait(h.parent, childId, 0);
    expect(waited.settled).toBe(true);
    expect(waited.output).toBe("done");
    expect(h.adapter.resumeCalls).toEqual([]);
    await h.service.disposeAll();
  });

  it("arms the release for a running child and stops it at settlement", async () => {
    const h = await harness(2, 0);
    const childId = await delegate(h, "busy child");
    await h.service.get(childId)!.agent.whenIdle();
    expect(await until(() => h.registry.get(childId)?.terminal !== undefined)).toBe(true);

    h.adapter.holdOpen = true;
    await h.service.send(h.parent, childId, [{ type: "text", text: "again" }]);
    const live = h.service.get(childId)!;
    expect(await until(() => live.agent.status === "running")).toBe(true);

    expect(await h.service.release(h.parent, childId)).toEqual({
      released: false,
      state: "running",
    });
    h.adapter.finishPending();
    expect(await until(() => h.service.get(childId) === undefined)).toBe(true);
    expect(await until(() => h.adapter.disposeCalls.length === 1)).toBe(true);
    expect(h.registry.get(childId)?.terminal?.output).toBe("done");
    await h.service.disposeAll();
  });

  it("reports starting while the deferred publication is still pending", async () => {
    const h = await harness(2, 0);
    const started = await h.service.startManaged({
      adapter: h.adapter,
      runtime,
      parent: h.parent,
      task: "managed-early",
      label: "managed-early",
    });
    // Publication is scheduled on the next macrotask, so the release request
    // arrives before the child exists in the Session/Agent registries.
    expect(await h.service.release(h.parent, started.childId)).toEqual({
      released: false,
      state: "starting",
    });
    expect(await until(() => h.service.get(started.childId) === undefined)).toBe(true);
    expect(await until(() => h.adapter.disposeCalls.length === 1)).toBe(true);
    expect(h.registry.get(started.childId)?.terminal?.output).toBe("done");
  });

  it("reports a native or unknown id as a no-op and rejects a foreign child", async () => {
    const h = await harness(2, 0);
    expect(await h.service.release(h.parent, "native-child")).toEqual({
      released: false,
      state: "native",
    });
    const childId = await delegate(h, "owned child");
    await h.service.get(childId)!.agent.whenIdle();
    const foreign = {
      id: SessionId("parent-other"),
      session: h.parent.session,
    } as unknown as Agent;
    await expect(h.service.release(foreign, childId)).rejects.toThrow(
      `agentport: child "${childId}" is not owned by session "parent-other"`,
    );
    expect(h.service.get(childId) !== undefined).toBe(true);
    await h.service.disposeAll();
  });
});

describe("capacity failure", () => {
  it("names each resident, the release command, and the configured backends", async () => {
    const h = await harness(1, 0, () => "configured adapters: fake, dsh; harnesses: reviewer");
    h.adapter.holdOpen = true;
    const resident = await delegate(h, "busy child");
    expect(await until(() => h.service.get(resident)!.agent.status === "running")).toBe(true);

    let message = "";
    await delegate(h, "waiting child").catch((failure: unknown) => {
      expect(failure).toBeInstanceOf(AgentPortError);
      expect(failure).toMatchObject({ code: "AGENTPORT_CAPACITY" });
      message = failure instanceof Error ? failure.message : "";
    });
    expect(message).toContain("agentport: concurrency limit reached (1 live children)");
    expect(message).toContain("resident children (1 of 1):");
    expect(message).toContain(`childId=${resident}`);
    expect(message).toContain("status=running");
    expect(message).toMatch(/idleMs=\d+/);
    expect(message).toContain('label="busy child"');
    expect(message).toContain("adapter=fake");
    expect(message).toContain("interrupt a running child and retry");
    expect(message).toContain("cold-resumes on its next message");
    expect(message).toContain("configured adapters: fake, dsh; harnesses: reviewer");

    h.adapter.finishPending();
    await h.service.get(resident)!.agent.whenIdle();
    await h.service.disposeAll();
  });

  it("releases a resident through the same capacity path", async () => {
    const h = await harness(1, 0);
    const first = await delegate(h, "first");
    await h.service.get(first)!.agent.whenIdle();
    expect(await until(() => h.registry.get(first)?.terminal !== undefined)).toBe(true);
    await h.service.release(h.parent, first);
    expect(h.service.get(first)).toBeUndefined();
    const second = await delegate(h, "second");
    expect(h.service.get(second) !== undefined).toBe(true);
    await h.service.get(second)!.agent.whenIdle();
    await h.service.disposeAll();
  });
});

describe("concurrent admission", () => {
  it("admits exactly one of two concurrent starts at the cap", async () => {
    const h = await harness(1, 0);
    // Keep the admitted child busy so nothing is evictable during the race.
    h.adapter.holdOpen = true;
    const results = await Promise.allSettled([delegate(h, "first"), delegate(h, "second")]);
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<string> => result.status === "fulfilled",
    );
    expect(fulfilled).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    // The loser never created a child session or a registry record, so the pool
    // holds one product process, not two.
    expect(h.sessions.size).toBe(1);
    expect(h.registry.list()).toHaveLength(1);
    expect(h.service.get(fulfilled[0].value) !== undefined).toBe(true);

    await expect(delegate(h, "third")).rejects.toThrow(
      /agentport: concurrency limit reached \(1 live children\)/,
    );
    h.adapter.finishPending();
    await h.service.get(fulfilled[0].value)!.agent.whenIdle();
    await h.service.disposeAll();
  });

  it("counts an in-flight cold resume against the cap", async () => {
    const h = await harness(1, 0);
    const first = await delegate(h, "first");
    await h.service.get(first)!.agent.whenIdle();
    expect(await until(() => h.registry.get(first)?.terminal !== undefined)).toBe(true);
    expect(await h.service.release(h.parent, first)).toEqual({
      released: true,
      state: "released",
    });
    expect(h.service.get(first)).toBeUndefined();

    h.adapter.holdResume = true;
    const sending = h.service.send(h.parent, first, [{ type: "text", text: "again" }]);
    expect(await until(() => h.adapter.pendingResumes === 1)).toBe(true);
    // The resume owns the only slot while it runs, so a fresh start must not
    // slip past it and end up as a second resident.
    await expect(delegate(h, "second")).rejects.toThrow(/concurrency limit reached/);
    expect(h.sessions.size).toBe(1);
    h.adapter.finishResume();
    await sending;
    await h.service.get(first)!.agent.whenIdle();
    expect(h.service.get(first) !== undefined).toBe(true);
    await h.service.disposeAll();
  });
});

describe("release during a cold resume", () => {
  it("applies a release requested while the product session was resuming", async () => {
    const h = await harness(2, 0);
    const childId = await delegate(h, "restored child");
    await h.service.get(childId)!.agent.whenIdle();
    expect(await until(() => h.registry.get(childId)?.terminal !== undefined)).toBe(true);
    expect(await h.service.release(h.parent, childId)).toEqual({
      released: true,
      state: "released",
    });
    expect(h.adapter.disposeCalls).toEqual(["remote-1"]);

    h.adapter.holdResume = true;
    const sending = h.service.send(h.parent, childId, [{ type: "text", text: "again" }]);
    expect(await until(() => h.adapter.pendingResumes === 1)).toBe(true);
    expect(await h.service.release(h.parent, childId)).toEqual({
      released: false,
      state: "starting",
    });

    h.adapter.finishResume();
    await sending;
    expect(await until(() => h.service.get(childId) === undefined)).toBe(true);
    expect(h.adapter.disposeCalls).toEqual(["remote-1", "remote-1"]);
    expect(h.registry.get(childId)?.terminal?.output).toBe("done");
    await h.service.disposeAll();
  });
});

describe("per-adapter admission", () => {
  it("refuses a start at the adapter ceiling and names both limits", async () => {
    const h = await harness(4, 0, undefined, undefined, new Map([["fake", 1]]));
    h.adapter.holdOpen = true;
    const resident = await delegate(h, "busy adapter");
    expect(await until(() => h.service.get(resident)!.agent.status === "running")).toBe(true);

    let message = "";
    await delegate(h, "waiting adapter").catch((failure: unknown) => {
      expect(failure).toBeInstanceOf(AgentPortError);
      expect(failure).toMatchObject({
        code: "AGENTPORT_CAPACITY",
        details: {
          adapter: "fake",
          adapterLimit: 1,
          adapterResidents: 1,
          globalLimit: 4,
          globalResidents: 1,
        },
      });
      message = failure instanceof Error ? failure.message : "";
    });
    expect(message).toContain(
      'agentport: concurrency limit reached for adapter "fake" (1 of 1 live children)',
    );
    expect(message).toContain(
      'adapter "fake" capacity: 1 of 1 live children; global capacity: 1 of 4',
    );
    expect(message).toContain(`childId=${resident}`);
    expect(message).toContain("adapter=fake");

    h.adapter.finishPending();
    await h.service.get(resident)!.agent.whenIdle();
    await h.service.disposeAll();
  });

  it("keeps the global ceiling when the adapter limit is higher", async () => {
    const h = await harness(1, 0, undefined, undefined, new Map([["fake", 4]]));
    h.adapter.holdOpen = true;
    const resident = await delegate(h, "busy global");
    expect(await until(() => h.service.get(resident)!.agent.status === "running")).toBe(true);

    let message = "";
    await delegate(h, "waiting global").catch((failure: unknown) => {
      expect(failure).toBeInstanceOf(AgentPortError);
      expect(failure).toMatchObject({
        code: "AGENTPORT_CAPACITY",
        details: {
          adapter: "fake",
          adapterLimit: 4,
          adapterResidents: 1,
          globalLimit: 1,
          globalResidents: 1,
        },
      });
      message = failure instanceof Error ? failure.message : "";
    });
    expect(message).toContain("agentport: concurrency limit reached (1 live children)");
    expect(message).toContain(
      'adapter "fake" capacity: 1 of 4 live children; global capacity: 1 of 1',
    );

    h.adapter.finishPending();
    await h.service.get(resident)!.agent.whenIdle();
    await h.service.disposeAll();
  });

  it("admits one concurrent start at the adapter ceiling and releases the losing reservation", async () => {
    const h = await harness(4, 0, undefined, undefined, new Map([["fake", 1]]));
    h.adapter.holdOpen = true;
    const results = await Promise.allSettled([delegate(h, "first"), delegate(h, "second")]);
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<string> => result.status === "fulfilled",
    );
    expect(fulfilled).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(h.sessions.size).toBe(1);
    expect(h.registry.list()).toHaveLength(1);

    // The rejected attempt must not leak its reservation: once the winner is
    // idle, the next start is admitted (and evicts the winner for its slot).
    h.adapter.finishPending();
    const winner = fulfilled[0].value;
    await h.service.get(winner)!.agent.whenIdle();
    expect(await until(() => h.registry.get(winner)?.terminal !== undefined)).toBe(true);
    const third = await delegate(h, "third");
    expect(h.service.get(third) !== undefined).toBe(true);
    expect(h.service.get(winner)).toBeUndefined();
    await h.service.get(third)!.agent.whenIdle();
    await h.service.disposeAll();
  });
});

describe("standing release on a read-only wait", () => {
  it("releases a resident child whose release was requested before the wait settled", async () => {
    const h = await harness(2, 0);
    const childId = await delegate(h, "wait release");
    await h.service.get(childId)!.agent.whenIdle();
    expect(await until(() => h.registry.get(childId)?.terminal !== undefined)).toBe(true);
    // A wait-triggered cold resume cannot attach a send settlement handler;
    // its own settlement must consume the standing release instead of
    // leaving the process to the idle timer.
    Object.assign(h.service.get(childId)!, { releaseRequested: true });

    const result = await h.service.wait(h.parent, childId, 0);
    expect(result.settled).toBe(true);
    expect(h.service.get(childId)).toBeUndefined();
    expect(h.adapter.disposeCalls).toEqual(["remote-1"]);
    expect(h.registry.get(childId)?.terminal?.output).toBe("done");
    await h.service.disposeAll();
  });
});

describe("AgentPortService lifecycle race hardening", () => {
  it("awaits in-flight start in disposeAll and disposes the late remote without leaking", async () => {
    const h = await harness(2, 0);
    const startGate = Promise.withResolvers<void>();
    const startEntered = Promise.withResolvers<void>();
    const slowAdapter: ExternalAdapter = {
      id: "fake",
      label: "Fake",
      async available() {
        return true;
      },
      async start() {
        startEntered.resolve();
        await startGate.promise;
        return { remoteId: "remote-slow", cwd: "/tmp" };
      },
      async *prompt() {
        yield { kind: "turn_end", stopReason: "end_turn" };
      },
      async cancel() {},
      async dispose(session) {
        h.adapter.disposeCalls.push(session.remoteId);
      },
    };
    const startPromise = h.service.start({
      adapter: slowAdapter,
      runtime,
      parent: h.parent,
      task: "slow-start",
      label: "slow-start",
    });
    await startEntered.promise;
    const disposeAllPromise = h.service.disposeAll();
    startGate.resolve();

    await expect(startPromise).rejects.toThrow(/service is disposed/);
    await disposeAllPromise;
    expect(h.adapter.disposeCalls).toEqual(["remote-slow"]);
  });

  it("rolls back child, concurrency slot, adapter process, and stored session when registry.set fails", async () => {
    const h = await harness(1, 0);
    const setSpy = vi.spyOn(h.registry, "set").mockRejectedValueOnce(new Error("disk full"));
    await expect(delegate(h, "boom")).rejects.toThrow("disk full");
    setSpy.mockRestore();

    expect(h.adapter.disposeCalls).toEqual(["remote-1"]);
    // Concurrency slot (cap=1) must be free for the next start.
    const nextId = await delegate(h, "recovered");
    expect(h.service.get(nextId)).toBeDefined();
    await h.service.disposeAll();
  });

  it("blocks concurrent send() from cold-resuming a child while dispose() is in flight", async () => {
    const h = await harness(2, 0);
    const childId = await delegate(h, "to-dispose");
    await h.service.get(childId)!.agent.whenIdle();

    const disposeGate = Promise.withResolvers<void>();
    const disposeEntered = Promise.withResolvers<void>();
    const originalDispose = h.adapter.dispose.bind(h.adapter);
    vi.spyOn(h.adapter, "dispose").mockImplementationOnce(async (session) => {
      disposeEntered.resolve();
      await disposeGate.promise;
      await originalDispose(session);
    });

    const disposePromise = h.service.dispose(h.parent, childId);
    await disposeEntered.promise;
    const sendPromise = h.service.send(h.parent, childId, [{ type: "text", text: "late" }]);
    disposeGate.resolve();

    await disposePromise;
    await expect(sendPromise).rejects.toThrow(/unknown or inactive child/);
    expect(h.adapter.resumeCalls).toEqual([]);
    await h.service.disposeAll();
  });

  it("watches activity and schedules idle release after cold restore, and disposes agent if register throws", async () => {
    const h = await harness(2, 80);
    const childId = await delegate(h, "idle-after-restore");
    await h.service.get(childId)!.agent.whenIdle();
    expect(await until(() => h.service.get(childId) === undefined, 2_000)).toBe(true);
    expect(h.adapter.disposeCalls).toEqual(["remote-1"]);

    // Cold-resume via send() and verify restored child watches activity and auto-releases on idle.
    await h.service.send(h.parent, childId, [{ type: "text", text: "after-restore" }]);
    expect(h.service.get(childId)).toBeDefined();
    expect(await until(() => h.service.get(childId) === undefined, 2_000)).toBe(true);
    expect(h.adapter.disposeCalls).toEqual(["remote-1", "remote-1"]);

    // Also verify cold-resume via wait() (when terminal is absent) arms the idle timer without a send turn.
    const rec = h.registry.get(childId)!;
    const { terminal: _t, ...withoutTerminal } = rec;
    await h.registry.set(withoutTerminal);
    await h.service.wait(h.parent, childId, 0);
    expect(h.service.get(childId)).toBeDefined();
    expect(await until(() => h.service.get(childId) === undefined, 2_000)).toBe(true);
    expect(h.adapter.disposeCalls).toEqual(["remote-1", "remote-1", "remote-1"]);

    // If ctx.agents.enter throws during #restore(), agent.dispose() must run.
    const regSpy = vi.spyOn(h.ctx.agents, "enter").mockImplementationOnce(() => {
      throw new Error("enter failed");
    });
    await expect(
      h.service.send(h.parent, childId, [{ type: "text", text: "fail-restore" }]),
    ).rejects.toThrow("enter failed");
    regSpy.mockRestore();
    expect(h.adapter.disposeCalls).toEqual(["remote-1", "remote-1", "remote-1", "remote-1"]);
    await h.service.disposeAll();
  });
});
