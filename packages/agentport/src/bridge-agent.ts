import type { Context } from "@deepseek-ai/cordis";
import type {
  Agent,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  InboxTarget,
} from "@deepseek-ai/dsh-agent";
import { agentEvents, type AgentEventDispatch } from "@deepseek-ai/dsh-agent";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { createScope, type Scope } from "@deepseek-ai/dsh-scope";
import type { AgentCancelCause, Session, UserMessage } from "@deepseek-ai/dsh-session";
import { appendPluginRecord } from "@deepseek-ai/dsh-session-store";
import { AssistantStreamBridge } from "./assistant-stream.ts";
import { DEFAULT_TURN_WATCHDOG_MS } from "./config.ts";
import { AgentPortInbox } from "./inbox.ts";
import {
  snapshotLiveProgress,
  TurnReducer,
  type ActivityKind,
  type MutableLiveProgress,
} from "./turn-reducer.ts";
import {
  armTurnWatchdog,
  TURN_WATCHDOG_EXPIRED,
  turnWatchdogFailure,
  watchdogIterator,
  type TurnWatchdog,
} from "./turn-watchdog.ts";
import type {
  AgentPortLiveProgress,
  AgentPortTerminalFact,
  ExternalAdapter,
  ExternalSession,
  ProviderRuntimeOptions,
} from "./types.ts";

interface ActiveTurn {
  readonly turn: number;
  step: number;
  stepOpen: boolean;
  turnOpen: boolean;
  /** Wall time of this turn's last activity record; reset per turn. */
  activityAt: number;
}

interface Maintenance {
  readonly controller: AbortController;
  wakeRequested: boolean;
}

interface Driver {
  readonly controller: AbortController;
  wakeRequested: boolean;
}

/**
 * Minimum interval between durable activity records. KAGARI folds the last
 * session event time into its idle clock, so one bounded record is enough to
 * keep a live long-running turn from looking stalled.
 */
const ACTIVITY_INTERVAL_MS = 10_000;

/**
 * DSH-native Agent backed by an external product runtime. The session log is
 * the durable transcript; the adapter supplies the product's live events.
 */
export class BridgeAgent implements Agent {
  readonly id: Session["id"];
  readonly options: AgentOptions;
  readonly session: Session;
  readonly inbox: AgentPortInbox;
  readonly ctx: Context;
  readonly model: Agent["model"];

  #adapter: ExternalAdapter;
  #remote: ExternalSession;
  #runtime: ProviderRuntimeOptions;
  #scope: Scope;
  #dispatch: AgentEventDispatch;
  #status: AgentStatus = "idle";
  #lastTurn = 0;
  #streamAttempt = 0;
  #streamRevision = 0;
  #activity: Promise<void> = Promise.resolve();
  #lastActivityAt: number | undefined;
  #lastActivityKind: ActivityKind | undefined;
  #liveProgress: MutableLiveProgress | undefined;
  #active: AbortController | undefined;
  #maintenance: Maintenance | undefined;
  #driver: Driver | undefined;
  #terminal: AgentPortTerminalFact | undefined;
  /** Turn-level deadline in ms; a non-positive value disables it. */
  #turnWatchdogMs: number;
  /** Deadline of the open turn, so `dispose` can disarm a turn it abandons. */
  #turnWatchdog: TurnWatchdog | undefined;
  #disposed = false;

  constructor(
    base: Context,
    session: Session,
    adapter: ExternalAdapter,
    remote: ExternalSession,
    runtime: ProviderRuntimeOptions,
    turnWatchdogMs: number = DEFAULT_TURN_WATCHDOG_MS,
  ) {
    this.id = session.id;
    this.session = session;
    this.#adapter = adapter;
    this.#remote = remote;
    this.#runtime = runtime;
    this.#turnWatchdogMs = turnWatchdogMs;
    this.options = { provider: "agentport", model: runtime.model ?? adapter.id };
    this.model = {
      current: () => {
        const { provider, model, reasoningEffort } = this.options;
        return provider !== undefined && model !== undefined
          ? {
              provider,
              model,
              ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            }
          : undefined;
      },
      select: (selection) => {
        this.options.provider = selection.provider;
        this.options.model = selection.model;
        this.options.reasoningEffort = selection.reasoningEffort;
        this.session.append("model/selection", selection);
      },
    };
    this.#scope = createScope(base, this);
    this.ctx = this.#scope.ctx.extend({ agent: this });
    this.#dispatch = agentEvents(this.ctx, this);
    this.inbox = new AgentPortInbox(this.session, this.#dispatch);
    this.#lastTurn =
      session.snapshotEvents().findLast((event) => event.type === "turn/start")?.data.turn ?? 0;
  }

  get status(): AgentStatus {
    return this.#status;
  }

  get remote(): ExternalSession {
    return this.#remote;
  }

  get adapter(): ExternalAdapter {
    return this.#adapter;
  }

  /**
   * Whether {@link dispose} has already run. A disposed agent still answers
   * reads, but input handed to it is dropped instead of starting a turn, so a
   * caller routing a delivery by resident identity must treat it as unusable
   * rather than live.
   */
  get disposed(): boolean {
    return this.#disposed;
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    if (this.#disposed) return;
    // Waking input cannot join an aborted activity, so it starts the next turn.
    const wakingAfterAbort =
      wakeup &&
      ((this.#active?.signal.aborted ?? false) ||
        (this.#maintenance?.controller.signal.aborted ?? false) ||
        (this.#driver?.controller.signal.aborted ?? false));
    const resolvedTarget = wakingAfterAbort ? "next-turn" : target;
    this.inbox.append(resolvedTarget, message);
    if (wakeup) this.#wake(wakingAfterAbort);
  }

  wake(): void {
    if (this.#disposed || !this.inbox.hasPending) return;
    const wakingAfterAbort =
      (this.#active?.signal.aborted ?? false) ||
      (this.#maintenance?.controller.signal.aborted ?? false) ||
      (this.#driver?.controller.signal.aborted ?? false);
    this.#wake(wakingAfterAbort);
  }

  followup(message: UserMessage): void {
    this.send(message, "next-turn", true);
  }

  steer(message: UserMessage): void {
    this.send(message, "next-step", true);
  }

  inject(message: UserMessage): void {
    this.send(message, "next-step", false);
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    if (this.#disposed) return;
    try {
      if (!options.keepInbox) this.inbox.clear();
    } finally {
      if (this.#maintenance !== undefined) {
        if (!options.keepInbox) this.#maintenance.wakeRequested = false;
        this.#maintenance.controller.abort(cause);
      }
      if (this.#driver !== undefined && !options.keepInbox) {
        this.#driver.wakeRequested = false;
      }
      this.#driver?.controller.abort(cause);
      this.#active?.abort(cause);
    }
  }

  /**
   * Wall time of the newest activity the product has streamed to this agent, or
   * `undefined` before the first one. It is stamped on every streamed event
   * rather than once per {@link ACTIVITY_INTERVAL_MS}, so it is fresher than the
   * durable `plugin:agentport/activity` record.
   *
   * It is a high-water mark over this **Agent instance's** lifetime: a released
   * and readmitted child gets a new `BridgeAgent` and starts from `undefined`
   * again. A new turn does not clear it, which has two consequences. It survives
   * turn boundaries, so it is the newest sign of work and *not* evidence that a
   * turn is open — a reader that needs "is it running now" must combine it with
   * the turn-level `status`. And a child that just started a turn is reported
   * from its last sign of work instead of from a session log the service flushes
   * only at settlement.
   */
  lastActivityAt(): number | undefined {
    return this.#lastActivityAt;
  }

  /**
   * Kind of that newest activity, or `undefined` before the first one. Stamped
   * together with {@link lastActivityAt} and outliving a turn the same way; the
   * two are never set independently.
   */
  lastActivityKind(): ActivityKind | undefined {
    return this.#lastActivityKind;
  }

  /**
   * Snapshot of in-flight progress for the currently open turn, or `undefined`
   * when idle. Lets parents and watchdogs inspect live phase, counters, tool
   * timeline, and recent output before turn settlement flushes the session log.
   */
  liveProgress(): AgentPortLiveProgress | undefined {
    return this.#liveProgress === undefined ? undefined : snapshotLiveProgress(this.#liveProgress);
  }

  terminalFact(): AgentPortTerminalFact | undefined {
    return this.#terminal;
  }

  setTerminalFact(fact: AgentPortTerminalFact | undefined): void {
    this.#terminal = fact;
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>;
    do {
      await (activity = this.#activity);
    } while (activity !== this.#activity);
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#disposed) throw new Error("agentport: agent is disposed");
    if (
      this.#active !== undefined ||
      this.#maintenance !== undefined ||
      this.#driver !== undefined
    ) {
      throw new Error(`agent "${this.id}" already has active work`);
    }
    const maintenance: Maintenance = {
      controller: new AbortController(),
      wakeRequested: false,
    };
    this.#maintenance = maintenance;
    const done = Promise.withResolvers<void>();
    this.#activity = done.promise;
    return (async () => {
      try {
        return await task(maintenance.controller.signal);
      } finally {
        this.#maintenance = undefined;
        this.#setStatus("idle");
        done.resolve();
        const reason = maintenance.controller.signal.reason as { kind?: string } | undefined;
        if (reason?.kind !== "disposed" && maintenance.wakeRequested && this.inbox.hasPending) {
          this.#wake();
        }
      }
    })();
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    // A disposed agent must not append `step/end` or `turn/end` afterwards, so
    // its abandoned turn loses its deadline instead of firing into a closed
    // session.
    this.#turnWatchdog?.disarm();
    this.#turnWatchdog = undefined;
    this.#maintenance?.controller.abort({ kind: "disposed" });
    this.#driver?.controller.abort({ kind: "disposed" });
    this.#active?.abort({ kind: "disposed" });
    this.#active = undefined;
    this.#setStatus("idle");
    await this.#adapter.dispose(this.#remote).catch(() => undefined);
    await this.#scope.dispose();
  }

  #wake(wakeAfterAbort = false): void {
    if (this.#disposed) return;
    if (this.#maintenance !== undefined) {
      const aborted = this.#maintenance.controller.signal.aborted;
      const reason = this.#maintenance.controller.signal.reason as { kind?: string } | undefined;
      if (!aborted || (wakeAfterAbort && reason?.kind !== "disposed")) {
        this.#maintenance.wakeRequested = true;
      }
      return;
    }
    if (this.#driver !== undefined) {
      if (wakeAfterAbort && this.#driver.controller.signal.aborted) {
        this.#driver.wakeRequested = true;
      }
      return;
    }
    if (!this.inbox.hasPending) return;
    const driver: Driver = { controller: new AbortController(), wakeRequested: false };
    this.#driver = driver;
    this.#setStatus("running");
    this.#activity = this.#activity
      .catch(() => undefined)
      .then(async () => {
        try {
          await this.#drain(driver);
        } finally {
          const shouldWake =
            driver.wakeRequested || (!driver.controller.signal.aborted && this.inbox.hasPending);
          this.#driver = undefined;
          if (!this.#disposed && shouldWake && this.inbox.hasPending) this.#wake();
        }
      });
  }

  async #drain(driver: Driver): Promise<void> {
    while (!this.#disposed && !driver.controller.signal.aborted && this.inbox.hasPending) {
      await this.#runTurn(++this.#lastTurn);
    }
    if (!this.#disposed) this.#setStatus("idle");
  }

  async #runTurn(turn: number): Promise<void> {
    const active: ActiveTurn = {
      turn,
      step: 0,
      stepOpen: false,
      turnOpen: false,
      activityAt: 0,
    };
    const controller = new AbortController();
    this.#active = controller;
    this.#setStatus("running");
    this.session.append("turn/start", { turn });
    const messages = this.inbox.claim("next-turn", turn);
    if (messages.length === 0) {
      this.session.append("turn/end", { turn, reason: { kind: "completed" } });
      if (this.#active === controller) this.#active = undefined;
      return;
    }
    active.turnOpen = true;
    this.#openStep(active);
    for (const message of messages) {
      this.session.append("user/message", message, { surfaceOp: "append" });
    }

    const provider = "agentport";
    const model = this.#runtime.model ?? this.#adapter.id;
    this.#appendRequestHeader(provider, model, active.step);

    const stream = new AssistantStreamBridge(
      this.session.id,
      ++this.#streamAttempt,
      () => ++this.#streamRevision,
      (frame) => this.#dispatch.emit("agent/assistant-stream", { frame }),
    );
    stream.start(turn, active.step);
    const reducer = new TurnReducer(turn, Date.now(), stream);
    this.#liveProgress = reducer.progress;

    const promptController = new AbortController();
    const forwardAbort = (): void => {
      promptController.abort(controller.signal.reason);
    };
    if (controller.signal.aborted) {
      forwardAbort();
    } else {
      controller.signal.addEventListener("abort", forwardAbort, { once: true });
    }
    const watchdog = armTurnWatchdog(this.#turnWatchdogMs, () => {
      promptController.abort(TURN_WATCHDOG_EXPIRED);
      void this.#adapter.cancel(this.#remote).catch(() => undefined);
    });
    this.#turnWatchdog = watchdog;

    try {
      // `prompt()` is called inside the try on purpose: a third-party adapter
      // may throw synchronously before it returns a stream, and that failure
      // must still close the step and the turn like any other.
      for await (const event of watchdogIterator(
        this.#adapter.prompt(
          this.#remote,
          messages.flatMap((message) => [...message.content]),
          promptController.signal,
          this.#runtime,
        ),
        watchdog,
      )) {
        if (controller.signal.aborted) break;
        const activityKind = reducer.applyEvent(event, Date.now());
        if (activityKind !== undefined) this.#recordActivity(active, activityKind);
      }
      // The deadline ends the stream without ending the loop, so the turn's
      // failure is recorded here rather than inside the wrapper.
      if (watchdog.fired) {
        reducer.failure = turnWatchdogFailure(this.#adapter.id, this.#turnWatchdogMs);
      }
    } catch (error) {
      reducer.recordError(
        error,
        controller.signal.aborted,
        watchdog.fired ? turnWatchdogFailure(this.#adapter.id, this.#turnWatchdogMs) : undefined,
      );
    } finally {
      controller.signal.removeEventListener("abort", forwardAbort);
      watchdog.disarm();
      if (this.#turnWatchdog === watchdog) this.#turnWatchdog = undefined;
      if (this.#liveProgress === reducer.progress) this.#liveProgress = undefined;
      const wasAborted = controller.signal.aborted;
      if (this.#active === controller) this.#active = undefined;
      if (!wasAborted && (reducer.thrown !== undefined || reducer.failure !== undefined)) {
        this.#dispatch.emit("agent/error", {
          turn,
          step: active.step,
          error: reducer.thrown ?? reducer.failure,
        });
      }
      const reason = reducer.settle(this.session, {
        turn,
        step: active.step,
        provider,
        model,
        wasAborted,
        signal: controller.signal,
      });
      this.#closeStep(active);
      if (active.turnOpen) {
        this.session.append("turn/end", { turn, reason });
        active.turnOpen = false;
      }
    }
  }

  #appendRequestHeader(provider: string, model: string, step: number): void {
    this.session.append("request/header", {
      header: {
        config: {
          provider,
          model,
          ...(this.#runtime.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: ReasoningEffortId(this.#runtime.reasoningEffort) }),
        },
      },
      reason: step === 1 ? "initial" : "series",
    });
  }

  /**
   * Append one durable activity record per {@link ACTIVITY_INTERVAL_MS} while
   * the turn is open. The in-memory facts are stamped on every call, before the
   * throttle, so a reader that cannot wait for the next durable record still
   * sees the freshest sign of work. Throttling is per turn, so a follow-up that
   * starts soon after the previous turn still refreshes the idle clock
   * immediately. The record is a non-model-visible plugin record, so it never
   * enters the assistant transcript or tool history.
   * @param active - turn whose liveness the event proves.
   * @param kind - streamed activity kind that arrived.
   */
  #recordActivity(active: ActiveTurn, kind: ActivityKind): void {
    if (!active.turnOpen) return;
    const now = Date.now();
    this.#lastActivityAt = now;
    this.#lastActivityKind = kind;
    if (now - active.activityAt < ACTIVITY_INTERVAL_MS) return;
    active.activityAt = now;
    appendPluginRecord(this.session, "plugin:agentport/activity", { at: now, kind });
  }

  #openStep(active: ActiveTurn): void {
    active.step += 1;
    active.stepOpen = true;
    this.session.append("step/start", { turn: active.turn, step: active.step });
  }

  #closeStep(active: ActiveTurn): void {
    if (!active.stepOpen) return;
    this.session.append("step/end", { turn: active.turn, step: active.step });
    active.stepOpen = false;
  }

  #setStatus(status: AgentStatus): void {
    if (this.#status === status) return;
    this.#status = status;
    this.#dispatch.emit("agent/status", { status });
  }
}
