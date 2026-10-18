import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { ImageMediaType } from "@deepseek-ai/dsh-attachment";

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
}

/** Per-provider deployment options. */
export interface ProviderRuntimeOptions {
	readonly command: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly cwd?: string;
	readonly model?: string;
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
