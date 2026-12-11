import type { Context } from "@deepseek-ai/cordis";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { resolvePromptParts } from "../attachments.ts";
import type { AgentPortError } from "../error.ts";
import { JsonRpcPeer } from "../json-rpc.ts";
import { disposeManaged, spawnManaged, type ManagedProcess } from "../process.ts";
import type {
  ExternalAdapter,
  ExternalEvent,
  ExternalSession,
  ProviderRuntimeOptions,
} from "../types.ts";
import {
  buildCodexIdleError,
  buildCodexInitializeParams,
  buildCodexSpawnError,
  buildCodexThreadParams,
  buildTurnFailureError,
  codexProcessExitError,
  codexPromptInput,
  createCodexSink,
  enrichCodexError,
  handleCodexNotification,
  readIdleTimeout,
  readThreadId,
  readTurnId,
  registerCodexRequestHandlers,
  turnIdOfNotification,
  type CodexAdapterOptions,
  type CodexDynamicToolHandler,
  type CodexDynamicToolSpec,
  type CodexSink,
} from "./codex-protocol.ts";
import { executableExists, isObject, readPermission, readString, readTimeout } from "./shared.ts";

export {
  codexToolEnd,
  codexToolStart,
  commandLabel,
  type CodexAdapterOptions,
  type CodexDynamicToolCall,
  type CodexDynamicToolContentItem,
  type CodexDynamicToolHandler,
  type CodexDynamicToolResult,
  type CodexDynamicToolSpec,
} from "./codex-protocol.ts";

const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;
const DEFAULT_TURN_START_TIMEOUT_MS = 60_000;
// Disabled by default: Codex may spend long intervals silently reasoning with
// zero notifications; real LLM/transport failures arrive via `error`
// (`willRetry: false`), `turn/completed`, `turn/start` ack timeout, or process
// exit, while KAGARI's monitor owns 10m parent check-ins and 3m stream-freeze
// cancellation.
const DEFAULT_TURN_IDLE_TIMEOUT_MS = 0;

interface LiveCodex {
  readonly peer: JsonRpcPeer;
  readonly process: ManagedProcess;
  readonly threadId: string;
  readonly cwd: string;
  readonly command: readonly string[];
  readonly permission: "allow" | "reject";
  readonly requestTimeoutMs: number;
  readonly turnStartTimeoutMs: number;
  readonly turnIdleTimeoutMs: number;
  /** Terminal process-exit failure once the app-server is gone. */
  exited?: AgentPortError;
}

interface LaunchedCodex {
  readonly peer: JsonRpcPeer;
  readonly process: ManagedProcess;
  readonly command: readonly string[];
  readonly cwd: string;
}

/** Codex's official app-server (JSON-RPC over stdio) adapter. */
export class CodexAdapter implements ExternalAdapter {
  readonly id = "codex";
  readonly label = "Codex";
  readonly supportsModel = true;
  readonly #ctx: Context;
  readonly #dynamicTools: readonly CodexDynamicToolSpec[];
  readonly #onToolCall: CodexDynamicToolHandler | undefined;
  readonly #live = new Map<string, LiveCodex>();
  readonly #sinks = new Map<string, CodexSink>();
  /** Terminal turn ids retained per thread so late notifications cannot hit a new sink. */
  readonly #closedTurns = new Map<string, Set<string>>();

  constructor(ctx: Context, adapterOptions: CodexAdapterOptions = {}) {
    this.#ctx = ctx;
    this.#dynamicTools = adapterOptions.dynamicTools ?? [];
    this.#onToolCall = adapterOptions.onToolCall;
  }

  async available(options: ProviderRuntimeOptions): Promise<boolean> {
    return await executableExists(options.codexPath ?? process.env.CODEX_BIN ?? options.command);
  }

  isAlive(session: ExternalSession): boolean {
    return this.#live.get(session.remoteId)?.exited === undefined;
  }

  async start(options: ProviderRuntimeOptions, cwd: string): Promise<ExternalSession> {
    const permission = readPermission(options.permissionMode);
    const requestTimeoutMs = readTimeout(options.timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    const dynamicToolsActive = this.#dynamicToolsActive(options);
    const launched = await this.#launch(
      options,
      cwd,
      requestTimeoutMs,
      permission,
      dynamicToolsActive,
    );
    try {
      const response = await launched.peer.request(
        "thread/start",
        buildCodexThreadParams(
          options,
          cwd,
          undefined,
          dynamicToolsActive ? this.#dynamicTools : undefined,
        ),
        { timeoutMs: requestTimeoutMs, label: "thread/start" },
      );
      const threadId = readThreadId(response);
      await this.#registerLive(launched, threadId, permission, requestTimeoutMs, options);
      return { remoteId: threadId, cwd };
    } catch (error) {
      throw await this.#startupFailure(error, "thread/start", launched);
    }
  }

  async resume(
    options: ProviderRuntimeOptions,
    remoteId: string,
    cwd: string,
  ): Promise<ExternalSession> {
    const permission = readPermission(options.permissionMode);
    const requestTimeoutMs = readTimeout(options.timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    const dynamicToolsActive = this.#dynamicToolsActive(options);
    const launched = await this.#launch(
      options,
      cwd,
      requestTimeoutMs,
      permission,
      dynamicToolsActive,
    );
    try {
      await launched.peer.request("thread/resume", buildCodexThreadParams(options, cwd, remoteId), {
        timeoutMs: requestTimeoutMs,
        label: "thread/resume",
      });
      await this.#registerLive(launched, remoteId, permission, requestTimeoutMs, options);
      return { remoteId, cwd };
    } catch (error) {
      throw await this.#startupFailure(error, "thread/resume", launched);
    }
  }

  async *prompt(
    session: ExternalSession,
    content: readonly ContentBlock[],
    signal: AbortSignal,
    _options: ProviderRuntimeOptions,
  ): AsyncIterable<ExternalEvent> {
    const live = this.#live.get(session.remoteId);
    if (live === undefined) {
      throw new Error(`agentport/codex: thread "${session.remoteId}" is not live`);
    }
    if (live.exited !== undefined) throw live.exited;
    const sink = createCodexSink();
    const promptInput = await codexPromptInput(
      await resolvePromptParts(this.#ctx, content, signal),
    );
    // The active sink is the one whose `prompt()` is inside its `try`: it is
    // registered only after parsing succeeded, so a prompt that throws before
    // submitting a turn leaves nothing in `#sinks` for `cancel()` or the next
    // prompt to trip over.
    this.#sinks.set(session.remoteId, sink);
    const onAbort = (): void => this.#cancelTurn(live, sink);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      // The caller cancelled before this turn existed: close the sink without
      // submitting a product turn that nobody can cancel.
      onAbort();
      signal.removeEventListener("abort", onAbort);
      if (this.#sinks.get(session.remoteId) === sink) {
        this.#sinks.delete(session.remoteId);
      }
      await promptInput.cleanup();
      return;
    }
    const running = live.peer
      .request(
        "turn/start",
        { threadId: session.remoteId, input: promptInput.input },
        { timeoutMs: live.turnStartTimeoutMs, label: "turn/start" },
      )
      .then((response) => {
        sink.turnId = readTurnId(response) ?? sink.turnId;
        sink.acknowledged = true;
        // Abort arrived before the response named the turn: retain the id so a
        // late completion cannot be routed to the next turn, then interrupt.
        if (sink.closed) this.#markTurnClosed(live.threadId, sink);
        if (sink.cancelRequested) this.#interrupt(live, sink);
        else this.#touchIdle(live, sink);
      })
      .catch(async (error: unknown) => {
        this.#failSink(
          sink,
          await enrichCodexError(
            this.id,
            error,
            "turn/start",
            live.command,
            live.cwd,
            live.process,
            { threadId: session.remoteId },
          ),
        );
      });
    try {
      for (;;) {
        const next = await sink.queue.next();
        if (next.done) break;
        yield next.value;
      }
      if (!sink.cancelRequested && !signal.aborted) {
        await running;
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      // A consumer may stop early: `for await` + `break` returns this generator
      // while the product turn is still live on the wire, so cancel it and
      // close the sink instead of leaving that turn running with nobody
      // listening (#39).
      if (!sink.closed) this.#cancelTurn(live, sink);
      if (this.#sinks.get(session.remoteId) === sink) {
        this.#sinks.delete(session.remoteId);
      }
      await promptInput.cleanup();
    }
  }

  async cancel(session: ExternalSession): Promise<void> {
    const live = this.#live.get(session.remoteId);
    const sink = this.#sinks.get(session.remoteId);
    if (live === undefined || sink === undefined) return;
    sink.cancelRequested = true;
    this.#interrupt(live, sink);
  }

  async dispose(session: ExternalSession): Promise<void> {
    const live = this.#live.get(session.remoteId);
    if (live === undefined) return;
    this.#live.delete(session.remoteId);
    this.#closedTurns.delete(session.remoteId);
    const sink = this.#sinks.get(session.remoteId);
    this.#sinks.delete(session.remoteId);
    if (sink !== undefined) this.#finishSink(sink);
    live.peer.close();
    await disposeManaged(live.process);
  }

  async #registerLive(
    launched: LaunchedCodex,
    threadId: string,
    permission: "allow" | "reject",
    requestTimeoutMs: number,
    options: ProviderRuntimeOptions,
  ): Promise<void> {
    const live: LiveCodex = {
      ...launched,
      threadId,
      permission,
      requestTimeoutMs,
      turnStartTimeoutMs: readTimeout(options.turnStartTimeoutMs, DEFAULT_TURN_START_TIMEOUT_MS),
      turnIdleTimeoutMs: readIdleTimeout(options.turnIdleTimeoutMs, DEFAULT_TURN_IDLE_TIMEOUT_MS),
    };
    await this.#replaceLive(threadId, live);
    this.#watchExit(live);
  }

  async #replaceLive(id: string, live: LiveCodex): Promise<void> {
    const existing = this.#live.get(id);
    this.#live.set(id, live);
    if (existing !== undefined && existing !== live) {
      const sink = this.#sinks.get(id);
      if (sink !== undefined) {
        this.#sinks.delete(id);
        this.#finishSink(sink);
      }
      existing.peer.close();
      await disposeManaged(existing.process).catch(() => undefined);
    }
  }

  #dynamicToolsActive(options: ProviderRuntimeOptions): boolean {
    return options.enableDynamicTools === true && this.#onToolCall !== undefined;
  }

  async #launch(
    options: ProviderRuntimeOptions,
    cwd: string,
    requestTimeoutMs: number,
    permission: "allow" | "reject",
    dynamicToolsActive: boolean,
  ): Promise<LaunchedCodex> {
    const command = options.codexPath ?? process.env.CODEX_BIN ?? options.command;
    const argv = [command, ...options.args];
    let managed: ManagedProcess;
    try {
      managed = spawnManaged(this.#ctx, argv, cwd, options.env, options.disposeGraceMs);
    } catch (error) {
      throw buildCodexSpawnError(this.id, argv, cwd, error);
    }
    // The peer rejects every pending request with this error when the child
    // exits, so a `turn/start` that never answers cannot hang the prompt.
    const done = managed.handle.done.then(
      async (outcome) => {
        throw await codexProcessExitError(this.id, managed, argv, cwd, outcome);
      },
      async (error: unknown) => {
        throw await codexProcessExitError(this.id, managed, argv, cwd, undefined, error);
      },
    );
    const peer = new JsonRpcPeer({
      stdin: managed.stdin,
      stdout: managed.stdout,
      done,
      close: () => managed.handle.terminate(),
    });
    peer.onNotification((method, params) => this.#onNotification(method, params));
    registerCodexRequestHandlers(
      peer,
      (params) => this.#approvalDecision(params, permission),
      dynamicToolsActive ? this.#onToolCall : undefined,
    );
    try {
      await peer.request("initialize", buildCodexInitializeParams(dynamicToolsActive), {
        timeoutMs: requestTimeoutMs,
        label: "initialize",
      });
      peer.notify("initialized");
      return { peer, process: managed, command: argv, cwd };
    } catch (error) {
      // Read the diagnosis before disposal: teardown may release the collected
      // stderr buffer the startup error needs.
      const stderrTail = await managed.stderrTail().catch(() => "");
      peer.close();
      await disposeManaged(managed).catch(() => undefined);
      throw await enrichCodexError(
        this.id,
        error,
        "initialize",
        argv,
        cwd,
        managed,
        {},
        stderrTail,
      );
    }
  }

  /** Fail the active sink when this app-server exits unless it was disposed. */
  #watchExit(live: LiveCodex): void {
    const fail = async (error: AgentPortError): Promise<void> => {
      if (this.#live.get(live.threadId) !== live) return;
      live.exited = error;
      const sink = this.#sinks.get(live.threadId);
      if (sink !== undefined) this.#failSink(sink, error);
    };
    void live.process.handle.done.then(
      async (outcome) => {
        await fail(
          await codexProcessExitError(this.id, live.process, live.command, live.cwd, outcome),
        );
      },
      async (error: unknown) => {
        await fail(
          await codexProcessExitError(
            this.id,
            live.process,
            live.command,
            live.cwd,
            undefined,
            error,
          ),
        );
      },
    );
  }

  #approvalDecision(
    params: unknown,
    fallbackPermission: "allow" | "reject",
  ): { decision: "accept" | "decline" } {
    const threadId = isObject(params) ? readString(params, "threadId") : undefined;
    const permission =
      (threadId === undefined ? undefined : this.#live.get(threadId)?.permission) ??
      fallbackPermission;
    return { decision: permission === "allow" ? "accept" : "decline" };
  }

  #onNotification(method: string, params: unknown): void {
    if (!isObject(params)) return;
    const threadId = readString(params, "threadId");
    if (threadId === undefined) return;
    const sink = this.#sinks.get(threadId);
    const live = this.#live.get(threadId);
    if (sink === undefined) return;
    const notificationTurnId = turnIdOfNotification(params);
    if (notificationTurnId !== undefined) {
      if (sink.turnId !== undefined && notificationTurnId !== sink.turnId) return;
      if (this.#closedTurns.get(threadId)?.has(notificationTurnId) === true) return;
    }
    if (live !== undefined && !sink.closed && sink.acknowledged) this.#touchIdle(live, sink);
    if (method === "turn/started") {
      const turn = isObject(params.turn) ? params.turn : undefined;
      if (turn !== undefined) {
        sink.turnId = readString(turn, "id") ?? sink.turnId;
        if (sink.closed) this.#markTurnClosed(threadId, sink);
      }
      return;
    }
    if (sink.closed) return;
    handleCodexNotification(method, params, sink, {
      onWarn: (message) => this.#ctx.logger?.warn?.(message),
      onTurnFailed: (status, value, stage, extra) =>
        this.#failTurn(sink, status, value, stage, extra),
      onTurnCompleted: () => this.#finishSink(sink),
    });
  }

  /** Push the terminal turn fact and reject the prompt with its diagnosis. */
  #failTurn(
    sink: CodexSink,
    status: "failed" | "interrupted",
    value: unknown,
    stage: string,
    extra: Readonly<Record<string, unknown>> = {},
  ): void {
    if (sink.closed) return;
    const { failure, error } = buildTurnFailureError(
      this.id,
      status,
      value,
      stage,
      sink.turnId,
      extra,
    );
    sink.streamed.clear();
    sink.queue.push({ kind: "turn_end", stopReason: status, error: failure });
    this.#failSink(sink, error);
  }

  #touchIdle(live: LiveCodex, sink: CodexSink): void {
    this.#clearIdle(sink);
    if (sink.closed || live.turnIdleTimeoutMs <= 0) return;
    sink.idleTimer = setTimeout(() => {
      sink.idleTimer = undefined;
      if (sink.closed) return;
      this.#interrupt(live, sink);
      this.#failSink(
        sink,
        buildCodexIdleError(this.id, live.threadId, sink.turnId, live.turnIdleTimeoutMs),
      );
    }, live.turnIdleTimeoutMs);
  }

  #clearIdle(sink: CodexSink): void {
    if (sink.idleTimer === undefined) return;
    clearTimeout(sink.idleTimer);
    sink.idleTimer = undefined;
  }

  #closeSink(sink: CodexSink, error?: AgentPortError): void {
    if (sink.closed) return;
    this.#markTurnClosed(this.#threadForSink(sink), sink);
    sink.closed = true;
    this.#clearIdle(sink);
    if (error === undefined) sink.queue.end();
    else sink.queue.fail(error);
  }

  #finishSink(sink: CodexSink): void {
    this.#closeSink(sink);
  }

  #failSink(sink: CodexSink, error: AgentPortError): void {
    this.#closeSink(sink, error);
  }

  /** Resolve the thread that owns a sink at the moment it closes. */
  #threadForSink(sink: CodexSink): string | undefined {
    for (const [threadId, candidate] of this.#sinks) {
      if (candidate === sink) return threadId;
    }
    return undefined;
  }

  /** Remember at most 32 terminal turn ids per thread. */
  #markTurnClosed(threadId: string | undefined, sink: CodexSink): void {
    const turnId = sink.turnId;
    if (threadId === undefined || turnId === undefined) return;
    const closed = this.#closedTurns.get(threadId) ?? new Set<string>();
    closed.add(turnId);
    while (closed.size > 32) {
      const first = closed.values().next().value;
      if (first === undefined) break;
      closed.delete(first);
    }
    this.#closedTurns.set(threadId, closed);
  }

  /** Send one interrupt per turn id, bounded like every other request. */
  #interrupt(live: LiveCodex, sink: CodexSink): void {
    const turnId = sink.turnId;
    if (turnId === undefined || sink.interruptSent === turnId) return;
    sink.interruptSent = turnId;
    void live.peer
      .request(
        "turn/interrupt",
        { threadId: live.threadId, turnId },
        { timeoutMs: live.requestTimeoutMs, label: "turn/interrupt" },
      )
      .catch(() => undefined);
  }

  /**
   * End this turn ourselves: cancel the product turn, then close the sink once.
   * The caller deletes the `#sinks` registration only afterwards, because
   * `#finishSink` resolves the owning thread by scanning that map.
   */
  #cancelTurn(live: LiveCodex, sink: CodexSink): void {
    sink.cancelRequested = true;
    this.#interrupt(live, sink);
    // A close that lands before `turn/start` names the turn cannot record its
    // id; the `.then` recovery records it later, which holds because the
    // response is parsed before any notification for that turn.
    this.#finishSink(sink);
  }

  async #startupFailure(
    error: unknown,
    stage: string,
    launched: LaunchedCodex,
  ): Promise<AgentPortError> {
    const stderrTail = await launched.process.stderrTail().catch(() => "");
    launched.peer.close();
    await disposeManaged(launched.process).catch(() => undefined);
    return await enrichCodexError(
      this.id,
      error,
      stage,
      launched.command,
      launched.cwd,
      launched.process,
      {},
      stderrTail,
    );
  }
}
