import type { Context } from "@deepseek-ai/cordis";
import type { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { createUserMessage, type ContentBlock, type MessageId } from "@deepseek-ai/dsh-llm";
import {
  appendPluginRecord,
  SessionId,
  type Session,
  type SessionEvent,
} from "@deepseek-ai/dsh-session";
import type { SessionHandle } from "@deepseek-ai/dsh-session-persistence";
import {
  snapshotSubagentDescriptor,
  SUBAGENT_DESCRIPTOR_VERSION,
  type SubagentDescriptorData,
  type SubagentResult,
} from "@deepseek-ai/dsh-subagent";
import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { BridgeAgent } from "./bridge-agent.ts";
import { DEFAULT_TURN_WATCHDOG_MS } from "./config.ts";
import { AgentPortError } from "./error.ts";
import { AgentPortRegistry } from "./registry.ts";
import { lastAssistantText } from "./session-summary.ts";
import type {
  AgentPortChildRecord,
  AgentPortPromptSnapshot,
  AgentPortRuntimeSnapshot,
  AgentPortTerminalFact,
  ExternalAdapter,
  ProviderRuntimeOptions,
} from "./types.ts";

export interface AgentPortStartRequest {
  readonly adapter: ExternalAdapter;
  readonly runtime: ProviderRuntimeOptions;
  readonly parent: Agent;
  readonly task: string;
  readonly content?: readonly ContentBlock[];
  readonly prompt?: AgentPortPromptSnapshot;
  readonly label: string;
  readonly cwd?: string;
  readonly mode?: "one-shot" | "continuable";
  readonly harness?: string;
  readonly appendCatalog?: boolean;
  readonly deferPublication?: boolean;
  readonly signal?: AbortSignal;
}

export interface AgentPortStartResult {
  readonly childId: string;
  readonly adapter: string;
  readonly remoteId: string;
}

/** Outcome of an explicit {@link AgentPortService.release} request. */
export interface AgentPortReleaseResult {
  /** Whether this call stopped the resident product process now. */
  readonly released: boolean;
  /**
   * `released` — no resident process remains (this call or an earlier one);
   * `running` — release is armed and happens when the active turn settles;
   * `starting` — publication or a cold resume is in flight;
   * `native` — no AgentPort record exists for the id.
   */
  readonly state: "released" | "running" | "starting" | "native";
}

interface LiveChild {
  readonly agent: BridgeAgent;
  record: AgentPortChildRecord;
  detachAgent: () => Promise<void> | void;
  detachSession: () => void;
  readonly stored?: SessionHandle;
  readonly ready: Promise<void>;
  published: boolean;
  /** Admission/LRU clock: wall time of the last start, send, or settled turn. */
  lastActivityAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** Deferred publication timer when `deferPublication` is enabled. */
  publishTimer?: ReturnType<typeof setTimeout>;
  /** Idempotently cancels deferred publication and awaits full resource teardown. */
  cancelPrePublish?: (error: unknown) => Promise<void>;
  /** A managed run or explicit release asked to stop the process once settled. */
  releaseRequested?: boolean;
  /** A managed run was disposed before its deferred publication landed. */
  disposedBeforePublish?: boolean;
}

/**
 * Deployment knobs that shape a service's resident lifecycle. They travel as
 * one object so that adding a knob cannot silently shift a positional call
 * site; every field falls back to its own default here.
 */
export interface AgentPortLifecycleOptions {
  /** Release an idle resident process after this long; non-positive disables it. */
  readonly idleTimeoutMs?: number;
  /** Deployment facts appended to a capacity failure (adapters and harnesses). */
  readonly capacityHint?: () => string;
  /** Per-adapter resident ceilings layered on the global limit. */
  readonly adapterLimits?: ReadonlyMap<string, number>;
  /** Turn-level deadline handed to every child agent; non-positive disables it. */
  readonly turnWatchdogMs?: number;
}

/**
 * Owns the live external-agent children of one host process. Each child is a
 * real DSH Session and Agent; the registry only remembers the product-side
 * session id needed after a restart.
 */
export class AgentPortService {
  readonly #ctx: Context;
  readonly #registry: AgentPortRegistry;
  readonly #children = new Map<string, LiveChild>();
  readonly #adapters: ReadonlyMap<string, ExternalAdapter>;
  readonly #runtimeFor: (id: string, harness?: string) => ProviderRuntimeOptions;
  readonly #maxConcurrent: number;
  /** Per-adapter ceilings layered on top of the global resident limit. */
  readonly #adapterLimits: ReadonlyMap<string, number>;
  readonly #idleTimeoutMs: number;
  /** Turn-level deadline handed to every child agent; non-positive disables it. */
  readonly #turnWatchdogMs: number;
  /** Deployment facts appended to a capacity failure (adapters and harnesses). */
  readonly #capacityHint: () => string;
  /** In-flight releases; a resume must not touch the product session first. */
  readonly #releasing = new Map<string, Promise<void>>();
  /** In-flight starts, awaited by disposeAll() so teardown leaves no orphans. */
  readonly #starting = new Set<Promise<unknown>>();
  /** In-flight cold resumes, so concurrent send/wait share one product start. */
  readonly #restoring = new Map<string, Promise<LiveChild>>();
  /** Per-child count of sends that have not cleared the previous terminal yet. */
  readonly #pendingSends = new Map<string, number>();
  /** Slots held by starts and cold resumes, keyed by the adapter they serve. */
  readonly #reservations = new Map<number, string>();
  /** Release requests that arrived while a cold resume was in flight. */
  readonly #releaseAfterRestore = new Set<string>();
  /** Serializes admission so concurrent starts cannot oversubscribe the pool. */
  #admission: Promise<void> = Promise.resolve();
  #nextReservation = 0;
  #disposed = false;

  constructor(
    ctx: Context,
    maxConcurrent: number,
    adapters: ReadonlyMap<string, ExternalAdapter>,
    runtimeFor: (id: string, harness?: string) => ProviderRuntimeOptions,
    registry = new AgentPortRegistry(undefined, ctx.logger),
    lifecycle: AgentPortLifecycleOptions = {},
  ) {
    this.#ctx = ctx;
    this.#maxConcurrent = maxConcurrent;
    this.#adapterLimits = lifecycle.adapterLimits ?? new Map();
    this.#adapters = adapters;
    this.#runtimeFor = runtimeFor;
    this.#registry = registry;
    this.#idleTimeoutMs = lifecycle.idleTimeoutMs ?? 600_000;
    this.#turnWatchdogMs = lifecycle.turnWatchdogMs ?? DEFAULT_TURN_WATCHDOG_MS;
    this.#capacityHint = lifecycle.capacityHint ?? (() => "");
  }

  async init(): Promise<void> {
    await this.#registry.load();
  }

  get(childId: string): LiveChild | undefined {
    return this.#children.get(childId);
  }

  list(parent: Agent): AgentPortChildRecord[] {
    return this.listByParent(parent.id);
  }

  listByParent(parentId: string): AgentPortChildRecord[] {
    return this.#registry.list().filter((record) => record.parentId === parentId);
  }

  async start(request: AgentPortStartRequest): Promise<AgentPortStartResult> {
    if (this.#disposed) throw new Error("agentport: service is disposed");
    const starting = (async () => {
      const reservation = await this.#admit(request.adapter.id);
      try {
        if (this.#disposed) throw new Error("agentport: service is disposed");
        return await this.#start(request, reservation);
      } finally {
        this.#releaseReservation(reservation);
      }
    })();
    this.#starting.add(starting);
    try {
      return await starting;
    } finally {
      this.#starting.delete(starting);
    }
  }

  /**
   * Start one external child while holding an admission slot. The slot becomes a
   * resident entry as soon as the child is registered, so the product-process
   * start never holds the admission lock.
   */
  async #start(request: AgentPortStartRequest, reservation: number): Promise<AgentPortStartResult> {
    if (this.#disposed) throw new Error("agentport: service is disposed");
    const parentCwd = request.parent.session.header.cwd;
    const cwd = resolveCwd(request.cwd ?? parentCwd, "agentport");
    const session = this.#createChildSession(request.parent, cwd);
    const label = request.label.trim() === "" ? request.adapter.label : request.label;
    const mode = request.mode ?? "continuable";
    const descriptor: SubagentDescriptorData =
      mode === "one-shot"
        ? {
            version: SUBAGENT_DESCRIPTOR_VERSION,
            mode: "one-shot",
            provider: `agentport:${request.adapter.id}`,
            label,
          }
        : snapshotSubagentDescriptor({
            mode: "continuable",
            provider: `agentport:${request.adapter.id}`,
            label,
            ...(request.runtime.model === undefined ? {} : { agentModel: request.runtime.model }),
            ...(request.runtime.reasoningEffort === undefined
              ? {}
              : { agentReasoningEffort: request.runtime.reasoningEffort as ReasoningEffortId }),
          });

    const stored = await this.#ctx.sessionPersistence.create(session.header);
    if (this.#disposed) {
      await stored.close().catch(() => undefined);
      throw new Error("agentport: service is disposed");
    }
    const remote = await request.adapter
      .start(request.runtime, cwd)
      .catch(async (error: unknown) => {
        await stored.close().catch(() => undefined);
        throw error;
      });
    if (this.#disposed) {
      await request.adapter.dispose(remote).catch(() => undefined);
      await stored.close().catch(() => undefined);
      throw new Error("agentport: service is disposed");
    }
    let agent: BridgeAgent;
    try {
      agent = new BridgeAgent(
        this.#ctx,
        session,
        request.adapter,
        remote,
        request.runtime,
        this.#turnWatchdogMs,
      );
    } catch (error) {
      await request.adapter.dispose(remote).catch(() => undefined);
      await stored.close().catch(() => undefined);
      throw error;
    }
    const record: AgentPortChildRecord = {
      childId: session.id,
      parentId: request.parent.id,
      adapter: request.adapter.id,
      remoteId: remote.remoteId,
      cwd,
      label,
      createdAt: session.header.createdAt,
      mode,
      ...(request.harness === undefined ? {} : { harness: request.harness }),
      ...(request.runtime.model === undefined ? {} : { model: request.runtime.model }),
      ...(request.runtime.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: request.runtime.reasoningEffort }),
      prompt: request.prompt ?? {
        user: request.content ?? [{ type: "text", text: request.task }],
      },
      runtime: runtimeSnapshot(request.runtime),
    };
    const ready = Promise.withResolvers<void>();
    const live: LiveChild = {
      agent,
      record,
      detachAgent: () => undefined,
      detachSession: () => undefined,
      stored,
      ready: ready.promise,
      published: false,
      lastActivityAt: Date.now(),
    };

    let failPromise: Promise<void> | undefined;
    const fail = (error: unknown): Promise<void> => {
      if (failPromise !== undefined) return failPromise;
      if (live.publishTimer !== undefined) {
        clearTimeout(live.publishTimer);
        live.publishTimer = undefined;
      }
      failPromise = (async () => {
        void ready.promise.catch(() => undefined);
        ready.reject(error instanceof Error ? error : new Error(String(error)));
        if (this.#children.get(session.id) === live) {
          this.#children.delete(session.id);
        }
        this.#clearIdleTimer(live);
        await agent.dispose().catch(() => undefined);
        await Promise.resolve(live.detachAgent()).catch(() => undefined);
        live.detachSession();
        await stored.close().catch(() => undefined);
        await this.#registry.delete(session.id).catch(() => undefined);
      })();
      this.#releasing.set(session.id, failPromise);
      void failPromise.finally(() => {
        if (this.#releasing.get(session.id) === failPromise) {
          this.#releasing.delete(session.id);
        }
      });
      return failPromise;
    };
    live.cancelPrePublish = fail;

    try {
      this.#children.set(session.id, live);
      // The child now counts as resident; the admission slot is redundant.
      this.#releaseReservation(reservation);
      await this.#registry.set(record);
      if (this.#disposed) {
        throw new Error("agentport: service is disposed");
      }
      if (request.appendCatalog !== false) {
        this.#appendCatalog(request.parent.session, session, label, mode);
      }
    } catch (error) {
      await fail(error);
      throw error;
    }

    const publish = async (): Promise<void> => {
      live.publishTimer = undefined;
      if (live.published || failPromise !== undefined) return;
      if (this.#disposed) {
        throw new Error(`agentport: service disposed before child "${session.id}" published`);
      }
      if (request.signal?.aborted) {
        throw new Error(`agentport: child "${session.id}" was aborted before publication`);
      }
      if (live.disposedBeforePublish === true) {
        throw new Error(`agentport: child "${session.id}" was disposed before publication`);
      }
      if (this.#children.get(session.id) !== live) {
        throw new Error(`agentport: child "${session.id}" was disposed before publication`);
      }
      live.detachSession = agent.ctx.sessions.enter(session);
      agent.ctx.sessions.announce(session);
      session.append("subagent/descriptor", descriptor);
      const prompt: AgentPortPromptSnapshot = request.prompt ?? {
        user: request.content ?? [{ type: "text", text: request.task }],
      };
      appendPluginRecord(session, "plugin:agentport/prompt", {
        prompt,
        runtime: runtimeSnapshot(request.runtime),
        ...(request.harness === undefined ? {} : { harness: request.harness }),
      });
      live.detachAgent = this.#ctx.agents.register(agent);
      this.#watchActivity(live);
      live.published = true;
      live.cancelPrePublish = undefined;
      ready.resolve();
      agent.followup(
        createUserMessage({
          content:
            request.content === undefined
              ? [{ type: "text", text: request.task }]
              : [...request.content],
          source: { kind: "user" },
        }),
      );
      void agent
        .whenIdle()
        .catch(() => undefined)
        .then(async () => {
          // Capture the activity moment before the tail's persistence I/O.
          const settledAt = Date.now();
          await this.#afterSettlement(live, settledAt);
        })
        .catch((error: unknown) => {
          this.#warn(`agentport: settlement handler for "${session.id}" failed`, error);
        });
    };

    if (request.deferPublication === true) {
      live.publishTimer = setTimeout(() => {
        live.publishTimer = undefined;
        void publish().catch((error: unknown) => fail(error));
      }, 0);
    } else {
      await publish().catch(async (error: unknown) => {
        await fail(error);
        throw error;
      });
    }
    return {
      childId: session.id,
      adapter: request.adapter.id,
      remoteId: remote.remoteId,
    };
  }

  /**
   * Start an external child for a host-managed activation. The activation
   * result covers the first turn; disposing the run stops the resident product
   * process once that turn settles while preserving the durable child (session
   * log and registry record) for a later AgentPort follow-up.
   */
  async startManaged(request: AgentPortStartRequest): Promise<{
    readonly childId: string;
    readonly remoteId: string;
    readonly result: Promise<SubagentResult>;
    readonly dispose: () => Promise<void>;
  }> {
    if (request.signal?.aborted) throw new Error("agentport: request aborted before start");
    const started = await this.start({
      ...request,
      mode: "continuable",
      appendCatalog: false,
      deferPublication: true,
    });
    const live = this.#children.get(started.childId);
    if (live === undefined) throw new Error("agentport: child disappeared during publication");
    const onAbort = (): void => {
      this.cancel(request.parent, started.childId, true);
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    // Adding a listener to an already-aborted signal does not invoke it; the
    // abort may have landed while start() awaited the product handshake.
    if (request.signal?.aborted) onAbort();
    const result = live.ready
      .then(() => live.agent.whenIdle())
      .then(async (): Promise<SubagentResult> => {
        await this.#refreshTerminal(live).catch(() => undefined);
        const terminal = live.record.terminal;
        const text = lastAssistantText(live.agent.session);
        const stopReason =
          terminal?.outcome === "failure" && lastTurnStopReason(live.agent.session) === "completed"
            ? "error"
            : (terminal?.stopReason ?? lastTurnStopReason(live.agent.session));
        return {
          output: text === "" ? [] : [{ type: "text", text }],
          stopReason,
          ...(terminal?.outcome === "failure" && terminal.failure?.message !== undefined
            ? { diagnostic: terminal.failure.message }
            : {}),
        };
      })
      .finally(() => request.signal?.removeEventListener("abort", onAbort));
    return {
      childId: started.childId,
      remoteId: started.remoteId,
      result,
      dispose: async () => {
        request.signal?.removeEventListener("abort", onAbort);
        this.cancel(request.parent, started.childId, true);
        const child = this.#children.get(started.childId);
        if (child === undefined) {
          await this.#releasing.get(started.childId);
          return;
        }
        if (!child.published) {
          // The deferred publication has not landed yet; cancel the timer and
          // tear down subprocess/handles deterministically before returning.
          child.releaseRequested = true;
          child.disposedBeforePublish = true;
          void result.catch(() => undefined);
          if (child.cancelPrePublish !== undefined) {
            await child.cancelPrePublish(
              new Error(`agentport: child "${started.childId}" was disposed before publication`),
            );
          }
          return;
        }
        void this.#releaseWhenSettled(child).catch((error: unknown) => {
          this.#warn(`agentport: release for "${child.record.childId}" failed`, error);
        });
      },
    };
  }

  /**
   * Hand `content` to a child that can take it, cold-resuming or evicting an
   * unusable resident first. It rejects rather than resolves when no resident
   * can accept the input, so a delivery that cannot start work never looks
   * accepted.
   */
  async send(
    parent: Agent,
    childId: string,
    content: readonly ContentBlock[],
    delivery: "queue" | "steer" = "queue",
  ): Promise<MessageId> {
    let pending = false;
    try {
      const child = await this.#restoreIfNeeded(parent, childId);
      // Reserve only after restore: a dead resident must be released without
      // treating this caller's own send as an in-flight message.
      this.#pendingSends.set(childId, (this.#pendingSends.get(childId) ?? 0) + 1);
      pending = true;
      await child.ready;
      // Publication awaits, and a dispose may land in that window: fail before
      // this delivery mutates the record of a resident that drops input.
      this.#assertDeliverable(child);
      this.#touch(child);
      const { terminal: _terminal, ...recordWithoutTerminal } = child.record;
      child.record = recordWithoutTerminal;
      child.agent.setTerminalFact(undefined);
      await this.#registry.set(child.record).catch(() => undefined);
      const message = createUserMessage({ content, source: { kind: "user" } });
      // Recording the send awaits too, so this is the last point before the
      // input goes to the agent.
      this.#assertDeliverable(child);
      if (delivery === "steer") child.agent.steer(message);
      else child.agent.followup(message);
      this.#trackSettlement(child);
      return message.id;
    } finally {
      if (pending) {
        const remaining = (this.#pendingSends.get(childId) ?? 1) - 1;
        if (remaining <= 0) this.#pendingSends.delete(childId);
        else this.#pendingSends.set(childId, remaining);
      }
    }
  }

  async wait(
    parent: Agent,
    childId: string,
    timeoutMs: number,
  ): Promise<{
    settled: boolean;
    output: string;
    stopReason?: AgentPortTerminalFact["stopReason"];
    terminal?: AgentPortTerminalFact;
  }> {
    const recorded = this.#registry.get(childId);
    if (
      this.#children.get(childId) === undefined &&
      !this.#pendingSends.has(childId) &&
      !this.#restoring.has(childId) &&
      recorded !== undefined &&
      recorded.parentId === parent.id &&
      recorded.terminal !== undefined
    ) {
      // A released child keeps its terminal fact, so a read-only wait must not
      // pay for a cold resume.
      return {
        settled: true,
        output: recorded.terminal.output,
        stopReason: recorded.terminal.stopReason,
        terminal: recorded.terminal,
      };
    }
    const child = await this.#restoreIfNeeded(parent, childId);
    await child.ready;
    if (timeoutMs <= 0) {
      await child.agent.whenIdle();
      const settledAt = Date.now();
      await this.#refreshTerminal(child);
      await child.stored?.flush().catch(() => undefined);
      this.#settleActivity(child, settledAt);
      // A read-only wait can be the call that materializes a released child
      // whose release was requested while it was resuming; honour it here
      // because no send turn will arrive to do so.
      if (child.releaseRequested === true) await this.#releaseIfIdle(child);
      const terminal = child.record.terminal;
      return {
        settled: true,
        output: terminal?.output ?? lastAssistantText(child.agent.session),
        ...(terminal === undefined ? {} : { stopReason: terminal.stopReason, terminal }),
      };
    }
    const timeout = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => timeout.resolve(false), timeoutMs);
    try {
      let settledAt = 0;
      const settled = await Promise.race([
        child.agent.whenIdle().then(() => {
          settledAt = Date.now();
          return true;
        }),
        timeout.promise,
      ]);
      if (settled) await this.#refreshTerminal(child);
      if (settled) await child.stored?.flush().catch(() => undefined);
      if (settled) this.#settleActivity(child, settledAt);
      if (settled && child.releaseRequested === true) await this.#releaseIfIdle(child);
      const terminal = settled ? child.record.terminal : undefined;
      return {
        settled,
        output: settled ? (terminal?.output ?? lastAssistantText(child.agent.session)) : "",
        ...(terminal === undefined ? {} : { stopReason: terminal.stopReason, terminal }),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  cancel(parent: Agent, childId: string, keepInbox = false): void {
    const child = this.#children.get(childId);
    if (child === undefined) return;
    if (child.record.parentId !== parent.id) return;
    child.agent.cancel({ kind: "parent" }, { keepInbox });
  }

  interrupt(parent: Agent, childId: string): boolean {
    const child = this.#children.get(childId);
    if (child === undefined) {
      const record = this.#registry.get(childId);
      if (record === undefined || record.parentId !== parent.id) {
        throw new Error(`agentport: unknown or inactive child "${childId}"`);
      }
      return false;
    }
    if (child.record.parentId !== parent.id) {
      throw new Error(`agentport: child "${childId}" is not owned by session "${parent.id}"`);
    }
    const interrupted = child.agent.status === "running";
    child.agent.cancel({ kind: "user" });
    return interrupted;
  }

  /**
   * Free a child's resident product process without losing the child. A running
   * child arms the release and settles it when the turn ends; a child whose
   * publication or cold resume is still in flight reports `starting`. The
   * durable record, its session log, and its terminal fact stay, so
   * {@link send} cold-resumes a released child later.
   * @param parent - Calling parent Agent; ownership is enforced.
   * @param childId - Durable child id.
   * @returns Whether a process stopped now, and the release state.
   */
  async release(parent: Agent, childId: string): Promise<AgentPortReleaseResult> {
    const record = this.#registry.get(childId);
    if (record === undefined) return { released: false, state: "native" };
    if (record.parentId !== parent.id) {
      throw new Error(`agentport: child "${childId}" is not owned by session "${parent.id}"`);
    }
    const releasing = this.#releasing.get(childId);
    if (releasing !== undefined) await releasing;
    const child = this.#children.get(childId);
    if (child === undefined) {
      if (this.#restoring.has(childId)) {
        // The cold resume has not registered the child yet; the restore
        // consumes this request and the pending turn's settlement releases it.
        this.#releaseAfterRestore.add(childId);
        return { released: false, state: "starting" };
      }
      return { released: false, state: "released" };
    }
    if (!child.published) {
      child.releaseRequested = true;
      return { released: false, state: "starting" };
    }
    if (
      this.#pendingSends.has(childId) ||
      child.agent.status !== "idle" ||
      child.agent.inbox.hasPending
    ) {
      child.releaseRequested = true;
      return { released: false, state: "running" };
    }
    const released = await this.#release(child);
    return released ? { released: true, state: "released" } : { released: false, state: "running" };
  }

  owns(childId: string): boolean {
    const record = this.#children.get(childId)?.record ?? this.#registry.get(childId);
    return record !== undefined && record.mode !== "one-shot";
  }

  record(childId: string): AgentPortChildRecord | undefined {
    return this.#children.get(childId)?.record ?? this.#registry.get(childId);
  }

  async dispose(parent: Agent, childId: string): Promise<void> {
    const child = this.#authorize(parent, childId);
    if (child.publishTimer !== undefined) {
      clearTimeout(child.publishTimer);
      child.publishTimer = undefined;
    }
    if (!child.published && child.cancelPrePublish !== undefined) {
      child.disposedBeforePublish = true;
      await child.cancelPrePublish(
        new Error(`agentport: child "${childId}" was disposed before publication`),
      );
      return;
    }
    this.#clearIdleTimer(child);
    this.#children.delete(childId);
    const disposing = (async () => {
      let registryError: unknown;
      try {
        await this.#registry.delete(childId);
      } catch (error) {
        registryError = error;
      }
      try {
        await child.agent.dispose();
      } finally {
        await Promise.resolve(child.detachAgent()).catch(() => undefined);
        child.detachSession();
        await child.stored?.close().catch(() => undefined);
      }
      if (registryError !== undefined) throw registryError;
    })();
    this.#releasing.set(childId, disposing);
    try {
      await disposing;
    } finally {
      if (this.#releasing.get(childId) === disposing) this.#releasing.delete(childId);
    }
  }

  async disposeAll(): Promise<void> {
    this.#disposed = true;
    await Promise.allSettled([
      ...this.#starting,
      ...this.#releasing.values(),
      ...this.#restoring.values(),
    ]);
    const children = [...this.#children.values()];
    this.#children.clear();
    for (const child of children) {
      if (child.publishTimer !== undefined) {
        clearTimeout(child.publishTimer);
        child.publishTimer = undefined;
      }
      if (!child.published && child.cancelPrePublish !== undefined) {
        await child.cancelPrePublish(
          new Error(`agentport: service disposed before child "${child.record.childId}" published`),
        );
        continue;
      }
      this.#clearIdleTimer(child);
      await child.agent.dispose().catch(() => undefined);
      await Promise.resolve(child.detachAgent()).catch(() => undefined);
      child.detachSession();
      await child.stored?.close().catch(() => undefined);
    }
    if (this.#releasing.size > 0) {
      await Promise.allSettled(this.#releasing.values());
    }
  }

  #warn(message: string, error: unknown): void {
    this.#ctx.logger?.warn(`${message}: ${error instanceof Error ? error.message : String(error)}`);
  }

  /**
   * Admission clock: a child that the parent may follow up on counts as active
   * until its idle timer fires, at which point only the durable record remains.
   * A release request is a standing request for the child's work, so follow-up
   * activity does not cancel it; it fires when the work next settles.
   */
  #touch(child: LiveChild): void {
    child.lastActivityAt = Date.now();
    this.#clearIdleTimer(child);
  }

  /**
   * Stamp each turn's activity at the moment the turn ends.
   * The settlement tail persists the terminal fact and flushes the store
   * first; stamping after that I/O lets a follow-up the caller sent meanwhile
   * land in the same millisecond, and the LRU scan then breaks the tie by
   * insertion order and evicts the child that was just used.
   * @param child - resident child whose turn ends are observed.
   */
  #watchActivity(child: LiveChild): void {
    // The agent scope owns the subscription, so release and disposal drop it.
    child.agent.ctx.on("agent/status", (payload) => {
      if (payload.status === "idle") this.#settleActivity(child, Date.now());
    });
  }

  /**
   * Record that a turn settled, with the moment the turn ended rather than the
   * moment this bookkeeping ran. The settlement tail persists the terminal fact
   * and flushes the store first, and on a loaded machine that I/O outlives a
   * follow-up the caller already sent to another child: stamping afterwards
   * would make the earlier child look more recently active and invert the LRU
   * order at the next admission.
   * @param child - resident child whose turn settled.
   * @param settledAt - the activity moment; defaults to now for a caller that
   * has no earlier observation of it.
   */
  #settleActivity(child: LiveChild, settledAt: number = Date.now()): void {
    if (this.#children.get(child.record.childId) !== child) return;
    // A message sent while the tail was running is newer than the settlement.
    child.lastActivityAt = Math.max(child.lastActivityAt, settledAt);
    this.#scheduleIdleRelease(child);
  }

  #clearIdleTimer(child: LiveChild): void {
    if (child.idleTimer === undefined) return;
    clearTimeout(child.idleTimer);
    child.idleTimer = undefined;
  }

  #scheduleIdleRelease(child: LiveChild): void {
    if (this.#idleTimeoutMs <= 0) return;
    this.#clearIdleTimer(child);
    const timer = setTimeout(() => {
      child.idleTimer = undefined;
      void this.#releaseIfIdle(child).catch((error: unknown) => {
        this.#warn(`agentport: idle release for "${child.record.childId}" failed`, error);
      });
    }, this.#idleTimeoutMs);
    timer.unref?.();
    child.idleTimer = timer;
  }

  /**
   * Re-arm release tracking for a follow-up turn. The first-turn handler set up
   * by {@link publish} only covers the initial settlement.
   */
  #trackSettlement(child: LiveChild): void {
    void child.agent
      .whenIdle()
      .catch(() => undefined)
      .then(async () => {
        // Capture the activity moment here, before the tail's persistence I/O.
        const settledAt = Date.now();
        await this.#afterSettlement(child, settledAt);
      })
      .catch((error: unknown) => {
        this.#warn(`agentport: settlement tracking for "${child.record.childId}" failed`, error);
      });
  }

  /**
   * Shared settlement tail for every turn: persist the terminal fact, arm the
   * idle timer, and honour a release the caller requested while the turn ran.
   * @param child - resident child whose turn settled.
   * @param settledAt - the moment the turn ended, stamped by the caller before
   * this tail's persistence I/O.
   */
  async #afterSettlement(child: LiveChild, settledAt: number): Promise<void> {
    if (this.#children.get(child.record.childId) !== child) return;
    const remoteId = child.agent.remote.remoteId;
    if (remoteId !== child.record.remoteId) {
      child.record = { ...child.record, remoteId };
    }
    await this.#refreshTerminal(child);
    await child.stored?.flush().catch(() => undefined);
    if (this.#children.get(child.record.childId) !== child) return;
    // A crashed product process cannot serve a follow-up. Release the resident
    // tombstone after its failed turn settles so the next send cold-resumes.
    if (child.agent.adapter.isAlive?.(child.agent.remote) === false) {
      await this.#releaseIfIdle(child);
      return;
    }
    this.#settleActivity(child, settledAt);
    if (child.releaseRequested === true) {
      await this.#releaseIfIdle(child);
    }
  }

  async #releaseWhenSettled(child: LiveChild): Promise<void> {
    if (this.#children.get(child.record.childId) !== child) return;
    await child.agent.whenIdle().catch(() => undefined);
    await this.#releaseIfIdle(child);
  }

  async #releaseIfIdle(child: LiveChild): Promise<boolean> {
    if (this.#children.get(child.record.childId) !== child) return false;
    return await this.#release(child);
  }

  /** LRU admission: evict the longest-idle resident child before rejecting. */
  async #evictIdleChild(adapterId: string, allowOtherAdapters: boolean): Promise<boolean> {
    let preferred: LiveChild | undefined;
    let fallback: LiveChild | undefined;
    for (const child of this.#children.values()) {
      if (!child.published) continue;
      if (this.#pendingSends.has(child.record.childId)) continue;
      if (child.agent.status !== "idle" || child.agent.inbox.hasPending) continue;
      if (child.record.adapter === adapterId) {
        if (preferred === undefined || child.lastActivityAt < preferred.lastActivityAt) {
          preferred = child;
        }
      } else if (allowOtherAdapters) {
        if (fallback === undefined || child.lastActivityAt < fallback.lastActivityAt) {
          fallback = child;
        }
      }
    }
    const candidate = preferred ?? fallback;
    if (candidate === undefined) return false;
    return await this.#release(candidate);
  }

  /** Resident processes plus slots reserved by starts and cold resumes. */
  #residentCount(): number {
    return this.#children.size + this.#reservations.size;
  }

  /** Resident processes and reserved slots belonging to one adapter. */
  #adapterResidentCount(adapterId: string): number {
    let count = 0;
    for (const child of this.#children.values()) {
      if (child.record.adapter === adapterId) count += 1;
    }
    for (const reserved of this.#reservations.values()) {
      if (reserved === adapterId) count += 1;
    }
    return count;
  }

  /** Configured per-adapter ceiling; the global ceiling still applies. */
  #adapterLimit(adapterId: string): number {
    return this.#adapterLimits.get(adapterId) ?? Number.POSITIVE_INFINITY;
  }

  #hasCapacity(adapterId: string): boolean {
    return (
      this.#residentCount() < this.#maxConcurrent &&
      this.#adapterResidentCount(adapterId) < this.#adapterLimit(adapterId)
    );
  }

  /**
   * Serialize admission and reserve one slot for the adapter. Starting a
   * product process awaits I/O, so the slot must be held before the child
   * exists; otherwise two concurrent starts both observe the same free slot.
   * @param adapterId - adapter whose per-adapter ceiling also applies.
   */
  async #admit(adapterId: string): Promise<number> {
    const previous = this.#admission;
    const gate = Promise.withResolvers<void>();
    this.#admission = gate.promise;
    await previous;
    try {
      if (!(await this.#ensureCapacity(adapterId))) throw this.#capacityError(adapterId);
      const reservation = ++this.#nextReservation;
      this.#reservations.set(reservation, adapterId);
      return reservation;
    } finally {
      gate.resolve();
    }
  }

  /** Drop one admission slot; safe to call twice and after registration. */
  #releaseReservation(reservation: number): void {
    this.#reservations.delete(reservation);
  }

  /** Free one slot per attempt; a candidate may turn busy between scan and release. */
  async #ensureCapacity(adapterId: string): Promise<boolean> {
    for (let attempt = 0; attempt <= this.#children.size; attempt += 1) {
      if (this.#hasCapacity(adapterId)) return true;
      // A full adapter ceiling can only be relieved by freeing one of its own
      // children; the global ceiling may evict any idle resident.
      const adapterFull = this.#adapterResidentCount(adapterId) >= this.#adapterLimit(adapterId);
      const globalFull = this.#residentCount() >= this.#maxConcurrent;
      if (!(await this.#evictIdleChild(adapterId, globalFull && !adapterFull))) break;
    }
    return this.#hasCapacity(adapterId);
  }

  /**
   * A capacity failure names every resident, because "limit reached" alone
   * leaves the caller unable to tell which child holds the slot or how to free
   * it without hunting through a long session. Both the per-adapter and global
   * ceilings are reported with the adapter that was refused.
   */
  #capacityError(adapterId: string): AgentPortError {
    const residents = [...this.#children.values()];
    const starting = this.#reservations.size;
    const adapterResidents = this.#adapterResidentCount(adapterId);
    const adapterLimit = this.#adapterLimit(adapterId);
    const adapterCeiling = Number.isFinite(adapterLimit)
      ? `${adapterResidents} of ${adapterLimit}`
      : `${adapterResidents} of unbounded`;
    const globalResidents = this.#residentCount();
    const globalFull = globalResidents >= this.#maxConcurrent;
    const headline = globalFull
      ? `agentport: concurrency limit reached (${this.#maxConcurrent} live children)`
      : `agentport: concurrency limit reached for adapter "${adapterId}" (${adapterResidents} of ${adapterLimit} live children)`;
    const residentDetails = residents.map((child) => {
      const status = child.published ? child.agent.status : "starting";
      const idleMs = Math.max(0, Date.now() - child.lastActivityAt);
      return {
        childId: child.record.childId,
        status,
        idleMs,
        label: child.record.label,
        adapter: child.record.adapter,
      };
    });
    const lines =
      residentDetails.length === 0
        ? ["  (no resident children)"]
        : residentDetails.map(
            (child) =>
              `  - childId=${child.childId} status=${child.status} idleMs=${child.idleMs} label="${child.label}" adapter=${child.adapter}`,
          );
    const hint = this.#capacityHint().trim();
    return new AgentPortError(
      "AGENTPORT_CAPACITY",
      [
        headline,
        `adapter "${adapterId}" capacity: ${adapterCeiling} live children; global capacity: ${globalResidents} of ${this.#maxConcurrent}`,
        `resident children (${residents.length} of ${this.#maxConcurrent}${starting === 0 ? "" : `, ${starting} starting`}):`,
        ...lines,
        "interrupt a running child and retry; an idle child is released by its activation, the idle timeout, or the next admission's LRU eviction. A released child keeps its transcript and terminal fact and cold-resumes on its next message.",
        ...(hint === "" ? [] : [hint]),
      ].join("\n"),
      {
        stage: "admission",
        adapter: adapterId,
        details: {
          adapter: adapterId,
          adapterLimit: Number.isFinite(adapterLimit) ? adapterLimit : null,
          adapterResidents,
          globalLimit: this.#maxConcurrent,
          globalResidents,
          residents: residentDetails,
        },
      },
    );
  }

  /**
   * Stop the resident product process and detach the agent while keeping the
   * registry record (and its terminal fact). A later send cold-resumes it.
   */
  async #release(child: LiveChild): Promise<boolean> {
    const childId = child.record.childId;
    if (this.#children.get(childId) !== child) return false;
    if (!child.published || this.#pendingSends.has(childId)) return false;
    if (child.agent.status !== "idle" || child.agent.inbox.hasPending) return false;
    this.#clearIdleTimer(child);
    // Persist the closing turn before the process goes away; the idle handler
    // and this release may race, and a released child must keep its terminal.
    await this.#refreshTerminal(child).catch(() => undefined);
    await child.stored?.flush().catch(() => undefined);
    if (this.#children.get(childId) !== child) return false;
    if (!child.published || this.#pendingSends.has(childId)) return false;
    if (child.agent.status !== "idle" || child.agent.inbox.hasPending) return false;
    this.#children.delete(childId);
    const releasing = (async () => {
      await child.agent.dispose().catch((error: unknown) => {
        this.#ctx.logger?.warn(
          `agentport: failed to stop released child "${childId}": ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      await Promise.resolve(child.detachAgent()).catch(() => undefined);
      child.detachSession();
      await child.stored?.close().catch(() => undefined);
    })();
    this.#releasing.set(childId, releasing);
    try {
      await releasing;
    } finally {
      if (this.#releasing.get(childId) === releasing) this.#releasing.delete(childId);
    }
    return true;
  }

  async #restoreIfNeeded(parent: Agent, childId: string): Promise<LiveChild> {
    const releasing = this.#releasing.get(childId);
    if (releasing !== undefined) await releasing;
    const live = this.#children.get(childId);
    if (live !== undefined) {
      if (live.record.parentId !== parent.id) {
        throw new Error(`agentport: child "${childId}" is not owned by session "${parent.id}"`);
      }
      // A disposed resident is as unusable as a dead one: its agent drops input
      // instead of starting a turn. Evicting it here makes the delivery a cold
      // resume (a fresh resident, or an adapter error the caller sees) instead
      // of an accepted message nothing ever reads.
      if (live.agent.disposed || live.agent.adapter.isAlive?.(live.agent.remote) === false) {
        const released = await this.#releaseIfIdle(live);
        if (!released) {
          // A concurrent settlement release may already have won the race.
          // Wait for it before deciding whether this child is still usable.
          const pendingRelease = this.#releasing.get(childId);
          if (pendingRelease !== undefined) await pendingRelease;
          if (this.#children.get(childId) === live) {
            // Reporting success for a resident that still cannot be evicted
            // would discard the message silently, which is the failure this
            // check exists to remove.
            if (live.agent.disposed) {
              throw new Error(`agentport: child "${childId}" is disposed and cannot be evicted`);
            }
            return live;
          }
        }
      } else {
        return live;
      }
    }
    const inFlight = this.#restoring.get(childId);
    if (inFlight !== undefined) {
      const restored = await inFlight;
      if (restored.record.parentId !== parent.id) {
        throw new Error(`agentport: child "${childId}" is not owned by session "${parent.id}"`);
      }
      return restored;
    }
    const restoring = this.#restore(parent, childId);
    this.#restoring.set(childId, restoring);
    try {
      return await restoring;
    } finally {
      if (this.#restoring.get(childId) === restoring) this.#restoring.delete(childId);
    }
  }

  async #restore(parent: Agent, childId: string): Promise<LiveChild> {
    if (this.#disposed) throw new Error("agentport: service is disposed");
    const live = this.#children.get(childId);
    if (live !== undefined) return live;
    const record = this.#registry.get(childId);
    if (record === undefined || record.parentId !== parent.id) {
      throw new Error(`agentport: unknown or inactive child "${childId}"`);
    }
    const adapter = this.#adapters.get(record.adapter);
    if (adapter === undefined) {
      const available = [...this.#adapters.keys(), "dsh"];
      throw new Error(
        `agentport/adapter-unavailable: adapter "${record.adapter}" is not available (available: ${available.join(", ")})`,
      );
    }
    if (adapter.resume === undefined) {
      throw new Error(`agentport: adapter "${record.adapter}" cannot resume`);
    }
    // A cold resume starts a product process too, so it reserves the same slot
    // as a fresh start until the restored child is registered.
    let reservation: number | undefined;
    try {
      const admitted = await this.#admit(record.adapter);
      reservation = admitted;
      const stored = await this.#ctx.sessionPersistence.open(SessionId(childId), "write");
      const read = await stored.read(0);
      const events: SessionEvent[] = [...read.events];
      const session = this.#ctx.sessions.prepare(SessionId(childId), {
        eventState: read.eventState,
        seed: events,
        meta: stored.header,
        inheritedEventCount: stored.inheritedEventCount,
      });
      const baseRuntime = this.#runtimeFor(record.adapter, record.harness);
      const runtime: ProviderRuntimeOptions = {
        ...baseRuntime,
        ...(record.model === undefined ? {} : { model: record.model }),
        ...(record.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: record.reasoningEffort }),
        ...record.runtime,
      };
      const remote = await adapter
        .resume(runtime, record.remoteId, record.cwd)
        .catch(async (error: unknown) => {
          await stored.close().catch(() => undefined);
          throw error;
        });
      if (this.#disposed) {
        await adapter.dispose(remote).catch(() => undefined);
        await stored.close().catch(() => undefined);
        throw new Error("agentport: service is disposed");
      }
      const agent = new BridgeAgent(
        this.#ctx,
        session,
        adapter,
        remote,
        runtime,
        this.#turnWatchdogMs,
      );
      const detachSession = agent.ctx.sessions.enter(session);
      let detachAgent: () => Promise<void> | void;
      try {
        agent.ctx.sessions.announce(session);
        detachAgent = this.#ctx.agents.register(agent);
      } catch (error) {
        await agent.dispose().catch(() => undefined);
        await stored.close().catch(() => undefined);
        detachSession();
        throw error;
      }
      const restoredRecord: AgentPortChildRecord =
        remote.remoteId === record.remoteId ? record : { ...record, remoteId: remote.remoteId };
      if (restoredRecord !== record)
        await this.#registry.set(restoredRecord).catch(() => undefined);
      const restored: LiveChild = {
        agent,
        record: restoredRecord,
        detachAgent,
        detachSession,
        stored,
        ready: Promise.resolve(),
        published: true,
        lastActivityAt: Date.now(),
      };
      agent.setTerminalFact(restoredRecord.terminal);
      this.#children.set(childId, restored);
      this.#releaseReservation(admitted);
      this.#watchActivity(restored);
      this.#scheduleIdleRelease(restored);
      if (this.#releaseAfterRestore.delete(childId)) {
        // Release was requested while the product session was still resuming;
        // honour it when the pending turn settles.
        restored.releaseRequested = true;
      }
      return restored;
    } catch (error) {
      this.#releaseAfterRestore.delete(childId);
      throw error;
    } finally {
      if (reservation !== undefined) this.#releaseReservation(reservation);
    }
  }

  async #refreshTerminal(child: LiveChild): Promise<void> {
    const events = child.agent.session.snapshotEvents();
    let lastEnd: (typeof events)[number] | undefined;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index].type === "turn/end") {
        lastEnd = events[index];
        break;
      }
    }
    if (lastEnd === undefined || lastEnd.type !== "turn/end") return;
    const stopReason = lastTurnStopReason(child.agent.session);
    const lastAssistant = events.findLast(
      (event) => event.type === "assistant/message" && event.data.turn === lastEnd.data.turn,
    );
    const output =
      lastAssistant?.type === "assistant/message"
        ? textBlocksText(lastAssistant.data.message.content)
        : "";
    const usage =
      lastAssistant?.type === "assistant/message" ? lastAssistant.data.usage : undefined;
    const failure =
      stopReason === "completed" && output.trim() !== ""
        ? undefined
        : { message: failureMessage(stopReason, lastEnd.data.reason) };
    const fact: AgentPortTerminalFact = {
      childId: child.record.childId,
      sessionId: child.record.remoteId,
      outcome: failure === undefined ? "success" : "failure",
      stopReason,
      output,
      ...(failure === undefined ? {} : { failure }),
      turn: lastEnd.data.turn,
      ...(usage === undefined ? {} : { usage }),
      wallClockMs: Math.max(0, Date.now() - child.record.createdAt),
    };
    if (this.#children.get(child.record.childId) !== child) return;
    child.record = { ...child.record, terminal: fact };
    child.agent.setTerminalFact(fact);
    await this.#registry.set(child.record).catch(() => undefined);
  }

  #authorize(parent: Agent, childId: string): LiveChild {
    const child = this.#children.get(childId);
    if (child === undefined) {
      throw new Error(`agentport: unknown or inactive child "${childId}"`);
    }
    if (child.record.parentId !== parent.id) {
      throw new Error(`agentport: child "${childId}" is not owned by session "${parent.id}"`);
    }
    return child;
  }

  /**
   * Refuse a delivery to a resident whose agent was disposed: the input would
   * be dropped and `send` would report a message nothing ever reads. `send`
   * checks on both sides of the awaits that make up a delivery, so a dispose
   * landing in either window rejects instead of vanishing. The resident stays
   * in `#children` for the next attempt to evict and cold-resume.
   */
  #assertDeliverable(child: LiveChild): void {
    if (child.agent.disposed) {
      throw new Error(
        `agentport: child "${child.record.childId}" was disposed before this delivery`,
      );
    }
  }

  #createChildSession(parent: Agent, cwd: string): Session {
    const childId = SessionId(randomUUID());
    const depth = (parent.session.header.delegationDepth ?? 0) + 1;
    const session = this.#ctx.sessions.prepare(childId, {
      meta: {
        cwd,
        parentSession: parent.session.id,
        origin: "subagent",
        delegationDepth: depth,
      },
    });
    return session;
  }

  appendCatalog(parent: Agent, childId: string, label: string): void {
    const child = this.#children.get(childId);
    if (child === undefined || child.record.parentId !== parent.id) {
      throw new Error(`agentport: unknown child "${childId}"`);
    }
    // AgentPort external children own a real DSH Session, so the catalog must
    // mark them continuable. The AgentPort source/adapter distinction stays in
    // the registry and the list bridge; mode external would make the native UI
    // deliberately non-navigable.
    this.#appendCatalog(parent.session, child.agent.session, label, "continuable");
  }

  #appendCatalog(
    parent: Session,
    child: Session,
    label: string,
    mode: "one-shot" | "continuable" | "external",
  ): void {
    if (mode === "external") {
      parent.append("subagent/catalog", {
        version: 2,
        childId: child.id,
        childCreatedAt: child.header.createdAt,
        mode,
        label,
      });
      return;
    }
    parent.append("subagent/catalog", {
      version: 1,
      childId: child.id,
      childCreatedAt: child.header.createdAt,
      mode,
      label,
    });
  }
}

function textBlocksText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function failureMessage(
  stopReason: AgentPortTerminalFact["stopReason"],
  reason: Extract<SessionEvent, { type: "turn/end" }>["data"]["reason"],
): string {
  if (stopReason === "error" && reason.kind === "error") return reason.error.message;
  if (stopReason === "completed") return "child produced no closing text";
  if (stopReason === "aborted") {
    if (reason.kind === "aborted") {
      const cause = reason.reason;
      return cause.kind === "hook" && cause.reason !== ""
        ? `child was interrupted: hook: ${cause.reason}`
        : `child was interrupted: ${cause.kind}`;
    }
    return "child was interrupted";
  }
  if (stopReason === "max-tokens") return "child reached its token ceiling";
  if (stopReason === "refusal") return "child declined the task";
  return `child ended with ${stopReason}`;
}

function lastTurnStopReason(
  session: Session,
): "completed" | "aborted" | "error" | "max-tokens" | "refusal" {
  const events = session.snapshotEvents();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type !== "turn/end") continue;
    switch (event.data.reason.kind) {
      case "completed":
        return "completed";
      case "aborted":
        return "aborted";
      case "max-tokens":
        return "max-tokens";
      case "blocked":
        return "refusal";
      default:
        return "error";
    }
  }
  return "error";
}

function resolveCwd(value: string | undefined, name: string): string {
  if (value === undefined || value.trim() === "") {
    throw new Error(
      `${name}: no working directory — delegate from a parent session with a cwd or configure one`,
    );
  }
  const resolved = isAbsolute(value) ? value : resolve(value);
  return resolved;
}

function runtimeSnapshot(runtime: ProviderRuntimeOptions): AgentPortRuntimeSnapshot {
  return {
    ...(runtime.appendSystemPrompt === undefined
      ? {}
      : { appendSystemPrompt: runtime.appendSystemPrompt }),
    ...(runtime.model === undefined ? {} : { model: runtime.model }),
    ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
  };
}
