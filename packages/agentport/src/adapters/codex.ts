import type { Context } from "@deepseek-ai/cordis";
import type { SubprocessOutcome } from "@deepseek-ai/dsh-subprocess";
import { access, constants, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { resolvePromptParts, stagedAttachmentPath } from "../attachments.ts";
import { AgentPortError, isAgentPortError } from "../error.ts";
import { EventQueue } from "../event-queue.ts";
import { JsonRpcPeer, type JsonRpcRequestOptions } from "../json-rpc.ts";
import { disposeManaged, spawnManaged, type ManagedProcess } from "../process.ts";
import type {
  AgentPortTurnError,
  ExternalAdapter,
  ResolvedPromptPart,
  ExternalEvent,
  ExternalSession,
  ProviderRuntimeOptions,
} from "../types.ts";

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

interface CodexSink {
  readonly queue: EventQueue;
  readonly streamed: Set<string>;
  turnId?: string;
  closed: boolean;
  /** This adapter is ending the turn itself, so a late turn id still interrupts it. */
  cancelRequested: boolean;
  acknowledged: boolean;
  interruptSent?: string;
  idleTimer?: NodeJS.Timeout;
  /** Latest counts from a `thread/tokenUsage/updated` notification, if any. */
  reportedUsage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number };
}

interface LaunchedCodex {
  readonly peer: JsonRpcPeer;
  readonly process: ManagedProcess;
  readonly command: readonly string[];
  readonly cwd: string;
}

type JsonObject = Record<string, unknown>;

/** Codex's official app-server (JSON-RPC over stdio) adapter. */
export class CodexAdapter implements ExternalAdapter {
  readonly id = "codex";
  readonly label = "Codex";
  readonly supportsModel = true;
  readonly #ctx: Context;
  readonly #live = new Map<string, LiveCodex>();
  readonly #sinks = new Map<string, CodexSink>();
  /** Terminal turn ids retained per thread so late notifications cannot hit a new sink. */
  readonly #closedTurns = new Map<string, Set<string>>();

  constructor(ctx: Context) {
    this.#ctx = ctx;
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
    const launched = await this.#launch(options, cwd, requestTimeoutMs, permission);
    const developerInstructions = codexDeveloperInstructions(options);
    try {
      const response = await launched.peer.request(
        "thread/start",
        {
          cwd,
          ephemeral: false,
          ...codexPolicy(options.permissionMode),
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: options.reasoningEffort }),
          ...(developerInstructions === undefined ? {} : { developerInstructions }),
        },
        { timeoutMs: requestTimeoutMs, label: "thread/start" },
      );
      const threadId = readThreadId(response);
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
    const launched = await this.#launch(options, cwd, requestTimeoutMs, permission);
    const developerInstructions = codexDeveloperInstructions(options);
    try {
      await launched.peer.request(
        "thread/resume",
        {
          threadId: remoteId,
          cwd,
          ...codexPolicy(options.permissionMode),
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: options.reasoningEffort }),
          ...(developerInstructions === undefined ? {} : { developerInstructions }),
        },
        { timeoutMs: requestTimeoutMs, label: "thread/resume" },
      );
      const live: LiveCodex = {
        ...launched,
        threadId: remoteId,
        permission,
        requestTimeoutMs,
        turnStartTimeoutMs: readTimeout(options.turnStartTimeoutMs, DEFAULT_TURN_START_TIMEOUT_MS),
        turnIdleTimeoutMs: readIdleTimeout(options.turnIdleTimeoutMs, DEFAULT_TURN_IDLE_TIMEOUT_MS),
      };
      await this.#replaceLive(remoteId, live);
      this.#watchExit(live);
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
    const sink: CodexSink = {
      queue: new EventQueue(),
      streamed: new Set(),
      closed: false,
      cancelRequested: false,
      acknowledged: false,
    };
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
    const requestOptions = (label: string, timeoutMs: number): JsonRpcRequestOptions => ({
      timeoutMs,
      label,
    });
    const running = live.peer
      .request(
        "turn/start",
        {
          threadId: session.remoteId,
          input: promptInput.input,
        },
        requestOptions("turn/start", live.turnStartTimeoutMs),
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
          await this.#enrichError(error, "turn/start", live.command, live.cwd, live.process, {
            threadId: session.remoteId,
          }),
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

  async #launch(
    options: ProviderRuntimeOptions,
    cwd: string,
    requestTimeoutMs: number,
    permission: "allow" | "reject",
  ): Promise<LaunchedCodex> {
    const command = options.codexPath ?? process.env.CODEX_BIN ?? options.command;
    const argv = [command, ...options.args];
    let managed: ManagedProcess;
    try {
      managed = spawnManaged(this.#ctx, argv, cwd, options.env, options.disposeGraceMs);
    } catch (error) {
      throw new AgentPortError(
        "AGENTPORT_PROTOCOL_ERROR",
        `agentport/codex: failed to spawn app-server: ${
          error instanceof Error ? error.message : String(error)
        }`,
        {
          stage: "spawn",
          adapter: this.id,
          details: { command: argv.join(" "), cwd },
          cause: error,
        },
      );
    }
    // The peer rejects every pending request with this error when the child
    // exits, so a `turn/start` that never answers cannot hang the prompt.
    const done = managed.handle.done.then(
      async (outcome) => {
        throw await this.#processExitError(managed, argv, cwd, outcome);
      },
      async (error: unknown) => {
        throw await this.#processExitError(managed, argv, cwd, undefined, error);
      },
    );
    const peer = new JsonRpcPeer({
      stdin: managed.stdin,
      stdout: managed.stdout,
      done,
      close: () => managed.handle.terminate(),
    });
    peer.onNotification((method, params) => this.#onNotification(method, params));
    const decisionFor = (params: unknown): { decision: "accept" | "decline" } =>
      this.#approvalDecision(params, permission);
    peer.onRequest("item/commandExecution/requestApproval", (_method, params) =>
      Promise.resolve(decisionFor(params)),
    );
    peer.onRequest("item/fileChange/requestApproval", (_method, params) =>
      Promise.resolve(decisionFor(params)),
    );
    peer.onRequest("item/permissions/requestApproval", () =>
      Promise.resolve({ permissions: {}, scope: "turn" }),
    );
    peer.onRequest("item/tool/requestUserInput", () => Promise.resolve({ answers: {} }));
    peer.onRequest("mcpServer/elicitation/request", () =>
      Promise.resolve({ action: "decline", content: null, _meta: null }),
    );
    // A dynamic tool is one the product expects its client to execute. AgentPort
    // runs no model-facing tools, so the honest answer is a failed call with a
    // reason — not `-32601`, which the product reports as a protocol fault.
    peer.onRequest("item/tool/call", () =>
      Promise.resolve({
        contentItems: [
          {
            type: "inputText",
            text: "AgentPort does not execute dynamic tools; this call was declined.",
          },
        ],
        success: false,
      }),
    );
    // Older app-servers ask for approval through the v1 methods instead of the
    // per-item ones above. Their decision vocabulary is the v1 `ReviewDecision`
    // (`approved` / `denied`), not the v2 `accept` / `decline`, so the answer is
    // translated rather than reused. Answering both keeps a version skew from
    // turning a permission prompt into a protocol error.
    const legacyApproval = (params: unknown): { decision: "approved" | "denied" } => ({
      decision: decisionFor(params).decision === "accept" ? "approved" : "denied",
    });
    peer.onRequest("execCommandApproval", (_method, params) =>
      Promise.resolve(legacyApproval(params)),
    );
    peer.onRequest("applyPatchApproval", (_method, params) =>
      Promise.resolve(legacyApproval(params)),
    );
    try {
      await peer.request(
        "initialize",
        {
          clientInfo: {
            name: "dsh-agentport",
            title: "AgentPort",
            version: "0.1.0",
          },
          capabilities: { experimentalApi: false, requestAttestation: false },
        },
        { timeoutMs: requestTimeoutMs, label: "initialize" },
      );
      peer.notify("initialized");
      return { peer, process: managed, command: argv, cwd };
    } catch (error) {
      // Read the diagnosis before disposal: teardown may release the collected
      // stderr buffer the startup error needs.
      const stderrTail = await managed.stderrTail().catch(() => "");
      peer.close();
      await disposeManaged(managed).catch(() => undefined);
      throw await this.#enrichError(error, "initialize", argv, cwd, managed, {}, stderrTail);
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
        await fail(await this.#processExitError(live.process, live.command, live.cwd, outcome));
      },
      async (error: unknown) => {
        await fail(
          await this.#processExitError(live.process, live.command, live.cwd, undefined, error),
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
    switch (method) {
      case "item/agentMessage/delta": {
        const delta = readString(params, "delta");
        const itemId = readString(params, "itemId");
        if (itemId !== undefined) sink.streamed.add(itemId);
        if (delta !== undefined) sink.queue.push({ kind: "text_delta", text: delta });
        return;
      }
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta": {
        const delta = readString(params, "delta");
        const itemId = readString(params, "itemId");
        // Marking the item streamed is what stops `item/completed` from adding
        // the same reasoning a second time.
        if (itemId !== undefined) sink.streamed.add(itemId);
        if (delta !== undefined) sink.queue.push({ kind: "thinking_delta", text: delta });
        return;
      }
      case "item/commandExecution/outputDelta": {
        const itemId = readString(params, "itemId");
        const delta = readString(params, "delta");
        if (itemId !== undefined && delta !== undefined) {
          sink.queue.push({ kind: "tool_update", id: itemId, output: delta });
        }
        return;
      }
      case "item/started": {
        const item = isObject(params.item) ? params.item : undefined;
        if (item === undefined) return;
        const event = codexToolStart(item);
        if (event !== undefined) sink.queue.push(event);
        return;
      }
      case "item/completed": {
        const item = isObject(params.item) ? params.item : undefined;
        if (item === undefined) return;
        const event = codexToolEnd(item);
        if (event !== undefined) {
          sink.queue.push(event);
          return;
        }
        if (readString(item, "type") === "agentMessage") {
          const itemId = readString(item, "id");
          const text = readString(item, "text");
          if (text !== undefined && (itemId === undefined || !sink.streamed.has(itemId))) {
            sink.queue.push({ kind: "text_delta", text });
          }
          return;
        }
        if (readString(item, "type") === "reasoning") {
          // Reasoning arrives as deltas only when the product streams it. When
          // it does not, the completed item is the sole copy — dropping it
          // leaves the child's thinking invisible in the session.
          const itemId = readString(item, "id");
          if (itemId !== undefined && sink.streamed.has(itemId)) return;
          const summary = Array.isArray(item.summary)
            ? item.summary
                .map((part) => (isObject(part) ? readString(part, "text") : undefined))
                .filter((part): part is string => part !== undefined)
                .join("")
            : "";
          const content = Array.isArray(item.content)
            ? item.content
                .map((part) => (isObject(part) ? readString(part, "text") : undefined))
                .filter((part): part is string => part !== undefined)
                .join("")
            : "";
          const text = `${summary}${content}`;
          if (text !== "") sink.queue.push({ kind: "thinking_delta", text });
        }
        return;
      }
      // Diagnostics the product reports about the run itself. They cannot be
      // written into the child session — the event surface has no notice kind —
      // but dropping them silently is how a child ends up "fine" in the UI while
      // the product rerouted its model or refused a config key. The host log is
      // the honest place for them.
      case "model/rerouted": {
        this.#ctx.logger?.warn?.(
          `agentport/codex: model rerouted from ${readString(params, "fromModel") ?? "?"} to ${readString(params, "toModel") ?? "?"} (${readString(params, "reason") ?? "no reason given"}); the child session still records the model it started with`,
        );
        return;
      }
      case "warning":
      case "configWarning":
      case "deprecationNotice": {
        const message =
          readString(params, "message") ?? readString(params, "text") ?? JSON.stringify(params);
        this.#ctx.logger?.warn?.(`agentport/codex: ${method}: ${message}`);
        sink.queue.push({ kind: "status_note", message: `${method}: ${message}`, level: "warn" });
        return;
      }
      case "account/rateLimits/updated": {
        const summary = JSON.stringify(params.rateLimits ?? params);
        this.#ctx.logger?.warn?.(`agentport/codex: rate limits updated: ${summary}`);
        sink.queue.push({
          kind: "status_note",
          message: `rate limits updated: ${summary.slice(0, 200)}`,
          level: "warn",
        });
        return;
      }
      case "error": {
        // A retry announcement is turn activity, not a failure: Codex emits
        // `Reconnecting... n/10` with `willRetry: true` and settles the turn
        // later. Only `willRetry: false` is terminal; a notification without
        // the flag is not enough to close a live turn.
        if (params.willRetry !== false) {
          const retryMsg =
            (isObject(params.error) ? readString(params.error, "message") : undefined) ??
            readString(params, "message") ??
            "reconnecting";
          sink.queue.push({ kind: "status_note", message: retryMsg, level: "warn" });
          return;
        }
        sink.turnId = readString(params, "turnId") ?? sink.turnId;
        const error = isObject(params.error) ? params.error : params;
        this.#failTurn(sink, "failed", error, "error", { willRetry: false });
        return;
      }
      case "thread/tokenUsage/updated": {
        // Newer app-servers report counts as they change instead of only at the
        // end of a turn. Keep the last one; `turn/completed` still wins when it
        // carries its own, so a turn is never counted twice.
        const reported = readUsage(params.tokenUsage ?? params.usage);
        if (reported !== undefined) sink.reportedUsage = reported;
        return;
      }
      case "turn/completed": {
        const turn = isObject(params.turn) ? params.turn : undefined;
        // Codex reports the turn's token counts on the same payload that ends
        // it. Without this the child's session records no usage at all, and
        // every codex-backed subagent shows "0 tok" in the list — a number that
        // reads as "it did nothing" rather than "nobody measured".
        const usage = readUsage(turn?.usage ?? params.usage) ?? sink.reportedUsage;
        if (usage !== undefined) sink.queue.push({ kind: "usage", ...usage });
        const status =
          turn === undefined ? "completed" : (readString(turn, "status") ?? "completed");
        const turnError = turn === undefined ? undefined : turn.error;
        if (turn !== undefined) sink.turnId = readString(turn, "id") ?? sink.turnId;
        const failed =
          status === "failed" ||
          status === "interrupted" ||
          (turnError !== undefined && turnError !== null);
        if (failed) {
          this.#failTurn(
            sink,
            status === "interrupted" ? "interrupted" : "failed",
            turnError ?? params,
            "turn/completed",
          );
          return;
        }
        sink.streamed.clear();
        sink.queue.push({ kind: "turn_end", stopReason: status });
        this.#finishSink(sink);
        return;
      }
      default:
        return;
    }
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
    const failure = readTurnFailure(value, status);
    sink.streamed.clear();
    sink.queue.push({ kind: "turn_end", stopReason: status, error: failure });
    const code = status === "interrupted" ? "AGENTPORT_TURN_ABORTED" : "AGENTPORT_TURN_FAILED";
    const details: Record<string, unknown> = {
      status,
      message: failure.message,
      ...(failure.codexErrorInfo === undefined ? {} : { codexErrorInfo: failure.codexErrorInfo }),
      ...(failure.additionalDetails === undefined
        ? {}
        : { additionalDetails: failure.additionalDetails }),
      ...(failure.willRetry === undefined ? {} : { willRetry: failure.willRetry }),
      ...(failure.httpStatusCode === undefined ? {} : { httpStatusCode: failure.httpStatusCode }),
      ...extra,
      ...(sink.turnId === undefined ? {} : { turnId: sink.turnId }),
    };
    this.#failSink(
      sink,
      new AgentPortError(code, failure.message, { stage, adapter: this.id, details }),
    );
  }

  #touchIdle(live: LiveCodex, sink: CodexSink): void {
    this.#clearIdle(sink);
    if (sink.closed || live.turnIdleTimeoutMs <= 0) return;
    sink.idleTimer = setTimeout(() => {
      sink.idleTimer = undefined;
      if (sink.closed) return;
      this.#interrupt(live, sink);
      const turnId = sink.turnId;
      this.#failSink(
        sink,
        new AgentPortError(
          "AGENTPORT_TURN_ABORTED",
          `agentport/codex: turn idle for ${live.turnIdleTimeoutMs}ms`,
          {
            stage: "turn/idle",
            adapter: this.id,
            details: {
              threadId: live.threadId,
              ...(turnId === undefined ? {} : { turnId }),
              idleTimeoutMs: live.turnIdleTimeoutMs,
            },
          },
        ),
      );
    }, live.turnIdleTimeoutMs);
  }

  #clearIdle(sink: CodexSink): void {
    if (sink.idleTimer === undefined) return;
    clearTimeout(sink.idleTimer);
    sink.idleTimer = undefined;
  }

  #finishSink(sink: CodexSink): void {
    if (sink.closed) return;
    this.#markTurnClosed(this.#threadForSink(sink), sink);
    sink.closed = true;
    this.#clearIdle(sink);
    sink.queue.end();
  }

  #failSink(sink: CodexSink, error: AgentPortError): void {
    if (sink.closed) return;
    this.#markTurnClosed(this.#threadForSink(sink), sink);
    sink.closed = true;
    this.#clearIdle(sink);
    sink.queue.fail(error);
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
    return await this.#enrichError(
      error,
      stage,
      launched.command,
      launched.cwd,
      launched.process,
      {},
      stderrTail,
    );
  }

  /**
   * Attach the facts that make a startup failure actionable: which adapter and
   * request failed, the command and cwd, and the product's stderr diagnosis.
   */
  async #enrichError(
    error: unknown,
    stage: string,
    command: readonly string[],
    cwd: string,
    process: ManagedProcess,
    extra: Readonly<Record<string, unknown>> = {},
    capturedStderr?: string,
  ): Promise<AgentPortError> {
    const stderrTail = capturedStderr ?? (await process.stderrTail().catch(() => ""));
    const base = isAgentPortError(error)
      ? error
      : new AgentPortError(
          "AGENTPORT_PROTOCOL_ERROR",
          error instanceof Error ? error.message : String(error),
          {
            stage,
            adapter: this.id,
            cause: error,
          },
        );
    const commandLine = command.join(" ");
    const details: Record<string, unknown> = {
      ...base.details,
      ...extra,
      command: commandLine,
      cwd,
      ...(stderrTail === "" ? {} : { stderrTail }),
    };
    const context = ` [adapter=${this.id} cwd=${cwd} command=${commandLine}]`;
    const cause = base.cause ?? (base === error ? undefined : error);
    const startupStage =
      stage === "initialize" || stage === "thread/start" || stage === "thread/resume";
    const code =
      base.code === "AGENTPORT_REQUEST_TIMEOUT" && startupStage
        ? "AGENTPORT_STARTUP_TIMEOUT"
        : base.code;
    return new AgentPortError(code, `${base.message}${context}`, {
      stage: base.stage ?? stage,
      adapter: this.id,
      details,
      ...(cause === undefined ? {} : { cause }),
    });
  }

  async #processExitError(
    process: ManagedProcess,
    command: readonly string[],
    cwd: string,
    outcome?: SubprocessOutcome,
    cause?: unknown,
  ): Promise<AgentPortError> {
    const stderrTail = await process.stderrTail().catch(() => "");
    const exit =
      outcome === undefined
        ? ""
        : ` (code ${outcome.exitCode ?? "null"}, signal ${outcome.signal ?? "null"})`;
    const message = `agentport/codex: app-server exited${exit}`;
    return new AgentPortError("AGENTPORT_PROCESS_EXIT", message, {
      stage: "process",
      adapter: this.id,
      details: {
        command: command.join(" "),
        cwd,
        ...(outcome === undefined ? {} : { exitCode: outcome.exitCode, signal: outcome.signal }),
        ...(stderrTail === "" ? {} : { stderrTail }),
      },
      ...(cause === undefined ? {} : { cause }),
    });
  }
}

/** Project a Codex turn failure into the normalized terminal error surface. */
function readTurnFailure(value: unknown, status: "failed" | "interrupted"): AgentPortTurnError {
  const source = isObject(value) ? value : undefined;
  const codexErrorInfo = source?.codexErrorInfo;
  const httpStatusCode =
    readHttpStatusCode(codexErrorInfo) ??
    (source === undefined ? undefined : readNumber(source, "httpStatusCode"));
  const message =
    (source === undefined ? undefined : readString(source, "message")) ??
    `agentport/codex: turn ${status}`;
  const additionalDetails =
    source === undefined ? undefined : readString(source, "additionalDetails");
  const willRetry = source?.willRetry;
  return {
    message,
    ...(codexErrorInfo === undefined ? {} : { codexErrorInfo }),
    ...(additionalDetails === undefined ? {} : { additionalDetails }),
    ...(typeof willRetry === "boolean" ? { willRetry } : {}),
    ...(httpStatusCode === undefined ? {} : { httpStatusCode }),
  };
}

function readHttpStatusCode(value: unknown, depth = 0): number | undefined {
  if (depth > 3 || !isObject(value)) return undefined;
  for (const key of ["httpStatusCode", "http_status_code", "statusCode"]) {
    const status = readNumber(value, key);
    if (status !== undefined) return status;
  }
  for (const nested of Object.values(value)) {
    const status = readHttpStatusCode(nested, depth + 1);
    if (status !== undefined) return status;
  }
  return undefined;
}

function readTimeout(value: number | undefined, fallback: number): number {
  return value !== undefined && value > 0 ? value : fallback;
}

function readIdleTimeout(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  return value < 0 ? fallback : value;
}

function codexPolicy(mode: string | undefined): JsonObject {
  if (mode === "dangerously-bypass-approvals-and-sandbox") {
    return { approvalPolicy: "never", sandbox: "danger-full-access" };
  }
  if (mode === "allow" || mode === "approve-for-me") {
    return {
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandbox: "workspace-write",
    };
  }
  return { approvalPolicy: "never" };
}

interface CodexPromptInput {
  readonly input: JsonObject[];
  cleanup(): Promise<void>;
}

async function codexPromptInput(parts: readonly ResolvedPromptPart[]): Promise<CodexPromptInput> {
  const input: JsonObject[] = [];
  let tempDir: string | undefined;
  try {
    let stagedIndex = 0;
    for (const part of parts) {
      if (part.type === "text") {
        input.push({ type: "text", text: part.text, text_elements: [] });
        continue;
      }
      tempDir ??= await mkdtemp(join(tmpdir(), "agentport-codex-"));
      const path = stagedAttachmentPath(tempDir, stagedIndex++, part.name);
      await writeFile(path, part.type === "image" ? Buffer.from(part.data, "base64") : part.data);
      if (part.type === "image") {
        input.push({ type: "localImage", path });
      } else {
        input.push({
          type: "text",
          text: `[attached file: ${part.name} (${part.bytes} bytes)]\n${path}`,
          text_elements: [],
        });
      }
    }
  } catch (error) {
    if (tempDir !== undefined)
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  if (input.length === 0) {
    input.push({ type: "text", text: "", text_elements: [] });
  }
  return {
    input,
    async cleanup() {
      if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true });
    },
  };
}

/** Longest label the shell row keeps before it truncates. */
const COMMAND_LABEL_LIMIT = 80;

/** A command line another shell wrapper owns, so the label shows what ran inside it. */
const SHELL_WRAPPER = /^\/(?:\S*\/)?(?:zsh|bash|sh|dash)\s+-l?c\s+([\s\S]*)$/;

/**
 * Derive the one-line label a shell row shows for a product command.
 * The host separates a foreground command from a persistent shell by the
 * presence of `description`, so a command projected without one falls back to
 * the generic card; this label therefore always exists for a reported command.
 * It strips the wrapper the product runs commands through and never alters the
 * command itself, which the card still shows verbatim.
 * @param command - product-reported command line.
 * @returns the first line without a shell wrapper or surrounding quotes, truncated.
 */
export function commandLabel(command: string): string {
  const trimmed = command.trim();
  const inner = SHELL_WRAPPER.exec(trimmed)?.[1]?.trim() ?? trimmed;
  const unquoted = /^(['"])([\s\S]*)\1$/.exec(inner)?.[2] ?? inner;
  const firstLine = unquoted.split(/\r?\n/, 1)[0] ?? "";
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  return collapsed.length > COMMAND_LABEL_LIMIT
    ? `${collapsed.slice(0, COMMAND_LABEL_LIMIT - 1)}…`
    : collapsed;
}

/**
 * Project one app-server item into the external tool-start event.
 * A `commandExecution` names no Tool of its own, so it is announced as the
 * host's `bash` Tool with the command line as its input: the transcript then
 * renders a shell card instead of a Tool whose name is the whole command, and
 * the product's workdir travels where the shell card reads it.
 * @param item - app-server thread item.
 * @returns the tool-start event, or undefined for item kinds without one.
 */
export function codexToolStart(item: JsonObject): ExternalEvent | undefined {
  const id = readString(item, "id");
  if (id === undefined) return undefined;
  switch (readString(item, "type")) {
    case "commandExecution": {
      const command = readString(item, "command");
      return {
        kind: "tool_start",
        id,
        name: "bash",
        input: {
          command,
          description: command === undefined ? undefined : commandLabel(command),
          workdir: readString(item, "cwd"),
        },
      };
    }
    case "fileChange":
      return { kind: "tool_start", id, name: "fileChange", input: item.changes };
    case "mcpToolCall":
      return {
        kind: "tool_start",
        id,
        name: `${readString(item, "server") ?? "mcp"}.${readString(item, "tool") ?? "tool"}`,
        input: item.arguments,
      };
    case "dynamicToolCall":
      return {
        kind: "tool_start",
        id,
        name: readString(item, "tool") ?? "dynamicToolCall",
        input: item.arguments,
      };
    default:
      return undefined;
  }
}

/**
 * Project one completed app-server item into the external tool-end event.
 * @param item - app-server thread item.
 * @returns the tool-end event, or undefined for item kinds that carry no result.
 */
export function codexToolEnd(item: JsonObject): ExternalEvent | undefined {
  const id = readString(item, "id");
  if (id === undefined) return undefined;
  const type = readString(item, "type");
  if (type === "commandExecution") {
    const status = readString(item, "status") ?? "completed";
    const output =
      readString(item, "aggregatedOutput") ??
      JSON.stringify({
        exitCode: item.exitCode,
        status,
      });
    return {
      kind: "tool_end",
      id,
      output,
      isError: status === "failed" || status === "declined",
    };
  }
  if (type === "fileChange") {
    const status = readString(item, "status") ?? "completed";
    return {
      kind: "tool_end",
      id,
      output: JSON.stringify(item.changes ?? []),
      isError: status === "failed" || status === "declined",
    };
  }
  if (type === "mcpToolCall") {
    const status = readString(item, "status") ?? "completed";
    return {
      kind: "tool_end",
      id,
      output: JSON.stringify(item.result ?? item.error ?? {}),
      isError: status === "failed",
    };
  }
  if (type === "dynamicToolCall") {
    // A dynamic tool call starts in `codexToolStart`; without this branch it
    // never ends, and the session closes it as a synthetic error at turn end —
    // reporting a tool that succeeded as failed.
    const status = readString(item, "status") ?? "completed";
    const output =
      typeof item.output === "string"
        ? item.output
        : JSON.stringify(item.result ?? item.error ?? {});
    return {
      kind: "tool_end",
      id,
      output,
      isError: status === "failed" || item.success === false,
    };
  }
  return undefined;
}

function codexDeveloperInstructions(options: ProviderRuntimeOptions): string | undefined {
  const text = options.appendSystemPrompt;
  return text === undefined || text.trim() === "" ? undefined : text;
}

function readThreadId(value: unknown): string {
  const thread = isObject(value) && isObject(value.thread) ? value.thread : undefined;
  const id = thread === undefined ? undefined : readString(thread, "id");
  if (id === undefined) throw new Error("agentport/codex: app-server returned no thread id");
  return id;
}

function readTurnId(value: unknown): string | undefined {
  const turn = isObject(value) && isObject(value.turn) ? value.turn : undefined;
  return turn === undefined ? undefined : readString(turn, "id");
}

/** The turn a notification belongs to, from its direct or nested turn payload. */
function turnIdOfNotification(params: JsonObject): string | undefined {
  const direct = readString(params, "turnId");
  if (direct !== undefined) return direct;
  const turn = isObject(params.turn) ? params.turn : undefined;
  return turn === undefined ? undefined : readString(turn, "id");
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: JsonObject, key: string): string | undefined {
  const field = value[key];
  return typeof field === "string" ? field : undefined;
}

function readNumber(value: JsonObject, key: string): number | undefined {
  const field = value[key];
  return typeof field === "number" && Number.isFinite(field) ? field : undefined;
}

/**
 * Read a turn's token counts from Codex's `usage` payload.
 *
 * Codex reports `input_tokens` as the whole prompt, cached part included, while
 * the session's usage buckets keep uncached input separate from cache reads. The
 * subtraction happens here so the recorded number means the same thing it means
 * for every other adapter.
 * @param value - the `usage` object from `turn/completed`, if any.
 * @returns normalized counts, or undefined when the payload carries none.
 */
function readUsage(
  value: unknown,
): { inputTokens: number; outputTokens: number; cacheReadTokens?: number } | undefined {
  if (!isObject(value)) return undefined;
  // `thread/tokenUsage/updated` nests the counts as `last` (this turn) and
  // `total` (the whole thread); a turn's own payload carries them flat. Only
  // `last` describes one turn — reading `total` would count every earlier turn
  // again on each report.
  const nested = isObject(value.last)
    ? value.last
    : isObject(value.total)
      ? value.total
      : undefined;
  if (nested !== undefined) return readUsage(nested);
  const totalInput = readNumber(value, "input_tokens") ?? readNumber(value, "inputTokens");
  const output = readNumber(value, "output_tokens") ?? readNumber(value, "outputTokens");
  if (totalInput === undefined || output === undefined) return undefined;
  const cached =
    readNumber(value, "cached_input_tokens") ?? readNumber(value, "cachedInputTokens") ?? 0;
  const cacheWrite =
    readNumber(value, "cache_write_input_tokens") ??
    readNumber(value, "cacheWriteInputTokens") ??
    0;
  const cacheRead = Math.min(Math.max(cached, 0), Math.max(totalInput, 0));
  return {
    inputTokens: Math.max(totalInput - cacheRead, 0),
    outputTokens: output,
    ...(cacheRead === 0 ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === 0 ? {} : { cacheWriteTokens: cacheWrite }),
  };
}

function readPermission(value: string | undefined): "allow" | "reject" {
  return value === "allow" ? "allow" : "reject";
}

async function executableExists(command: string): Promise<boolean> {
  if (command.includes("/") || command.includes("\\")) return await canExecute(command);
  const path = process.env.PATH ?? "";
  for (const entry of path.split(delimiter)) {
    if (entry === "") continue;
    if (await canExecute(join(entry, command))) return true;
  }
  return false;
}

async function canExecute(path: string): Promise<boolean> {
  try {
    await access(isAbsolute(path) ? path : join(process.cwd(), path), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
