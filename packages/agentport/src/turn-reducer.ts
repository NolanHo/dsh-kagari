/**
 * Turn stream event reducer, live progress tracker, and durable settlement builder.
 * @module agentport/turn-reducer
 */

import {
  createAssistantMessage,
  createToolResultMessage,
  ToolCallId,
  type ContentBlock,
  type FinishReason,
  type LlmFailure,
  type TokenUsage,
} from "@deepseek-ai/dsh-llm";
import type { Session, TurnEndCancelCause, TurnEndReason } from "@deepseek-ai/dsh-session";
import type { AssistantStreamBridge } from "./assistant-stream.ts";
import { isAgentPortError } from "./error.ts";
import { appendTail, createTailBuffer, readTail, type TailBuffer } from "./tail-buffer.ts";
import type { AgentPortLiveProgress, AgentPortLiveToolEntry, ExternalEvent } from "./types.ts";

/**
 * Closing output for a tool call whose result the turn never observed. A turn
 * must still close every advertised call before `step/end`; the real output is
 * unavailable because no `tool_end` reached the bridge before the turn ended.
 */
const UNSETTLED_TOOL_OUTPUT = "The tool call reported no result before the turn ended.";

const LIVE_RECENT_TOOLS = 10;

/** Turn-end statuses that mean the product finished the turn successfully. */
const COMPLETED_TURN_END: Record<string, true> = { completed: true, end_turn: true };

/** Streamed activity kind recorded on live progress and durable activity records. */
export type ActivityKind = "text" | "thinking" | "tool";

/** Mutable in-flight turn progress state owned by {@link TurnReducer}. */
export interface MutableLiveProgress {
  turn: number;
  turnStartedAt: number;
  phase: string;
  phaseStartedAt: number;
  lastActivityAt: number;
  lastActivityKind?: ActivityKind;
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

interface RecordedToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

interface RecordedToolResult {
  readonly output: string;
  readonly isError: boolean;
}

/** Parameters needed to settle a reduced turn into durable session events. */
export interface TurnSettlementParams {
  readonly turn: number;
  readonly step: number;
  readonly provider: string;
  readonly model: string;
  readonly wasAborted: boolean;
  readonly signal: AbortSignal;
}

/** Stable machine code from an AgentPort failure; unknown errors stay generic. */
export function failureCode(error: unknown): string {
  return isAgentPortError(error) ? error.code : "UNKNOWN";
}

/**
 * Durable cancel cause from the turn's abort signal. `cancel()` and
 * `dispose()` abort the controller with an `AgentCancelCause`, which
 * must survive into `turn/end` so callers can distinguish a user interrupt
 * from a parent, hook, or disposal cancellation.
 */
export function turnEndCancelCause(signal: AbortSignal): TurnEndCancelCause {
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
          : typeof hookReason === "number" || typeof hookReason === "boolean"
            ? String(hookReason)
            : "",
    };
  }
  return { kind: "user" };
}

/** Create an immutable live progress snapshot from mutable turn state. */
export function snapshotLiveProgress(progress: MutableLiveProgress): AgentPortLiveProgress {
  return {
    turn: progress.turn,
    turnStartedAt: progress.turnStartedAt,
    phase: progress.phase,
    phaseStartedAt: progress.phaseStartedAt,
    lastActivityAt: progress.lastActivityAt,
    ...(progress.lastActivityKind === undefined
      ? {}
      : { lastActivityKind: progress.lastActivityKind }),
    textChars: progress.textChars,
    reasoningChars: progress.reasoningChars,
    toolCallCount: progress.toolCallCount,
    toolErrorCount: progress.toolErrorCount,
    eventCount: progress.eventCount,
    recentTools: progress.recentTools.map((tool) => ({ ...tool })),
    textTail: readTail(progress.textTailBuf),
    reasoningTail: readTail(progress.reasoningTailBuf),
    ...(progress.lastNote === undefined ? {} : { lastNote: progress.lastNote }),
  };
}

/**
 * Stateful reducer for one external turn: folds streamed {@link ExternalEvent}s
 * into assistant stream chunks, live progress counters, and final durable
 * session settlement records.
 */
export class TurnReducer {
  readonly progress: MutableLiveProgress;
  failure: LlmFailure | undefined;
  thrown: unknown;

  readonly #stream: AssistantStreamBridge;
  readonly #blockIndex = new Map<string, number>();
  readonly #blockKind = new Map<number, "reasoning" | "text" | "tool-call">();
  #nextBlock = 0;
  readonly #textParts: string[] = [];
  readonly #reasoningParts: string[] = [];
  #usage: TokenUsage | undefined;
  readonly #toolCalls = new Map<string, RecordedToolCall>();
  readonly #toolResults = new Map<string, RecordedToolResult>();

  constructor(turn: number, turnStartedAt: number, stream: AssistantStreamBridge) {
    this.#stream = stream;
    this.progress = {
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
  }

  /**
   * Apply one streamed external event.
   * @param event - normalized adapter event.
   * @param now - current wall-clock timestamp in ms.
   * @returns activity kind when the event proves streamed progress, otherwise `undefined`.
   */
  applyEvent(event: ExternalEvent, now: number): ActivityKind | undefined {
    switch (event.kind) {
      case "text_delta":
        this.#onTextDelta(event.text, now);
        return "text";
      case "thinking_delta":
        this.#onThinkingDelta(event.text, now);
        return "thinking";
      case "tool_start":
        this.#onToolStart(event.id, event.name, event.input, now);
        return "tool";
      case "tool_update":
        this.#touchActivity("tool", now);
        return "tool";
      case "tool_end":
        this.#onToolEnd(event.id, event.output, event.isError, now);
        return "tool";
      case "status_note":
        this.progress.lastNote = { message: event.message, at: now };
        this.progress.eventCount += 1;
        return undefined;
      case "usage":
        this.#onUsage(event);
        return undefined;
      case "turn_end":
        this.#onTurnEnd(event);
        return undefined;
    }
  }

  /**
   * Record an uncaught error thrown by the adapter prompt stream.
   * @param error - caught exception.
   * @param aborted - whether the turn controller was aborted.
   * @param watchdogFailure - watchdog failure when the deadline fired prior to abort.
   */
  recordError(error: unknown, aborted: boolean, watchdogFailure?: LlmFailure): void {
    this.thrown = error;
    if (watchdogFailure !== undefined && !aborted) {
      this.failure = watchdogFailure;
      return;
    }
    // Keep fields already recorded from a terminal `turn_end` (status,
    // product error details); the rejection only supplies the scalar error.
    this.failure = {
      ...this.failure,
      message: error instanceof Error ? error.message : String(error),
      code: aborted ? "ABORTED" : failureCode(error),
    };
  }

  /**
   * Finalize open stream blocks, append assistant and tool lifecycle records,
   * and return the terminal `turn/end` reason.
   */
  settle(session: Session, params: TurnSettlementParams): TurnEndReason {
    const { turn, step, provider, model, wasAborted, signal } = params;
    const text = this.#textParts.join("");
    const reasoning = this.#reasoningParts.join("");
    const content = this.#buildContent(text, reasoning);

    this.#closeStreamBlocks(text, reasoning);
    const finish: FinishReason = wasAborted
      ? {
          kind: "aborted",
          failure: this.failure ?? { message: "aborted", code: "ABORTED" },
        }
      : this.failure === undefined
        ? { kind: "stop" }
        : { kind: "error", failure: this.failure };
    this.#stream.chunk({ type: "finish", reason: finish });

    const interrupted = wasAborted && content.length > 0;
    const committed = interrupted || (this.failure === undefined && !wasAborted);
    if (committed) {
      const event = session.append(
        "assistant/message",
        {
          turn,
          step,
          message: createAssistantMessage({
            content,
            source: { provider, model },
          }),
          ...(interrupted ? { interrupted: true } : {}),
          stream: this.#stream.records,
          ...(this.#usage === undefined ? {} : { usage: this.#usage }),
        },
        { surfaceOp: "append" },
      );
      this.#stream.settle(event.seq, "assistant/message");
      this.#appendToolLifecycle(session, turn, step);
    } else {
      const event = session.append("assistant/attempt", {
        turn,
        step,
        stream: this.#stream.records,
      });
      this.#stream.settle(event.seq, "assistant/attempt");
    }

    return wasAborted
      ? { kind: "aborted", reason: turnEndCancelCause(signal) }
      : this.failure === undefined
        ? { kind: "completed" }
        : { kind: "error", error: this.failure };
  }

  #ensureBlock(key: string, kind: "reasoning" | "text" | "tool-call"): number {
    const existing = this.#blockIndex.get(key);
    if (existing !== undefined) return existing;
    const index = this.#nextBlock++;
    this.#blockIndex.set(key, index);
    this.#blockKind.set(index, kind);
    this.#stream.chunk({ type: "block-start", index, blockType: kind });
    return index;
  }

  #setPhase(nextPhase: string, at: number): void {
    if (this.progress.phase === nextPhase) return;
    this.progress.phase = nextPhase;
    this.progress.phaseStartedAt = at;
  }

  #touchActivity(kind: ActivityKind, now: number): void {
    this.progress.eventCount += 1;
    this.progress.lastActivityAt = now;
    this.progress.lastActivityKind = kind;
  }

  #onTextDelta(text: string, now: number): void {
    this.#textParts.push(text);
    const index = this.#ensureBlock("text", "text");
    this.#stream.chunk({ type: "text-delta", index, text });
    this.progress.textChars += text.length;
    appendTail(this.progress.textTailBuf, text);
    this.#touchActivity("text", now);
    this.#setPhase("llm-stream", now);
  }

  #onThinkingDelta(text: string, now: number): void {
    this.#reasoningParts.push(text);
    const index = this.#ensureBlock("reasoning", "reasoning");
    this.#stream.chunk({ type: "reasoning-delta", index, text });
    this.progress.reasoningChars += text.length;
    appendTail(this.progress.reasoningTailBuf, text);
    this.#touchActivity("thinking", now);
    this.#setPhase("llm-stream", now);
  }

  #onToolStart(id: string, name: string, input: unknown, now: number): void {
    const args = JSON.stringify(input ?? {});
    this.#toolCalls.set(id, { id, name, arguments: args });
    const index = this.#ensureBlock(`tool:${id}`, "tool-call");
    this.#stream.chunk({
      type: "tool-call-delta",
      index,
      id: ToolCallId(id),
      name,
      argumentsDelta: args,
    });
    const entry: AgentPortLiveToolEntry = { id, name, status: "running", startedAt: now };
    this.progress.activeTools.set(id, entry);
    this.progress.recentTools.push(entry);
    if (this.progress.recentTools.length > LIVE_RECENT_TOOLS) {
      this.progress.recentTools.splice(0, this.progress.recentTools.length - LIVE_RECENT_TOOLS);
    }
    this.progress.toolCallCount += 1;
    this.#touchActivity("tool", now);
    this.#setPhase(`tool:${name}`, now);
  }

  #onToolEnd(id: string, output: string, isError: boolean, now: number): void {
    this.#toolResults.set(id, { output, isError });
    this.progress.activeTools.delete(id);
    if (isError) this.progress.toolErrorCount += 1;
    const idx = this.progress.recentTools.findIndex((item) => item.id === id);
    const prev = idx >= 0 ? this.progress.recentTools[idx] : undefined;
    if (prev !== undefined) {
      this.progress.recentTools[idx] = {
        ...prev,
        status: isError ? "error" : "ok",
        finishedAt: now,
      };
    }
    this.#touchActivity("tool", now);
    const remaining = [...this.progress.activeTools.values()].at(-1);
    this.#setPhase(remaining === undefined ? "llm-wait" : `tool:${remaining.name}`, now);
  }

  #onUsage(event: Extract<ExternalEvent, { readonly kind: "usage" }>): void {
    const usage: TokenUsage = {
      inputTokens: event.inputTokens,
      outputTokens: event.outputTokens,
      ...(event.cacheReadTokens === undefined ? {} : { cacheReadTokens: event.cacheReadTokens }),
      ...(event.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: event.cacheWriteTokens }),
    };
    this.#usage = usage;
    this.#stream.usage(usage);
  }

  #onTurnEnd(event: Extract<ExternalEvent, { readonly kind: "turn_end" }>): void {
    // The adapter normalizes a failed or interrupted product turn into
    // this status; recording the failure once here (and letting an
    // adapter-thrown AgentPortError replace it in the catch below)
    // avoids a second notification path.
    if (COMPLETED_TURN_END[event.stopReason] === true) return;
    const turnError = event.error;
    this.failure ??= {
      message: turnError?.message ?? `external turn ended with status "${event.stopReason}"`,
      code: event.stopReason === "interrupted" ? "AGENTPORT_TURN_ABORTED" : "AGENTPORT_TURN_FAILED",
      ...(turnError?.httpStatusCode === undefined ? {} : { status: turnError.httpStatusCode }),
    };
  }

  #buildContent(text: string, reasoning: string): ContentBlock[] {
    const content: ContentBlock[] = [];
    if (reasoning !== "") content.push({ type: "reasoning", text: reasoning });
    if (text !== "") content.push({ type: "text", text });
    for (const call of this.#toolCalls.values()) {
      content.push({
        type: "tool-call",
        id: ToolCallId(call.id),
        name: call.name,
        arguments: call.arguments,
      });
    }
    return content;
  }

  #closeStreamBlocks(text: string, reasoning: string): void {
    const toolByIndex = new Map<number, RecordedToolCall>();
    for (const [key, index] of this.#blockIndex) {
      if (!key.startsWith("tool:")) continue;
      const call = this.#toolCalls.get(key.slice("tool:".length));
      if (call !== undefined) toolByIndex.set(index, call);
    }
    const blocks = [...this.#blockKind.entries()].sort(([left], [right]) => left - right);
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
      this.#stream.chunk({ type: "block-end", index, block });
    }
  }

  #appendToolLifecycle(session: Session, turn: number, step: number): void {
    // The tool lifecycle is written only here, after the assistant/message
    // that announces it: session-format V4 refuses a tool/call no earlier
    // assistant/message advertised, and rejects a step that closes with an
    // unresolved call. A call the product never settled (the turn was
    // cancelled mid-tool) therefore still gets one closing error result.
    for (const call of this.#toolCalls.values()) {
      session.append("tool/call", {
        turn,
        step,
        callId: ToolCallId(call.id),
        name: call.name,
        arguments: call.arguments,
      });
      const result = this.#toolResults.get(call.id);
      const isError = result?.isError ?? true;
      session.append(
        "tool/result",
        {
          turn,
          step,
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
}
