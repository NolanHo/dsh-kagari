import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { SessionId, type Session, type SessionEvent } from "@deepseek-ai/dsh-session";
import type { SessionData } from "@deepseek-ai/dsh-session-data";
import type { SubagentResult } from "@deepseek-ai/dsh-subagent";
import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { BridgeAgent } from "./bridge-agent.ts";
import type { AgentPortRegistry } from "./registry.ts";
import type {
  AgentPortChildRecord,
  AgentPortPromptSnapshot,
  AgentPortRuntimeSnapshot,
  AgentPortTerminalFact,
  ExternalAdapter,
  ProviderRuntimeOptions,
} from "./types.ts";

export interface AgentPortStartRequest {
  readonly adapter: ExternalAdapter;
  readonly runtime: ProviderRuntimeOptions;
  readonly parent: Agent;
  readonly task: string;
  readonly content?: readonly ContentBlock[];
  readonly prompt?: AgentPortPromptSnapshot;
  readonly label: string;
  readonly cwd?: string;
  readonly mode?: "one-shot" | "continuable";
  readonly harness?: string;
  readonly appendCatalog?: boolean;
  readonly deferPublication?: boolean;
  readonly signal?: AbortSignal;
}

export interface AgentPortStartResult {
  readonly childId: string;
  readonly adapter: string;
  readonly remoteId: string;
}

/** Outcome of an explicit {@link AgentPortService.release} request. */
export interface AgentPortReleaseResult {
  /** Whether this call stopped the resident product process now. */
  readonly released: boolean;
  /**
   * `released` — no resident process remains (this call or an earlier one);
   * `running` — release is armed and happens when the active turn settles;
   * `starting` — publication or a cold resume is in flight;
   * `native` — no AgentPort record exists for the id.
   */
  readonly state: "released" | "running" | "starting" | "native";
}

export interface AgentPortManagedStartResult {
  readonly childId: string;
  readonly remoteId: string;
  readonly result: Promise<SubagentResult>;
  readonly dispose: () => Promise<void>;
}

export interface LiveChild {
  readonly agent: BridgeAgent;
  record: AgentPortChildRecord;
  detachAgent: () => Promise<void> | void;
  detachSession: () => void;
  readonly data?: SessionData;
  readonly ready: Promise<void>;
  published: boolean;
  /** Admission/LRU clock: wall time of the last start, send, or settled turn. */
  lastActivityAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** Deferred publication timer when `deferPublication` is enabled. */
  publishTimer?: ReturnType<typeof setTimeout>;
  /** Idempotently cancels deferred publication and awaits full resource teardown. */
  cancelPrePublish?: (error: unknown) => Promise<void>;
  /** A managed run or explicit release asked to stop the process once settled. */
  releaseRequested?: boolean;
  /** A managed run was disposed before its deferred publication landed. */
  disposedBeforePublish?: boolean;
}

/**
 * Deployment knobs that shape a service's resident lifecycle. They travel as
 * one object so that adding a knob cannot silently shift a positional call
 * site; every field falls back to its own default here.
 */
export interface AgentPortLifecycleOptions {
  /** Release an idle resident process after this long; non-positive disables it. */
  readonly idleTimeoutMs?: number;
  /** Deployment facts appended to a capacity failure (adapters and harnesses). */
  readonly capacityHint?: () => string;
  /** Per-adapter resident ceilings layered on the global limit. */
  readonly adapterLimits?: ReadonlyMap<string, number>;
  /** Turn-level deadline handed to every child agent; non-positive disables it. */
  readonly turnWatchdogMs?: number;
}

/** Shared internal state and callbacks exposed to service sub-modules. */
export interface AgentPortServiceHost {
  readonly ctx: Context;
  readonly registry: AgentPortRegistry;
  readonly children: Map<string, LiveChild>;
  readonly adapters: ReadonlyMap<string, ExternalAdapter>;
  readonly runtimeFor: (id: string, harness?: string) => ProviderRuntimeOptions;
  readonly turnWatchdogMs: number;
  readonly starting: Set<Promise<unknown>>;
  readonly releasing: Map<string, Promise<void>>;
  readonly restoring: Map<string, Promise<LiveChild>>;
  readonly pendingSends: Map<string, number>;
  readonly releaseAfterRestore: Set<string>;
  isDisposed(): boolean;
  warn(message: string, error: unknown): void;
  admit(adapterId: string): Promise<number>;
  releaseReservation(reservation: number): void;
  clearIdleTimer(child: LiveChild): void;
  watchActivity(child: LiveChild): void;
  scheduleIdleRelease(child: LiveChild): void;
  afterSettlement(child: LiveChild, settledAt: number): Promise<void>;
  releaseWhenSettled(child: LiveChild): Promise<void>;
  releaseIfIdle(child: LiveChild): Promise<boolean>;
  refreshTerminal(child: LiveChild): Promise<void>;
  start(request: AgentPortStartRequest): Promise<AgentPortStartResult>;
  cancel(parent: Agent, childId: string, keepInbox?: boolean): void;
}

export function textBlocksText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

export function failureMessage(
  stopReason: AgentPortTerminalFact["stopReason"],
  reason: Extract<SessionEvent, { type: "turn/end" }>["data"]["reason"],
): string {
  if (stopReason === "error" && reason.kind === "error") return reason.error.message;
  if (stopReason === "completed") return "child produced no closing text";
  if (stopReason === "aborted") {
    if (reason.kind === "aborted") {
      const cause = reason.reason;
      return cause.kind === "hook" && cause.reason !== ""
        ? `child was interrupted: hook: ${cause.reason}`
        : `child was interrupted: ${cause.kind}`;
    }
    return "child was interrupted";
  }
  if (stopReason === "max-tokens") return "child reached its token ceiling";
  if (stopReason === "refusal") return "child declined the task";
  return `child ended with ${stopReason}`;
}

export function lastTurnStopReason(
  session: Session,
): "completed" | "aborted" | "error" | "max-tokens" | "refusal" {
  const events = session.snapshotEvents();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type !== "turn/end") continue;
    switch (event.data.reason.kind) {
      case "completed":
        return "completed";
      case "aborted":
        return "aborted";
      case "max-tokens":
        return "max-tokens";
      case "blocked":
        return "refusal";
      default:
        return "error";
    }
  }
  return "error";
}

export function resolveCwd(value: string | undefined, name: string): string {
  if (value === undefined || value.trim() === "") {
    throw new Error(
      `${name}: no working directory — delegate from a parent session with a cwd or configure one`,
    );
  }
  const resolved = isAbsolute(value) ? value : resolve(value);
  return resolved;
}

export function runtimeSnapshot(runtime: ProviderRuntimeOptions): AgentPortRuntimeSnapshot {
  return {
    ...(runtime.appendSystemPrompt === undefined
      ? {}
      : { appendSystemPrompt: runtime.appendSystemPrompt }),
    ...(runtime.model === undefined ? {} : { model: runtime.model }),
    ...(runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort }),
  };
}

export async function createChildSession(
  ctx: Context,
  parent: Agent,
  cwd: string,
): Promise<{ readonly data: SessionData; readonly session: Session }> {
  const childId = SessionId(randomUUID());
  const depth = (parent.session.header.delegationDepth ?? 0) + 1;
  const data = await ctx.sessionData.create(childId, {
    cwd,
    parentSession: parent.session.id,
    origin: "subagent",
    delegationDepth: depth,
  });
  try {
    const session = ctx.sessions.prepare(data, { mode: "create" });
    return { data, session };
  } catch (error: unknown) {
    await data.close().catch(() => undefined);
    throw error;
  }
}

export function appendSubagentCatalog(
  parent: Session,
  child: Session,
  label: string,
  mode: "one-shot" | "continuable" | "external",
): void {
  if (mode === "external") {
    parent.append("subagent/catalog", {
      version: 2,
      childId: child.id,
      childCreatedAt: child.header.createdAt,
      mode,
      label,
    });
    return;
  }
  parent.append("subagent/catalog", {
    version: 1,
    childId: child.id,
    childCreatedAt: child.header.createdAt,
    mode,
    label,
  });
}

export function computeTerminalFact(child: LiveChild): AgentPortTerminalFact | undefined {
  const events = child.agent.session.snapshotEvents();
  let lastEnd: (typeof events)[number] | undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type === "turn/end") {
      lastEnd = events[index];
      break;
    }
  }
  if (lastEnd === undefined || lastEnd.type !== "turn/end") return undefined;
  const stopReason = lastTurnStopReason(child.agent.session);
  const lastAssistant = events.findLast(
    (event) => event.type === "assistant/message" && event.data.turn === lastEnd.data.turn,
  );
  const output =
    lastAssistant?.type === "assistant/message"
      ? textBlocksText(lastAssistant.data.message.content)
      : "";
  const usage = lastAssistant?.type === "assistant/message" ? lastAssistant.data.usage : undefined;
  const failure =
    stopReason === "completed" && output.trim() !== ""
      ? undefined
      : { message: failureMessage(stopReason, lastEnd.data.reason) };
  return {
    childId: child.record.childId,
    sessionId: child.record.remoteId,
    outcome: failure === undefined ? "success" : "failure",
    stopReason,
    output,
    ...(failure === undefined ? {} : { failure }),
    turn: lastEnd.data.turn,
    ...(usage === undefined ? {} : { usage }),
    wallClockMs: Math.max(0, Date.now() - child.record.createdAt),
  };
}
