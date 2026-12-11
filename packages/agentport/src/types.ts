import type { ContentBlock, TokenUsage } from "@deepseek-ai/dsh-llm";
import type { ImageMediaType } from "@deepseek-ai/dsh-attachment";
import type { SubagentStopReason } from "@deepseek-ai/dsh-subagent";

/** Prompt content after attachment references are resolved for a product. */
export type ResolvedPromptPart =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image";
      readonly mediaType: ImageMediaType;
      readonly data: string;
      readonly name?: string;
      readonly bytes: number;
    }
  | {
      readonly type: "file";
      readonly name: string;
      readonly data: Uint8Array;
      readonly bytes: number;
    };

/** One durable terminal fact for an external child. */
export interface AgentPortTerminalFact {
  readonly childId: string;
  readonly sessionId: string;
  readonly outcome: "success" | "failure";
  readonly stopReason: SubagentStopReason;
  readonly output: string;
  readonly failure?: { readonly message: string };
  readonly turn?: number;
  readonly usage?: TokenUsage;
  readonly wallClockMs?: number;
}

/** Runtime fields that are durable for a child and re-applied on resume. */
export interface AgentPortRuntimeSnapshot {
  readonly appendSystemPrompt?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
}

/** Rendered prompt channels persisted with a child. */
export interface AgentPortPromptSnapshot {
  readonly appendSystem?: string;
  readonly user: readonly ContentBlock[];
}

/** Per-call AgentPort options carried through the host AgentOptions field. */
export interface AgentPortRunOptions extends AgentPortRuntimeSnapshot {
  readonly harness?: string;
  readonly label?: string;
}

export interface AgentPortPromptRecord {
  readonly prompt: AgentPortPromptSnapshot;
  readonly runtime?: AgentPortRuntimeSnapshot;
  readonly harness?: string;
}

/**
 * Non-model-visible liveness fact appended while an external turn is active.
 * KAGARI's read path folds event times, so this keeps a long reasoning turn
 * from looking stalled without adding a parallel liveness service.
 */
export interface AgentPortActivityRecord {
  readonly at: number;
  readonly kind: "text" | "thinking" | "tool";
}

declare module "@deepseek-ai/dsh-session/types" {
  interface PluginRecordMap {
    /** Safe-to-skip role-agnostic prompt envelope; never enters model history. */
    "plugin:agentport/prompt": AgentPortPromptRecord;
    /** Throttled turn activity; never enters model history. */
    "plugin:agentport/activity": AgentPortActivityRecord;
  }
}

/** One durable child owned by AgentPort. */
export interface AgentPortChildRecord {
  readonly childId: string;
  readonly mode?: "one-shot" | "continuable";
  readonly parentId: string;
  readonly adapter: string;
  readonly remoteId: string;
  readonly cwd: string;
  readonly label: string;
  readonly createdAt: number;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly harness?: string;
  readonly prompt?: AgentPortPromptSnapshot;
  readonly runtime?: AgentPortRuntimeSnapshot;
  readonly terminal?: AgentPortTerminalFact;
}

/** Per-provider deployment options. */
export interface ProviderRuntimeOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly appendSystemPrompt?: string;
  readonly permissionMode?: string;
  /** Startup and control-request deadline; adapters apply their own default. */
  readonly timeoutMs?: number;
  /** Codex `turn/start` acknowledgement deadline; defaults to 60s. */
  readonly turnStartTimeoutMs?: number;
  /** Codex inactivity deadline between notifications; 0 disables it. */
  readonly turnIdleTimeoutMs?: number;
  readonly disposeGraceMs?: number;
  readonly codexPath?: string;
  /** Opt-in flag enabling Codex experimental dynamic tool callbacks when handlers are registered. */
  readonly enableDynamicTools?: boolean;
}

/** Product-supplied failure detail for a terminal turn. */
export interface AgentPortTurnError {
  readonly message: string;
  readonly codexErrorInfo?: unknown;
  readonly additionalDetails?: string;
  readonly willRetry?: boolean;
  readonly httpStatusCode?: number;
}

/** Live in-flight progress snapshot exposed by {@link BridgeAgent} while a turn runs. */
export interface AgentPortLiveToolEntry {
  readonly id: string;
  readonly name: string;
  readonly status: "running" | "ok" | "error";
  readonly startedAt: number;
  readonly finishedAt?: number;
}

export interface AgentPortLiveProgress {
  readonly turn: number;
  readonly turnStartedAt: number;
  readonly phase: string;
  readonly phaseStartedAt: number;
  readonly lastActivityAt: number;
  readonly lastActivityKind?: "text" | "thinking" | "tool";
  readonly textChars: number;
  readonly reasoningChars: number;
  readonly toolCallCount: number;
  readonly toolErrorCount: number;
  readonly eventCount: number;
  readonly recentTools: readonly AgentPortLiveToolEntry[];
  readonly textTail: string;
  readonly reasoningTail: string;
  readonly lastNote?: { readonly message: string; readonly at: number };
}

/** One normalized event emitted by an external agent adapter. */
export type ExternalEvent =
  | { readonly kind: "text_delta"; readonly text: string }
  | { readonly kind: "thinking_delta"; readonly text: string }
  | {
      readonly kind: "tool_start";
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
    }
  | { readonly kind: "tool_update"; readonly id: string; readonly output: string }
  | {
      readonly kind: "tool_end";
      readonly id: string;
      readonly output: string;
      readonly isError: boolean;
    }
  | {
      readonly kind: "status_note";
      readonly message: string;
      readonly level?: "info" | "warn";
    }
  | {
      readonly kind: "usage";
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cacheReadTokens?: number;
      readonly cacheWriteTokens?: number;
    }
  | {
      readonly kind: "turn_end";
      readonly stopReason: string;
      /** Present when the product ended the turn as failed or interrupted. */
      readonly error?: AgentPortTurnError;
    };

/** One live external runtime session. */
export interface ExternalSession {
  /** Durable product-side session identity used for resume. */
  remoteId: string;
  readonly cwd: string;
}

/** Product adapter contract. */
export interface ExternalAdapter {
  /** Stable adapter id (`omp`, `codex`, `claude`). */
  readonly id: string;
  /** Human-facing product name. */
  readonly label: string;
  /** Whether the adapter accepts a per-run model id. */
  readonly supportsModel?: boolean;
  /** Whether the configured executable exists and is usable. */
  available(options: ProviderRuntimeOptions): Promise<boolean>;
  /** Spawn or attach a product session. */
  start(options: ProviderRuntimeOptions, cwd: string): Promise<ExternalSession>;
  /** Reattach a persisted product session after a process restart. */
  resume?(options: ProviderRuntimeOptions, remoteId: string, cwd: string): Promise<ExternalSession>;
  /**
   * Whether the product process behind a live session still exists. Adapters
   * that cannot observe process health omit this method; the service then
   * keeps its normal idle-release policy.
   */
  isAlive?(session: ExternalSession): boolean;
  /** Run one prompt turn and stream normalized events. */
  prompt(
    session: ExternalSession,
    content: readonly ContentBlock[],
    signal: AbortSignal,
    options: ProviderRuntimeOptions,
  ): AsyncIterable<ExternalEvent>;
  /** Cancel the active turn without destroying the product session. */
  cancel(session: ExternalSession): Promise<void>;
  /** Terminate the product process and release its resources. */
  dispose(session: ExternalSession): Promise<void>;
}
