/**
 * Shared narrow structural TypeScript contracts for DSH Host & Cordis seams
 * consumed by `dsh-kagari` plugins.
 *
 * Kept local to `packages/kagari` so `dsh-kagari` preserves a minimal peer
 * surface against pre-stable upstream `@deepseek-ai/dsh-*` sub-packages while
 * enforcing full `strict: true` checking across all preset plugins.
 *
 * 中文说明：集中定义 `dsh-kagari` 预设插件依赖的 Cordis 与 DSH 宿主窄接口类型，
 * 在不膨胀 `peerDependencies` 的前提下为全部插件提供严格 TypeScript 类型检查。
 * @module types/dsh
 */

export type Disposer = () => void;

export interface CancellationSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener?(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener?(type: "abort", listener: () => void): void;
  throwIfAborted?(): void;
}

export interface SessionHeaderLike {
  readonly id?: string;
  readonly parentSession?: string;
  readonly cwd?: string;
  readonly origin?: string;
  readonly delegationDepth?: number;
  readonly title?: string;
  readonly label?: string;
  readonly tier?: string;
  readonly role?: string;
  readonly [key: string]: unknown;
}

export interface SessionEventLike {
  readonly type?: string;
  readonly seq?: number;
  readonly time?: number;
  readonly data?: Record<string, unknown>;
}

export interface SessionLike {
  readonly id?: string;
  readonly seq?: number;
  readonly header?: SessionHeaderLike;
  readonly inheritedEventCount?: number;
  append?(type: string, data: Record<string, unknown>): unknown;
  snapshotEvents?(from?: number, to?: number): readonly SessionEventLike[];
  requestContext?(): { readonly provider?: string } | undefined;
}

export interface ContentBlockLike {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface PluginNoticeMessage {
  readonly role: "user";
  readonly id: string;
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
  readonly source: {
    readonly kind: string;
    readonly form: "notice";
    readonly summary: string;
  };
}

export interface LiveProgressSnapshotLike {
  readonly turn?: number;
  readonly turnStartedAt: number;
  readonly phase: string;
  readonly phaseStartedAt: number;
  readonly lastActivityAt: number;
  readonly lastActivityKind?: string;
  readonly textChars: number;
  readonly reasoningChars: number;
  readonly toolCallCount: number;
  readonly toolErrorCount: number;
  readonly eventCount: number;
  readonly recentTools: readonly {
    readonly id: string;
    readonly name: string;
    readonly status: "running" | "ok" | "error";
    readonly startedAt: number;
    readonly finishedAt?: number;
  }[];
  readonly textTail: string;
  readonly reasoningTail: string;
  readonly lastNote?: { readonly message: string; readonly at: number };
}

export interface InboxMessageLike {
  readonly id?: unknown;
  readonly source?: {
    readonly kind?: unknown;
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

export interface AgentInboxLike {
  readonly nextStep?: readonly InboxMessageLike[];
  readonly nextTurn?: readonly InboxMessageLike[];
  remove?(messageId: string): boolean | void;
}

export interface AgentLike {
  readonly id: string;
  status?: string;
  readonly session?: SessionLike;
  readonly options?: Record<string, unknown>;
  readonly adapter?: { readonly id?: string };
  readonly ctx?: KagariContext;
  readonly inbox?: AgentInboxLike;
  liveProgress?(): LiveProgressSnapshotLike | undefined;
  followup?(message: unknown): unknown;
  inject?(message: unknown): unknown;
  cancel?(cause?: unknown, options?: unknown): unknown;
  waitIdle?(signal?: AbortSignal | CancellationSignal): Promise<unknown>;
  [key: string]: unknown;
}

export interface AgentRegistryLike {
  get(id: string): AgentLike | undefined;
  list?(): Iterable<AgentLike>;
  create?(options: Record<string, unknown>): Promise<AgentLike>;
  dispose?(id: string): Promise<void> | void;
}

export interface SubagentEntry {
  readonly id: string;
  readonly depth?: number;
  readonly parentId?: string;
  readonly mode?: string;
  readonly source?: string;
  readonly activity?: string;
  readonly label?: string;
  readonly name?: string;
  readonly path?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly lastActivityAt?: number;
  readonly lastActivityKind?: string;
  readonly [key: string]: unknown;
}

export interface SubagentProviderLike {
  readonly id?: string;
  readonly capabilities?: Record<string, unknown>;
}

export interface SubagentServiceLike {
  startActivation(spec: Record<string, unknown>): Promise<Record<string, unknown>>;
  getProvider?(id: string): SubagentProviderLike | undefined;
  listProviders?(): readonly SubagentProviderLike[];
  listChildren?(parentId: string, signal?: CancellationSignal): Promise<readonly SubagentEntry[]>;
  listDescendants?(
    parentId: string,
    signal?: CancellationSignal,
  ): Promise<readonly SubagentEntry[]>;
  resolveName?(
    caller: AgentLike,
    name: string,
    signal?: CancellationSignal,
  ): Promise<string | undefined>;
  sendMessage?(...args: unknown[]): Promise<unknown>;
  interrupt?(...args: unknown[]): Promise<unknown>;
}

export interface SessionPersistenceHandleLike {
  readonly inheritedEventCount?: number;
  readonly session?: { readonly inheritedEventCount?: number };
  read(
    from?: number,
    limit?: number,
    options?: { readonly signal?: CancellationSignal },
  ): Promise<{ readonly events: readonly SessionEventLike[] }>;
  close(): Promise<void> | void;
}

export interface SessionPersistenceLike {
  open(
    id: string,
    mode: "read" | "write",
    options?: { readonly signal?: CancellationSignal },
  ): Promise<SessionPersistenceHandleLike>;
  stat?(id: string, options?: { readonly signal?: CancellationSignal }): Promise<unknown>;
}

export interface SessionTitleServiceLike {
  set?(session: unknown, title: string): Promise<unknown> | unknown;
  rename?(session: unknown, title: string): { readonly title?: string };
}

export interface JobRecordLike {
  readonly id: string;
  readonly kind?: string;
  readonly status?: string;
  readonly owner?: string;
  readonly detail?: string;
  readonly held?: boolean;
  readonly exitCode?: number | null;
  readonly startedAt?: number;
  readonly settledAt?: number;
  readonly [key: string]: unknown;
}

export interface JobEventLike {
  readonly type: string;
  readonly id?: string;
  readonly job?: JobRecordLike;
  readonly chunk?: string;
  readonly [key: string]: unknown;
}

export interface JobsServiceLike {
  start?(spec: Record<string, unknown>): Promise<string> | string;
  get?(id: string, owner?: string): JobRecordLike | undefined;
  list?(owner?: string): readonly JobRecordLike[];
  kill?(id: string, owner?: string): Promise<unknown> | unknown;
  read?(id: string, options?: Record<string, unknown>): Promise<unknown> | unknown;
  wait?(id: string, options?: Record<string, unknown>): Promise<unknown> | unknown;
  attachController?(id: string, controller: Record<string, unknown>): Disposer;
  events?: {
    subscribe(options: Record<string, unknown>, listener: (event: JobEventLike) => void): Disposer;
  };
  [key: string]: unknown;
}

export interface ToolExecLike {
  readonly agent?: AgentLike;
  readonly session?: SessionLike;
  readonly name?: string;
  readonly callId?: string;
  readonly arguments?: Record<string, unknown>;
  readonly signal?: AbortSignal;
  readonly reportProgress?: (progress: unknown) => void;
  readonly [key: string]: unknown;
}

export interface ToolResultLike {
  readonly content?: readonly ContentBlockLike[];
  readonly value?: unknown;
  readonly isError?: boolean;
  readonly [key: string]: unknown;
}

export interface ToolDefinitionLike {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: Record<string, unknown>;
  readonly output?: { readonly schema?: Record<string, unknown> };
  readonly when?: (context: unknown) => boolean;
  execute(args: Record<string, unknown>, exec: ToolExecLike): Promise<unknown> | unknown;
}

export interface ToolsServiceLike {
  register(definition: ToolDefinitionLike, options?: Record<string, unknown>): Disposer;
  getAll?(): readonly ToolDefinitionLike[];
  definitions?(): readonly ToolDefinitionLike[];
  restrict?(...args: unknown[]): Disposer | undefined;
  setRoot?(...args: unknown[]): unknown;
  [key: string]: unknown;
}

export interface SystemPromptServiceLike {
  section(definition: Record<string, unknown>): Disposer;
  getSectionOrder?(id: string): number | undefined;
  [key: string]: unknown;
}

export interface KagariLoggerLike {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
  debug?(...args: unknown[]): void;
}

export interface KagariContext {
  readonly root?: KagariContext;
  readonly agents?: AgentRegistryLike;
  readonly subagents?: SubagentServiceLike;
  readonly tools?: ToolsServiceLike;
  readonly jobs?: JobsServiceLike;
  readonly sessionPersistence?: SessionPersistenceLike;
  readonly sessionTitle?: SessionTitleServiceLike;
  readonly systemPrompt?: SystemPromptServiceLike;
  readonly workingDirectory?: { ensure(agent: AgentLike, signal?: AbortSignal): Promise<string> };
  readonly skills?: {
    snapshot?(...args: unknown[]): Promise<{
      readonly skills: readonly Record<string, unknown>[];
      readonly complete?: boolean;
    }>;
    list?(...args: unknown[]): Promise<readonly Record<string, unknown>[]>;
    register?(...args: unknown[]): Disposer;
    [key: string]: unknown;
  };
  readonly fs?: Record<string, unknown>;
  readonly shell?: Record<string, unknown>;
  readonly shellEnv?: { resolve?(...args: unknown[]): Record<string, string | undefined> };
  readonly web?: Record<string, unknown>;
  readonly agentPresets?: {
    register(definition: Record<string, unknown>): Promise<Disposer> | Disposer;
  };
  readonly kagariAdmission?: {
    judge(input: Record<string, unknown>): unknown;
    readonly rules?: readonly unknown[];
    [key: string]: unknown;
  };
  readonly logger?: KagariLoggerLike;
  get?(name: string): unknown;
  set?(name: string, value: unknown): void;
  provide?(name: string, value: unknown): Disposer | void;
  on?(
    event: string,
    listener: (...args: never[]) => unknown,
    options?: { readonly prepend?: boolean },
  ): Disposer;
  once?(event: string, listener: (...args: never[]) => unknown): Disposer;
  waterfall?(event: string, listener: (...args: never[]) => unknown): Disposer;
  effect?(run: () => Disposer | void, label?: string): Disposer;
  inject?(deps: readonly string[], callback: (ctx: KagariContext) => unknown): Disposer | void;
  plugin?(plugin: unknown, config?: unknown): Promise<unknown> | unknown;
  [key: string]: unknown;
}
