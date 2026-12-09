/**
 * Consolidated structural service contracts shared across `dsh-kagari` plugins.
 *
 * Centralizes host, shellout, sandbox, team, and scope-binding contracts so
 * plugins collaborate with full TypeScript strictness and without duplicated
 * local interface declarations or double-assertion casts.
 * @module plugins/lib/host-services
 */

import type {
  AdmissionServiceLike,
  AdmissionVerdictLike,
  AgentLike,
  Disposer,
  HostJobsServiceLike,
  HostShellEnvServiceLike,
  HostShellServiceLike,
  HostSubprocessServiceLike,
  JobHandleLike,
  JobReadResultLike,
  JobRingChunk,
  JobRingReadResult,
  JobRunOutcome,
  JobStartSpec,
  JobStreamChunk,
  JobStreamRead,
  JobViewLike,
  KagariContext,
  ObservedStreamLike,
  RawCollectedStreamLike,
  ShellProcessLike,
  ShellProcessResultLike,
  ShellSpecLike,
  SubprocessHandleLike,
  SubprocessStreamReader,
  ToolsServiceLike,
} from "../../types/dsh.ts";

export type {
  AdmissionServiceLike,
  AdmissionVerdictLike,
  HostJobsServiceLike,
  HostShellEnvServiceLike,
  HostShellServiceLike,
  HostSubprocessServiceLike,
  JobHandleLike,
  JobReadResultLike,
  JobRingChunk,
  JobRingReadResult,
  JobRunOutcome,
  JobStartSpec,
  JobStreamChunk,
  JobStreamRead,
  JobViewLike,
  ObservedStreamLike,
  RawCollectedStreamLike,
  ShellProcessLike,
  ShellProcessResultLike,
  ShellSpecLike,
  SubprocessHandleLike,
  SubprocessStreamReader,
};

/** Standard process output stream channel name. */
export type StreamName = "stdout" | "stderr";

/** One chunk or terminal settlement snapshot returned by a shellout host run. */
export interface ShelloutStreamPart {
  readonly stream?: StreamName;
  readonly dataBase64?: string;
  readonly nextOffset?: number;
  readonly settled?: boolean;
  readonly timedOut?: boolean;
  readonly signal?: string | null;
  readonly exitCode?: number | null;
}

/** One streamed watch event emitted by `shelloutHosts.watchRun`. */
export interface ShelloutWatchEvent extends ShelloutStreamPart {
  readonly stream: StreamName;
  readonly nextOffset: number;
}

/** Compact run summary returned by `shelloutHosts.listRuns`. */
export interface ShelloutRunSummary {
  readonly id: string;
  readonly state: string;
  readonly exitCode?: number | null;
}

/** Full run row returned by `shelloutHosts.listRuns` for session adoption. */
export interface ShelloutRunRow extends ShelloutRunSummary {
  readonly host: string;
  readonly command: unknown;
  readonly carrier?: string;
  readonly pty?: boolean;
  readonly owner?: string;
}

/** Structural contract for the optional `shelloutHosts` supervisor service. */
export interface ShelloutHostsServiceLike {
  readonly maxTimeoutMs?: number;
  isConnected?(): boolean;
  entryFor?(host: string): { readonly cwd?: string } | undefined;
  startOn(
    host: string,
    payload: Record<string, unknown>,
    options: { readonly owner?: string; readonly jobRef?: string },
  ): Promise<{ readonly runId?: string } | unknown>;
  startLocal?(
    payload: Record<string, unknown>,
    options: { readonly owner?: string; readonly jobRef?: string },
  ): Promise<{ readonly runId?: string } | unknown>;
  resizeRun?(options: {
    readonly runId: string;
    readonly cols: number;
    readonly rows: number;
  }): Promise<unknown>;
  watchRun?(options: {
    readonly runId: string;
    readonly streams: readonly StreamName[];
    readonly offsets: Record<StreamName, number>;
    readonly maxWaitMs: number;
    readonly signal?: AbortSignal;
  }): AsyncIterable<ShelloutWatchEvent>;
  readRun(options: {
    readonly runId: string;
    readonly stream: StreamName;
    readonly offset: number;
    readonly maxMs: number;
  }): Promise<ShelloutStreamPart>;
  listRuns?(options: {
    readonly owner?: string;
    readonly state: string;
  }): Promise<readonly ShelloutRunRow[]>;
  claimRun?(options: {
    readonly runId: string;
    readonly owner: string;
    readonly jobRef: string;
  }): Promise<unknown>;
  writeRun?(options: { readonly runId: string; readonly dataBase64: string }): Promise<number>;
  killRun?(runId: string): Promise<unknown> | unknown;
}

/** Structural contract for the optional `sandboxPolicy` service. */
export interface SandboxPolicyServiceLike {
  resolve?(options: { readonly session?: unknown }): unknown;
}

/** Structural contract for an Agent Teams task record. */
export interface TeamTaskLike {
  readonly id?: string | number;
  readonly revision?: number;
  readonly status?: string;
  readonly ownerName?: unknown;
  readonly ownerId?: string;
  readonly ready?: boolean;
  readonly blockedBy?: readonly string[];
  readonly subject?: string;
  readonly writeScopes?: readonly unknown[];
}

/** Structural contract for the optional `agentTeams` service. */
export interface AgentTeamsServiceLike {
  isEnabled?(agent: AgentLike): boolean;
  setEnabled?(agent: AgentLike, enabled: boolean, signal?: AbortSignal): Promise<unknown> | unknown;
  listTasks?(agent: AgentLike): readonly TeamTaskLike[];
  getTask?(parent: AgentLike, taskId: string): TeamTaskLike;
  updateTask?(
    parent: AgentLike,
    update: {
      readonly taskId: string | number;
      readonly expectedRevision: number;
      readonly action: "reassign" | "claim";
      readonly owner?: string;
    },
  ): Promise<{ readonly revision: number }>;
}

/** Structural contract for the optional `workingDirectory` service. */
export interface WorkingDirectoryServiceLike {
  ensure?(agent: AgentLike, signal?: AbortSignal): Promise<string>;
}

/**
 * Extended tools registry contract accepting typed tool definitions and
 * optional activation predicates.
 */
export type ExtendedToolsService = ToolsServiceLike;

/**
 * Per-scope listener ownership record shared by multi-preset watchers
 * (`job-watchdog`, `watchdog/stalled`) so duplicate preset scopes attach one
 * listener set and hand off ownership cleanly on teardown.
 */
export interface ScopeBinding {
  readonly callers: Set<KagariContext>;
  owner?: KagariContext;
  disposers: Disposer[];
}

/**
 * Assert that a required Cordis service injected on `ctx` is present.
 * @param service - injected service reference.
 * @param plugin - plugin name for diagnostic context.
 * @param serviceName - Cordis service name.
 */
export function requireService<T>(service: T | undefined, plugin: string, serviceName: string): T {
  if (service === undefined) {
    throw new Error(`${plugin}: ${serviceName} service is unavailable`);
  }
  return service;
}
