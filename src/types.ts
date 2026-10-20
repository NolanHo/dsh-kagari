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
	readonly systemPrompt?: string;
	readonly appendSystemPrompt?: string;
	readonly persona?: string;
	readonly skills?: readonly string[];
	readonly tools?: readonly string[];
	readonly model?: string;
	readonly reasoningEffort?: string;
}

/** Rendered prompt channels persisted with a child. */
export interface AgentPortPromptSnapshot {
	readonly system?: string;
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

declare module "@deepseek-ai/dsh-session/types" {
	interface PluginRecordMap {
		/** Safe-to-skip role-agnostic prompt envelope; never enters model history. */
		"plugin:agentport/prompt": AgentPortPromptRecord;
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
	readonly systemPrompt?: string;
	readonly appendSystemPrompt?: string;
	readonly persona?: string;
	readonly skills?: readonly string[];
	readonly tools?: readonly string[];
	readonly permissionMode?: string;
	readonly timeoutMs?: number;
	readonly disposeGraceMs?: number;
	readonly codexPath?: string;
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
			readonly kind: "usage";
			readonly inputTokens: number;
			readonly outputTokens: number;
			readonly cacheReadTokens?: number;
			readonly cacheWriteTokens?: number;
	  }
	| { readonly kind: "turn_end"; readonly stopReason: string };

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
	resume?(
		options: ProviderRuntimeOptions,
		remoteId: string,
		cwd: string,
	): Promise<ExternalSession>;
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
