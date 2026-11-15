import type { AssistantStreamFrame } from "@deepseek-ai/dsh-agent";
import { LlmAttemptId, type TokenUsage } from "@deepseek-ai/dsh-llm";
import type { AssistantStreamRecord } from "@deepseek-ai/dsh-llm/assistant-stream";
import type { StreamChunk } from "@deepseek-ai/dsh-llm/types";
import type { SessionId, SessionSeq } from "@deepseek-ai/dsh-session";

/**
 * Process-local live assistant stream. The same records are embedded in the
 * durable `assistant/message`, so reconnect/replay produces the same text.
 */
export class AssistantStreamBridge {
  readonly attemptId;
  readonly records: AssistantStreamRecord[] = [];
  readonly #emit: (frame: AssistantStreamFrame) => void;
  readonly #nextRevision: () => number;
  #index = 0;
  #ended = false;

  constructor(
    sessionId: SessionId,
    attempt: number,
    nextRevision: () => number,
    emit: (frame: AssistantStreamFrame) => void,
  ) {
    this.attemptId = LlmAttemptId(`${sessionId}:${attempt}`);
    this.#nextRevision = nextRevision;
    this.#emit = emit;
  }

  get ended(): boolean {
    return this.#ended;
  }

  start(turn: number, step: number): void {
    this.#emit({
      type: "start",
      attemptId: this.attemptId,
      revision: this.#nextRevision(),
      turn,
      step,
    });
  }

  chunk(chunk: StreamChunk): void {
    if (this.#ended) return;
    const time = Date.now();
    this.records.push({ type: "chunk", time, chunk });
    this.#emit({
      type: "chunk",
      attemptId: this.attemptId,
      revision: this.#nextRevision(),
      index: this.#index++,
      time,
      chunk,
    });
  }

  usage(usage: TokenUsage): void {
    this.chunk({ type: "usage", usage });
  }

  settle(seq: SessionSeq): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#emit({
      type: "end",
      attemptId: this.attemptId,
      revision: this.#nextRevision(),
      index: this.#index,
      outcome: { kind: "committed", eventType: "assistant/message", seq },
    });
  }

  abandon(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#emit({
      type: "end",
      attemptId: this.attemptId,
      revision: this.#nextRevision(),
      index: this.#index,
      outcome: { kind: "abandoned" },
    });
  }
}
