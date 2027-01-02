/**
 * Shared session-scope, Supermesh role detection, live worktree CWD resolution,
 * and `dsh-better-ptc` deadline-exemption helpers for `dsh-quality-gate`.
 *
 * Completely decoupled from `dsh-supermesh`: detects Supermesh roles solely via
 * runtime preset identity (`reception` / `orchestrator` / `manager`) and the
 * `Symbol.for("dsh-supermesh.worker-session-hints")` marker set so quality gates
 * can be mounted safely either inside a preset OR globally at the Host root.
 * @module dsh-quality-gate/scope
 */

export type Disposer = () => void;

export type SupermeshRole = "reception" | "orchestrator" | "manager" | "worker";

export interface GateScopeConfig {
  /** Only activate on these preset IDs when mounted globally (empty = all non-excluded presets). */
  readonly includePresets?: readonly string[];
  /** Skip these preset IDs when mounted globally (default: `["chat"]`). */
  readonly excludePresets?: readonly string[];
  /**
   * Which Supermesh roles this gate enforces when Supermesh is active
   * (default: `["worker"]` so `reception`/`orchestrator`/`manager` are never obstructed).
   */
  readonly supermeshRoles?: readonly SupermeshRole[];
}

export interface SessionHeaderLike {
  readonly id?: string;
  readonly cwd?: string;
  readonly parentSession?: string;
  readonly delegationDepth?: number;
  readonly agentPreset?: string;
  readonly presetId?: string;
  readonly [key: string]: unknown;
}

export interface SessionEventLike {
  readonly type: string;
  readonly seq?: number;
  readonly time?: number;
  readonly data?: Record<string, unknown>;
}

export interface SessionLike {
  readonly id?: string;
  readonly header?: SessionHeaderLike;
  snapshotEvents?(): readonly SessionEventLike[];
  requestHeader?(): {
    readonly config?: { readonly provider?: string; readonly model?: string };
  };
}

export interface AgentLike {
  readonly id: string;
  readonly ctx?: unknown;
  readonly options?: {
    readonly provider?: string;
    readonly model?: string;
  };
  readonly session?: SessionLike;
  steer?(message: unknown): void;
}

export interface ContentBlockLike {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface ToolResultLike {
  readonly content?: readonly ContentBlockLike[];
  readonly value?: unknown;
  readonly isError?: boolean;
  readonly meta?: Record<string, unknown>;
}

export interface ToolDefinitionLike {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: Record<string, unknown>;
  execute(args: Record<string, unknown>, exec: Record<string, unknown>): unknown;
}

export interface ToolExecLike {
  readonly agent?: AgentLike;
  readonly session?: SessionLike;
  readonly name?: string;
  readonly callId?: string;
  readonly arguments?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface BetterPtcServiceLike {
  register(toolName: string): Disposer;
}

export interface GateContextLike {
  readonly tools?: {
    getAll?(): readonly ToolDefinitionLike[];
    definitions?(): readonly ToolDefinitionLike[];
  };
  readonly llm?: unknown;
  readonly betterPtc?: BetterPtcServiceLike;
  readonly logger?: {
    debug?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
  };
  get?(service: string): unknown;
  inject?(deps: readonly string[], callback: (ctx: GateContextLike) => void): unknown;
  on?(
    event: string,
    listener: (...args: never[]) => unknown,
    options?: { prepend?: boolean },
  ): Disposer;
  effect?(run: () => Disposer | void, label?: string): unknown;
}

const SUPERMESH_CONTROL_ROLES: ReadonlySet<string> = new Set([
  "reception",
  "orchestrator",
  "manager",
]);
export const SUPERMESH_WORKER_HINTS_SYMBOL = Symbol.for("dsh-supermesh.worker-session-hints");
const DEFAULT_SUPERMESH_ROLES: ReadonlySet<SupermeshRole> = new Set(["worker"]);
const DEFAULT_EXCLUDE_PRESETS: ReadonlySet<string> = new Set(["chat"]);

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Unwrap Cordis Loader `Volatile<T>` handles (`{ get(): T }`) transparently. */
export function unwrapVolatileValue<T>(value: unknown): T | undefined {
  if (
    value !== null &&
    typeof value === "object" &&
    "get" in value &&
    typeof (value as { readonly get?: unknown }).get === "function"
  ) {
    return (value as { get(): T }).get();
  }
  return value as T | undefined;
}

/** Whether a session/agent id belongs to a `dsh-mnemon` background agent. */
export function isMnemonAgentId(id: unknown): id is string {
  return typeof id === "string" && id.startsWith("mnemon-");
}

/** Whether `agent` is managed by `dsh-mnemon` (or is a child of a Mnemon review owner). */
export function isMnemonManagedAgent(agent: unknown): boolean {
  if (agent === undefined || agent === null || typeof agent !== "object") return false;
  const candidate = agent as Partial<AgentLike>;
  const id = typeof candidate.id === "string" ? candidate.id : candidate.session?.header?.id;
  if (isMnemonAgentId(id)) return true;
  return isMnemonAgentId(candidate.session?.header?.parentSession);
}

/** Whether `agent` is a delegated subagent child rather than a root/worker session. */
export function isSubagent(agent: AgentLike): boolean {
  const header = agent.session?.header;
  if (typeof header?.delegationDepth === "number" && header.delegationDepth > 0) return true;
  if (typeof header?.parentSession === "string" && header.parentSession !== "") return true;
  return false;
}

/** Resolve the active preset id for `agent` via `agentPresets.composedPreset` or session header. */
export function resolveAgentPresetId(ctx: GateContextLike, agent: AgentLike): string | undefined {
  const registry = ctx.get?.("agentPresets") as
    | { composedPreset?(agentCtx: unknown): string | undefined }
    | undefined;
  const composed =
    agent.ctx !== undefined && typeof registry?.composedPreset === "function"
      ? registry.composedPreset(agent.ctx)
      : undefined;
  if (typeof composed === "string" && composed.trim() !== "") return composed.trim();
  const headerPreset = agent.session?.header?.agentPreset ?? agent.session?.header?.presetId;
  return typeof headerPreset === "string" && headerPreset.trim() !== ""
    ? headerPreset.trim()
    : undefined;
}

/**
 * Detect whether `agent` is one of Supermesh's four roles (`reception`,
 * `orchestrator`, `manager`, `worker`), or `undefined` for ordinary sessions.
 */
export function detectSupermeshRole(
  ctx: GateContextLike,
  agent: AgentLike,
): SupermeshRole | undefined {
  const preset = resolveAgentPresetId(ctx, agent);
  if (preset !== undefined && SUPERMESH_CONTROL_ROLES.has(preset)) {
    return preset as SupermeshRole;
  }
  const hints = (globalThis as Record<symbol, unknown>)[SUPERMESH_WORKER_HINTS_SYMBOL];
  const sessionId = agent.session?.id ?? agent.id ?? agent.session?.header?.id;
  if (hints instanceof Set && typeof sessionId === "string" && hints.has(sessionId)) {
    return "worker";
  }
  return undefined;
}

/** Convenience predicate for Supermesh Worker sessions. */
export function isSupermeshWorkerAgent(ctx: GateContextLike, agent: AgentLike): boolean {
  return detectSupermeshRole(ctx, agent) === "worker";
}

/**
 * Resolve the effective working directory of `agent`, preferring the live
 * `ctx.workingDirectory.get(agent.session)` (crucial for Supermesh Workers
 * switched into a git worktree) before falling back to `session.header.cwd`.
 */
export function resolveAgentCwd(ctx: GateContextLike, agent: AgentLike): string {
  const wd = ctx.get?.("workingDirectory") as
    | { get?(session: unknown): string | undefined }
    | undefined;
  if (agent.session !== undefined && typeof wd?.get === "function") {
    try {
      const liveDir = wd.get(agent.session);
      if (typeof liveDir === "string" && liveDir.trim() !== "") return liveDir;
    } catch {
      // Fall through to header cwd.
    }
  }
  const headerCwd = agent.session?.header?.cwd;
  if (typeof headerCwd === "string" && headerCwd.trim() !== "") return headerCwd;
  return process.cwd();
}

/**
 * Decide whether a quality gate should enforce on `agent` given optional scope filters.
 * Always skips `dsh-mnemon` background agents and (by default) delegated subagents
 * and Supermesh control-plane roles (`reception`/`orchestrator`/`manager`).
 */
export function shouldApplyToAgent(
  ctx: GateContextLike,
  agent: AgentLike,
  scope?: GateScopeConfig,
  options?: { readonly allowSubagents?: boolean },
): boolean {
  if (isMnemonManagedAgent(agent)) return false;
  if (options?.allowSubagents !== true && isSubagent(agent)) return false;

  const role = detectSupermeshRole(ctx, agent);
  if (role !== undefined) {
    const allowedRoles =
      scope?.supermeshRoles !== undefined
        ? new Set<SupermeshRole>(scope.supermeshRoles)
        : DEFAULT_SUPERMESH_ROLES;
    return allowedRoles.has(role);
  }

  const preset = resolveAgentPresetId(ctx, agent);
  if (scope?.includePresets !== undefined && scope.includePresets.length > 0) {
    return preset !== undefined && scope.includePresets.includes(preset);
  }
  if (preset !== undefined) {
    const excluded =
      scope?.excludePresets !== undefined
        ? new Set<string>(scope.excludePresets)
        : DEFAULT_EXCLUDE_PRESETS;
    if (excluded.has(preset)) return false;
  }
  return true;
}

function resolveBetterPtc(scope: GateContextLike): BetterPtcServiceLike | undefined {
  const candidate: unknown =
    typeof scope.get === "function" ? scope.get("betterPtc") : scope.betterPtc;
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    "register" in candidate &&
    typeof (candidate as { readonly register?: unknown }).register === "function"
  ) {
    return candidate as BetterPtcServiceLike;
  }
  return undefined;
}

/**
 * Register `toolName` with optional `ctx.betterPtc` so PTC `run_code` pauses
 * its elapsed wall-clock deadline while the tool (e.g. `wait_agent`,
 * `job_output`, or gated `report`) is in flight.
 */
export function registerPtcDeadlineExemption(ctx: GateContextLike, toolName: string): void {
  const attach = (target: GateContextLike, ptc: BetterPtcServiceLike): void => {
    const register = (): Disposer => ptc.register(toolName);
    if (typeof target.effect === "function") {
      target.effect(register, `ptc-exempt:${toolName}`);
    } else if (typeof ctx.effect === "function") {
      ctx.effect(register, `ptc-exempt:${toolName}`);
    } else {
      register();
    }
  };

  if (typeof ctx.inject === "function") {
    ctx.inject(["betterPtc"], (scope) => {
      const ptc = resolveBetterPtc(scope);
      if (ptc === undefined) return;
      attach(scope, ptc);
    });
    return;
  }

  const ptc = resolveBetterPtc(ctx);
  if (ptc !== undefined) attach(ctx, ptc);
}
