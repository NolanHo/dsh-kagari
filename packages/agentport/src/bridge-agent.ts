import type { Context } from "@deepseek-ai/cordis";
import type {
  Agent,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  InboxTarget,
} from "@deepseek-ai/dsh-agent";
import { agentEvents, type AgentEventDispatch } from "@deepseek-ai/dsh-agent";
import {
  createAssistantMessage,
  createToolResultMessage,
  ReasoningEffortId,
  ToolCallId,
  type ContentBlock,
  type FinishReason,
  type LlmFailure,
  type TokenUsage,
} from "@deepseek-ai/dsh-llm";
import { createScope, type Scope } from "@deepseek-ai/dsh-scope";
import {
  appendPluginRecord,
  type AgentCancelCause,
  type Session,
  type TurnEndCancelCause,
  type TurnEndReason,
  type UserMessage,
} from "@deepseek-ai/dsh-session";
import { AssistantStreamBridge } from "./assistant-stream.ts";
import { DEFAULT_TURN_WATCHDOG_MS } from "./config.ts";
import { isAgentPortError } from "./error.ts";
import { AgentPortInbox } from "./inbox.ts";
import type {
  AgentPortLiveProgress,
  AgentPortLiveToolEntry,
  AgentPortTerminalFact,
  ExternalAdapter,
  ExternalEvent,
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
 * Sentinel the turn watchdog resolves with. A stalled product stream leaves
 * `iterator.next()` pending forever, so {@link watchdogIterator} races that call
 * against this deadline instead of awaiting the adapter alone.
 */
const TURN_WATCHDOG_EXPIRED = Symbol("agentport:turn-watchdog");

/** One deadline for the turn that is currently open. */
interface TurnWatchdog {
  /** Resolves when the deadline expires; it never rejects. */
  readonly expired: Promise<typeof TURN_WATCHDOG_EXPIRED>;
  /** Whether the deadline has already expired for this turn. */
  readonly fired: boolean;
  /** Restart the deadline; every event the adapter streams proves progress. */
  refresh(): void;
  /** Stop the deadline for good; a turn that closed must never fire. */
  disarm(): void;
}

/**
 * Closing output for a tool call whose result the turn never observed. A turn
 * must still close every advertised call before `step/end`; the real output is
 * unavailable because no `tool_end` reached the bridge before the turn ended.
 */
const UNSETTLED_TOOL_OUTPUT = "The tool call reported no result before the turn ended.";

/**
 * Minimum interval between durable activity records. KAGARI folds the last
 * session event time into its idle clock, so one bounded record is enough to
 * keep a live long-running turn from looking stalled.
 */
const ACTIVITY_INTERVAL_MS = 10_000;

interface TailBuffer {
  chunks: string[];
  head: number;
  chars: number;
}

interface MutableLiveProgress {
  turn: number;
  turnStartedAt: number;
  phase: string;
  phaseStartedAt: number;
  lastActivityAt: number;
  lastActivityKind?: "text" | "thinking" | "tool";
  textChars: number;
  reasoningChars: number;
  toolCallCount: number;
  toolErrorCount: number;
  eventCount: number;
  activeTools: Map<string, AgentPortLiveToolEntry>;
  recentTools: AgentPortLiveToolEntry[];
  textTailBuf: TailBuffer;
  reasoningTailBuf: TailBuffer;
  lastNote?: { readonly message: string; readonly at: number };
}

const LIVE_TAIL_CHARS = 4_000;
const TAIL_COMPACT_CHARS = LIVE_TAIL_CHARS * 2;
const TAIL_HEAD_COMPACT = 64;
const LIVE_RECENT_TOOLS = 10;

function createTailBuffer(): TailBuffer {
  return { chunks: [], head: 0, chars: 0 };
}

function appendTail(buf: TailBuffer, delta: string): void {
  if (delta.length === 0) return;
  buf.chunks.push(delta);
  buf.chars += delta.length;
  if (buf.chars > TAIL_COMPACT_CHARS) {
    while (buf.head < buf.chunks.length - 1) {
      const headChunk = buf.chunks[buf.head];
      if (headChunk === undefined || buf.chars - headChunk.length < LIVE_TAIL_CHARS) break;
      buf.chars -= headChunk.length;
      buf.chunks[buf.head] = "";
      buf.head += 1;
    }
    if (buf.head >= TAIL_HEAD_COMPACT) {
      buf.chunks = buf.chunks.slice(buf.head);
      buf.head = 0;
    }
  }
}

function readTail(buf: TailBuffer): string {
  if (buf.chars === 0) return "";
  const joined = buf.head === 0 ? buf.chunks.join("") : buf.chunks.slice(buf.head).join("");
  return joined.length <= LIVE_TAIL_CHARS ? joined : joined.slice(joined.length - LIVE_TAIL_CHARS);
}

/** Turn-end statuses that mean the product finished the turn successfully. */
const COMPLETED_TURN_END: Record<string, true> = { completed: true, end_turn: true };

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
  #lastActivityKind: "text" | "thinking" | "tool" | undefined;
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
  lastActivityKind(): "text" | "thinking" | "tool" | undefined {
    return this.#lastActivityKind;
  }

  /**
   * Snapshot of in-flight progress for the currently open turn, or `undefined`
   * when idle. Lets parents and watchdogs inspect live phase, counters, tool
   * timeline, and recent output before turn settlement flushes the session log.
   */
  liveProgress(): AgentPortLiveProgress | undefined {
    const p = this.#liveProgress;
    if (p === undefined) return undefined;
    return {
      turn: p.turn,
      turnStartedAt: p.turnStartedAt,
      phase: p.phase,
      phaseStartedAt: p.phaseStartedAt,
      lastActivityAt: p.lastActivityAt,
      ...(p.lastActivityKind === undefined ? {} : { lastActivityKind: p.lastActivityKind }),
      textChars: p.textChars,
      reasoningChars: p.reasoningChars,
      toolCallCount: p.toolCallCount,
      toolErrorCount: p.toolErrorCount,
      eventCount: p.eventCount,
      recentTools: p.recentTools.map((tool) => ({ ...tool })),
      textTail: readTail(p.textTailBuf),
      reasoningTail: readTail(p.reasoningTailBuf),
      ...(p.lastNote === undefined ? {} : { lastNote: p.lastNote }),
    };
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
      reason: active.step === 1 ? "initial" : "series",
    });

    const stream = new AssistantStreamBridge(
      this.session.id,
      ++this.#streamAttempt,
      () => ++this.#streamRevision,
      (frame) => this.#dispatch.emit("agent/assistant-stream", { frame }),
    );
    stream.start(turn, active.step);
    const blockIndex = new Map<string, number>();
    const blockKind = new Map<number, "reasoning" | "text" | "tool-call">();
    let nextBlock = 0;
    const ensureBlock = (key: string, kind: "reasoning" | "text" | "tool-call"): number => {
      const existing = blockIndex.get(key);
      if (existing !== undefined) return existing;
      const index = nextBlock++;
      blockIndex.set(key, index);
      blockKind.set(index, kind);
      stream.chunk({ type: "block-start", index, blockType: kind });
      return index;
    };

    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    let usage: TokenUsage | undefined;
    const toolCalls = new Map<string, { id: string; name: string; arguments: string }>();
    const toolResults = new Map<string, { output: string; isError: boolean }>();
    let failure: LlmFailure | undefined;
    let thrown: unknown;

    const turnStartedAt = Date.now();
    const progress: MutableLiveProgress = {
      turn,
      turnStartedAt,
      phase: "llm-wait",
      phaseStartedAt: turnStartedAt,
      lastActivityAt: turnStartedAt,
      textChars: 0,
      reasoningChars: 0,
      toolCallCount: 0,
      toolErrorCount: 0,
      eventCount: 0,
      activeTools: new Map(),
      recentTools: [],
      textTailBuf: createTailBuffer(),
      reasoningTailBuf: createTailBuffer(),
    };
    this.#liveProgress = progress;
    const setPhase = (nextPhase: string, at: number): void => {
      if (progress.phase === nextPhase) return;
      progress.phase = nextPhase;
      progress.phaseStartedAt = at;
    };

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
        const now = Date.now();
        switch (event.kind) {
          case "text_delta": {
            textParts.push(event.text);
            const index = ensureBlock("text", "text");
            stream.chunk({ type: "text-delta", index, text: event.text });
            progress.textChars += event.text.length;
            appendTail(progress.textTailBuf, event.text);
            progress.eventCount += 1;
            progress.lastActivityAt = now;
            progress.lastActivityKind = "text";
            setPhase("llm-stream", now);
            this.#recordActivity(active, "text");
            break;
          }
          case "thinking_delta": {
            reasoningParts.push(event.text);
            const index = ensureBlock("reasoning", "reasoning");
            stream.chunk({ type: "reasoning-delta", index, text: event.text });
            progress.reasoningChars += event.text.length;
            appendTail(progress.reasoningTailBuf, event.text);
            progress.eventCount += 1;
            progress.lastActivityAt = now;
            progress.lastActivityKind = "thinking";
            setPhase("llm-stream", now);
            this.#recordActivity(active, "thinking");
            break;
          }
          case "tool_start": {
            const args = JSON.stringify(event.input ?? {});
            toolCalls.set(event.id, {
              id: event.id,
              name: event.name,
              arguments: args,
            });
            const index = ensureBlock(`tool:${event.id}`, "tool-call");
            stream.chunk({
              type: "tool-call-delta",
              index,
              id: ToolCallId(event.id),
              name: event.name,
              argumentsDelta: args,
            });
            const entry: AgentPortLiveToolEntry = {
              id: event.id,
              name: event.name,
              status: "running",
              startedAt: now,
            };
            progress.activeTools.set(event.id, entry);
            progress.recentTools.push(entry);
            if (progress.recentTools.length > LIVE_RECENT_TOOLS) {
              progress.recentTools.splice(0, progress.recentTools.length - LIVE_RECENT_TOOLS);
            }
            progress.toolCallCount += 1;
            progress.eventCount += 1;
            progress.lastActivityAt = now;
            progress.lastActivityKind = "tool";
            setPhase(`tool:${event.name}`, now);
            this.#recordActivity(active, "tool");
            break;
          }
          case "tool_update":
            progress.eventCount += 1;
            progress.lastActivityAt = now;
            progress.lastActivityKind = "tool";
            this.#recordActivity(active, "tool");
            break;
          case "tool_end": {
            toolResults.set(event.id, { output: event.output, isError: event.isError });
            progress.activeTools.delete(event.id);
            if (event.isError) progress.toolErrorCount += 1;
            const idx = progress.recentTools.findIndex((item) => item.id === event.id);
            const prev = idx >= 0 ? progress.recentTools[idx] : undefined;
            if (prev !== undefined) {
              progress.recentTools[idx] = {
                ...prev,
                status: event.isError ? "error" : "ok",
                finishedAt: now,
              };
            }
            progress.eventCount += 1;
            progress.lastActivityAt = now;
            progress.lastActivityKind = "tool";
            const remaining = [...progress.activeTools.values()].at(-1);
            setPhase(remaining === undefined ? "llm-wait" : `tool:${remaining.name}`, now);
            this.#recordActivity(active, "tool");
            break;
          }
          case "status_note":
            progress.lastNote = { message: event.message, at: now };
            progress.eventCount += 1;
            break;
          case "usage":
            usage = {
              inputTokens: event.inputTokens,
              outputTokens: event.outputTokens,
              ...(event.cacheReadTokens === undefined
                ? {}
                : { cacheReadTokens: event.cacheReadTokens }),
              ...(event.cacheWriteTokens === undefined
                ? {}
                : { cacheWriteTokens: event.cacheWriteTokens }),
            };
            stream.usage(usage);
            break;
          case "turn_end":
            // The adapter normalizes a failed or interrupted product turn into
            // this status; recording the failure once here (and letting an
            // adapter-thrown AgentPortError replace it in the catch below)
            // avoids a second notification path.
            if (COMPLETED_TURN_END[event.stopReason] !== true) {
              const turnError = event.error;
              failure ??= {
                message:
                  turnError?.message ?? `external turn ended with status "${event.stopReason}"`,
                code:
                  event.stopReason === "interrupted"
                    ? "AGENTPORT_TURN_ABORTED"
                    : "AGENTPORT_TURN_FAILED",
                ...(turnError?.httpStatusCode === undefined
                  ? {}
                  : { status: turnError.httpStatusCode }),
              };
            }
            break;
        }
      }
      // The deadline ends the stream without ending the loop, so the turn's
      // failure is recorded here rather than inside the wrapper.
      if (watchdog.fired) failure = turnWatchdogFailure(this.#adapter.id, this.#turnWatchdogMs);
    } catch (error) {
      thrown = error;
      if (watchdog.fired && !controller.signal.aborted) {
        failure = turnWatchdogFailure(this.#adapter.id, this.#turnWatchdogMs);
      } else {
        // Keep fields already recorded from a terminal `turn_end` (status,
        // product error details); the rejection only supplies the scalar error.
        failure = {
          ...failure,
          message: error instanceof Error ? error.message : String(error),
          code: controller.signal.aborted ? "ABORTED" : failureCode(error),
        };
      }
    } finally {
      controller.signal.removeEventListener("abort", forwardAbort);
      watchdog.disarm();
      if (this.#turnWatchdog === watchdog) this.#turnWatchdog = undefined;
      if (this.#liveProgress === progress) this.#liveProgress = undefined;
      const wasAborted = controller.signal.aborted;
      if (this.#active === controller) this.#active = undefined;
      if (!wasAborted && (thrown !== undefined || failure !== undefined)) {
        this.#dispatch.emit("agent/error", { turn, step: active.step, error: thrown ?? failure });
      }

      const text = textParts.join("");
      const reasoning = reasoningParts.join("");
      const content: ContentBlock[] = [];
      if (reasoning !== "") content.push({ type: "reasoning", text: reasoning });
      if (text !== "") content.push({ type: "text", text });
      for (const call of toolCalls.values()) {
        content.push({
          type: "tool-call",
          id: ToolCallId(call.id),
          name: call.name,
          arguments: call.arguments,
        });
      }
      const toolByIndex = new Map<number, { id: string; name: string; arguments: string }>();
      for (const [key, index] of blockIndex) {
        if (!key.startsWith("tool:")) continue;
        const call = toolCalls.get(key.slice("tool:".length));
        if (call !== undefined) toolByIndex.set(index, call);
      }
      const blocks = [...blockKind.entries()].sort(([left], [right]) => left - right);
      for (const [index, kind] of blocks) {
        let block: ContentBlock;
        if (kind === "text") {
          block = { type: "text", text };
        } else if (kind === "reasoning") {
          block = { type: "reasoning", text: reasoning };
        } else {
          const call = toolByIndex.get(index);
          if (call === undefined) continue;
          block = {
            type: "tool-call",
            id: ToolCallId(call.id),
            name: call.name,
            arguments: call.arguments,
          };
        }
        stream.chunk({ type: "block-end", index, block });
      }
      const finish: FinishReason = wasAborted
        ? {
            kind: "aborted",
            failure: failure ?? { message: "aborted", code: "ABORTED" },
          }
        : failure === undefined
          ? { kind: "stop" }
          : { kind: "error", failure };
      stream.chunk({ type: "finish", reason: finish });
      const interrupted = wasAborted && content.length > 0;
      const committed = interrupted || (failure === undefined && !wasAborted);
      let advertised = false;
      if (committed) {
        const event = this.session.append(
          "assistant/message",
          {
            turn,
            step: active.step,
            message: createAssistantMessage({
              content,
              source: { provider, model },
            }),
            ...(interrupted ? { interrupted: true } : {}),
            stream: stream.records,
            ...(usage === undefined ? {} : { usage }),
          },
          { surfaceOp: "append" },
        );
        stream.settle(event.seq, "assistant/message");
        advertised = true;
      } else {
        const event = this.session.append("assistant/attempt", {
          turn,
          step: active.step,
          stream: stream.records,
        });
        stream.settle(event.seq, "assistant/attempt");
      }

      // The tool lifecycle is written only here, after the assistant/message
      // that announces it: session-format V4 refuses a tool/call no earlier
      // assistant/message advertised, and rejects a step that closes with an
      // unresolved call. A call the product never settled (the turn was
      // cancelled mid-tool) therefore still gets one closing error result.
      if (advertised) {
        for (const call of toolCalls.values()) {
          this.session.append("tool/call", {
            turn,
            step: active.step,
            callId: ToolCallId(call.id),
            name: call.name,
            arguments: call.arguments,
          });
          const result = toolResults.get(call.id);
          const isError = result?.isError ?? true;
          this.session.append(
            "tool/result",
            {
              turn,
              step: active.step,
              message: createToolResultMessage({
                callId: ToolCallId(call.id),
                content: [{ type: "text", text: result?.output ?? UNSETTLED_TOOL_OUTPUT }],
                isError,
              }),
              ...(isError
                ? {
                    error: {
                      name: "ToolExecutionError",
                      code: "TOOL_ERROR",
                    },
                  }
                : {}),
            },
            { surfaceOp: "append" },
          );
        }
      }

      this.#closeStep(active);
      const reason: TurnEndReason = wasAborted
        ? { kind: "aborted", reason: turnEndCancelCause(controller.signal) }
        : failure === undefined
          ? { kind: "completed" }
          : { kind: "error", error: failure };
      if (active.turnOpen) {
        this.session.append("turn/end", { turn, reason });
        active.turnOpen = false;
      }
    }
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
  #recordActivity(active: ActiveTurn, kind: "text" | "thinking" | "tool"): void {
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

/** Stable machine code from an AgentPort failure; unknown errors stay generic. */
function failureCode(error: unknown): string {
  return isAgentPortError(error) ? error.code : "UNKNOWN";
}

/**
 * Arm the one deadline of a turn that just opened. {@link TurnWatchdog.refresh}
 * restarts it on every adapter event and {@link TurnWatchdog.disarm} stops it on
 * every close path, so one timer covers the whole turn and can never fire after
 * the turn closed. `deadlineMs <= 0` disables it: the expiry promise then never
 * settles and {@link watchdogIterator} waits on the adapter alone.
 * @param deadlineMs - silence the turn tolerates before it ends itself.
 */
function armTurnWatchdog(deadlineMs: number, onExpire?: () => void): TurnWatchdog {
  const expiry = Promise.withResolvers<typeof TURN_WATCHDOG_EXPIRED>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let fired = false;
  const restart = (): void => {
    if (closed || deadlineMs <= 0) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      fired = true;
      onExpire?.();
      expiry.resolve(TURN_WATCHDOG_EXPIRED);
    }, deadlineMs);
    // A pending deadline on an otherwise idle agent must not hold the host open.
    timer.unref?.();
  };
  restart();
  return {
    expired: expiry.promise,
    get fired() {
      return fired;
    },
    refresh: restart,
    disarm() {
      closed = true;
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

/**
 * Wrap one adapter stream in the turn's deadline. Each pull races the adapter's
 * `next()` against the deadline, so a stream that stops yielding ends the
 * iteration instead of leaving the turn awaiting it forever.
 *
 * Closing a stream the deadline abandoned would await a wedged adapter, so that
 * path releases the source best-effort. Every other close is responsive by
 * construction — the caller can only stop the iteration after a yield — and is
 * awaited, so adapter cleanup lands before the turn's own bookkeeping.
 * @param source - the product's event stream for this turn.
 * @param watchdog - deadline of the turn that owns this stream.
 */
async function* watchdogIterator(
  source: AsyncIterable<ExternalEvent>,
  watchdog: TurnWatchdog,
): AsyncGenerator<ExternalEvent> {
  const events = source[Symbol.asyncIterator]();
  let abandoned = false;
  try {
    for (;;) {
      const next = await Promise.race([events.next(), watchdog.expired]);
      if (next === TURN_WATCHDOG_EXPIRED) {
        abandoned = true;
        return;
      }
      if (next.done === true) return;
      // Any streamed event proves progress, including the events that carry no
      // durable activity record of their own.
      watchdog.refresh();
      yield next.value;
    }
  } finally {
    if (abandoned) void events.return?.()?.catch(() => undefined);
    else await events.return?.();
  }
}

/**
 * Failure recorded when the turn-level deadline fires. It is model-visible in
 * `turn/end` and in the child's terminal fact, so it names the watchdog, the
 * silence it measured and the option that owns the deadline, and it says what
 * the watchdog deliberately did not do.
 * @param adapterId - product whose stream went silent.
 * @param deadlineMs - silence the turn tolerated.
 */
function turnWatchdogFailure(adapterId: string, deadlineMs: number): LlmFailure {
  return {
    message: `agentport turn watchdog: "${adapterId}" streamed no event for ${deadlineMs} ms, so the turn was ended; the product process was not stopped (turnWatchdogMs).`,
    code: "TURN_WATCHDOG",
  };
}

/**
 * Durable cancel cause from the turn's abort signal. `cancel()` and
 * `dispose()` abort the controller with an {@link AgentCancelCause}, which
 * must survive into `turn/end` so callers can distinguish a user interrupt
 * from a parent, hook, or disposal cancellation.
 */
function turnEndCancelCause(signal: AbortSignal): TurnEndCancelCause {
  const reason: unknown = signal.reason;
  if (reason === null || typeof reason !== "object" || !("kind" in reason)) {
    return { kind: "user" };
  }
  const { kind } = reason;
  if (kind === "user" || kind === "parent" || kind === "disposed") {
    // `kind` was just validated; the remaining fields are inert for these causes.
    return reason as TurnEndCancelCause;
  }
  if (kind === "hook") {
    const hookReason = "reason" in reason ? reason.reason : undefined;
    return {
      kind: "hook",
      reason:
        typeof hookReason === "string"
          ? hookReason
          : hookReason === undefined
            ? ""
            : String(hookReason),
    };
  }
  return { kind: "user" };
}
