import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { createUserMessage, type ContentBlock, type MessageId } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-session";
import { DEFAULT_TURN_WATCHDOG_MS } from "./config.ts";
import { AgentPortRegistry } from "./registry.ts";
import { ResidentAdmissionPool } from "./service-admission.ts";
import {
  disposeAllLiveChildren,
  disposeLiveChild,
  ensureRestoredChild,
  refreshChildTerminal,
  releaseLiveChild,
} from "./service-restore.ts";
import { startLiveChild, startManagedChild } from "./service-start.ts";
import {
  appendSubagentCatalog,
  type AgentPortLifecycleOptions,
  type AgentPortManagedStartResult,
  type AgentPortReleaseResult,
  type AgentPortServiceHost,
  type AgentPortStartRequest,
  type AgentPortStartResult,
  type LiveChild,
} from "./service-types.ts";
import { lastAssistantText } from "./session-summary.ts";
import type {
  AgentPortChildRecord,
  AgentPortTerminalFact,
  ExternalAdapter,
  ProviderRuntimeOptions,
} from "./types.ts";

export type {
  AgentPortLifecycleOptions,
  AgentPortReleaseResult,
  AgentPortStartRequest,
  AgentPortStartResult,
} from "./service-types.ts";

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
  readonly #idleTimeoutMs: number;
  /** Turn-level deadline handed to every child agent; non-positive disables it. */
  readonly #turnWatchdogMs: number;
  readonly #admission: ResidentAdmissionPool;
  /** In-flight releases; a resume must not touch the product session first. */
  readonly #releasing = new Map<string, Promise<void>>();
  /** In-flight starts, awaited by disposeAll() so teardown leaves no orphans. */
  readonly #starting = new Set<Promise<unknown>>();
  /** In-flight cold resumes, so concurrent send/wait share one product start. */
  readonly #restoring = new Map<string, Promise<LiveChild>>();
  /** Per-child count of sends that have not cleared the previous terminal yet. */
  readonly #pendingSends = new Map<string, number>();
  /** Release requests that arrived while a cold resume was in flight. */
  readonly #releaseAfterRestore = new Set<string>();
  readonly #host: AgentPortServiceHost;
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
    this.#adapters = adapters;
    this.#runtimeFor = runtimeFor;
    this.#registry = registry;
    this.#idleTimeoutMs = lifecycle.idleTimeoutMs ?? 600_000;
    this.#turnWatchdogMs = lifecycle.turnWatchdogMs ?? DEFAULT_TURN_WATCHDOG_MS;
    this.#admission = new ResidentAdmissionPool(
      maxConcurrent,
      lifecycle.adapterLimits ?? new Map(),
      lifecycle.capacityHint ?? (() => ""),
    );
    this.#host = {
      ctx: this.#ctx,
      registry: this.#registry,
      children: this.#children,
      adapters: this.#adapters,
      runtimeFor: this.#runtimeFor,
      turnWatchdogMs: this.#turnWatchdogMs,
      starting: this.#starting,
      releasing: this.#releasing,
      restoring: this.#restoring,
      pendingSends: this.#pendingSends,
      releaseAfterRestore: this.#releaseAfterRestore,
      isDisposed: () => this.#disposed,
      warn: (message, error) => this.#warn(message, error),
      admit: (adapterId) =>
        this.#admission.admit(adapterId, this.#children, this.#pendingSends, (child) =>
          releaseLiveChild(this.#host, child),
        ),
      releaseReservation: (reservation) => this.#admission.releaseReservation(reservation),
      clearIdleTimer: (child) => this.#clearIdleTimer(child),
      watchActivity: (child) => this.#watchActivity(child),
      scheduleIdleRelease: (child) => this.#scheduleIdleRelease(child),
      afterSettlement: (child, settledAt) => this.#afterSettlement(child, settledAt),
      releaseWhenSettled: (child) => this.#releaseWhenSettled(child),
      releaseIfIdle: (child) => this.#releaseIfIdle(child),
      refreshTerminal: (child) => refreshChildTerminal(this.#host, child),
      start: (request) => this.start(request),
      cancel: (parent, childId, keepInbox) => this.cancel(parent, childId, keepInbox),
    };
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
      const reservation = await this.#host.admit(request.adapter.id);
      try {
        if (this.#disposed) throw new Error("agentport: service is disposed");
        return await startLiveChild(this.#host, request, reservation);
      } finally {
        this.#admission.releaseReservation(reservation);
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
   * Start an external child for a host-managed activation. The activation
   * result covers the first turn; disposing the run stops the resident product
   * process once that turn settles while preserving the durable child (session
   * log and registry record) for a later AgentPort follow-up.
   */
  async startManaged(request: AgentPortStartRequest): Promise<AgentPortManagedStartResult> {
    return await startManagedChild(this.#host, request);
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
      const child = await ensureRestoredChild(this.#host, parent, childId);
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
    const child = await ensureRestoredChild(this.#host, parent, childId);
    await child.ready;
    if (timeoutMs <= 0) {
      await child.agent.whenIdle();
      const settledAt = Date.now();
      await refreshChildTerminal(this.#host, child);
      await this.#ctx.sessions.flush?.(child.agent.session).catch(() => undefined);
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
      if (settled) await refreshChildTerminal(this.#host, child);
      if (settled) await this.#ctx.sessions.flush?.(child.agent.session).catch(() => undefined);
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
    const released = await releaseLiveChild(this.#host, child);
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
    await disposeLiveChild(this.#host, child, childId);
  }

  async disposeAll(): Promise<void> {
    this.#disposed = true;
    await disposeAllLiveChildren(this.#host);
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
    appendSubagentCatalog(parent.session, child.agent.session, label, "continuable");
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

  #watchActivity(child: LiveChild): void {
    // The agent scope owns the subscription, so release and disposal drop it.
    child.agent.ctx.on("agent/status", (payload) => {
      if (payload.status === "idle") this.#settleActivity(child, Date.now());
    });
  }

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
   * by `startLiveChild` only covers the initial settlement.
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

  async #afterSettlement(child: LiveChild, settledAt: number): Promise<void> {
    if (this.#children.get(child.record.childId) !== child) return;
    const remoteId = child.agent.remote.remoteId;
    if (remoteId !== child.record.remoteId) {
      child.record = { ...child.record, remoteId };
    }
    await refreshChildTerminal(this.#host, child);
    await this.#ctx.sessions.flush?.(child.agent.session).catch(() => undefined);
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
    return await releaseLiveChild(this.#host, child);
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

  #assertDeliverable(child: LiveChild): void {
    if (child.agent.disposed) {
      throw new Error(
        `agentport: child "${child.record.childId}" was disposed before this delivery`,
      );
    }
  }
}
