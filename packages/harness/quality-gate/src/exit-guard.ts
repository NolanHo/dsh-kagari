/**
 * `dsh-quality-gate/exit-guard` — single-owner premature-exit guard for running
 * direct subagents and optional local background jobs, plus `betterPtc` deadline
 * exemptions for `wait_agent` and `job_output`.
 *
 * Mountable inside ANY DSH preset OR globally at the Host bundle layer.
 * @module dsh-quality-gate/exit-guard
 */

import { randomUUID } from "node:crypto";
import Schema from "@deepseek-ai/schemastery";
import {
  type AgentLike,
  type GateContextLike,
  type GateScopeConfig,
  errorMessage,
  registerPtcDeadlineExemption,
  shouldApplyToAgent,
  unwrapVolatileValue,
} from "./scope.ts";

export const name = "dsh-exit-guard";

export const inject = [] as const;

/** Producer-owned notice source kind accepted by DSH session format v4+. */
export const NOTICE_SOURCE_KIND = "kagari-exit-guard";

/** Default wall-clock cap for one continuous blocking episode (30 minutes). */
export const DEFAULT_MAX_WAIT_MS = 1_800_000;

const JOB_TERMINAL = new Set(["completed", "killed", "failed"]);

export interface ExitGuardConfig {
  /** Enable premature turn-exit blocking. Defaults to `true`. */
  readonly enabled?: boolean;
  /**
   * Also block turn exit for running local background bash jobs. Defaults to
   * `false` (subagents only) per Wave 10 ablation (`-7.56% p=0.033`).
   */
  readonly guardJobs?: boolean;
  /** Maximum wall-clock duration (ms) to hold one blocking episode (`0` = unbounded). */
  readonly maxWaitMs?: number;
  /** Optional preset/role scope filter when mounted globally at the Host layer. */
  readonly scope?: GateScopeConfig;
}

export const Config = Schema.object({
  enabled: Schema.boolean().default(true).volatile(),
  guardJobs: Schema.boolean().default(false).volatile(),
  maxWaitMs: Schema.number()
    .min(0)
    .max(7_200_000)
    .step(60_000)
    .default(DEFAULT_MAX_WAIT_MS)
    .volatile(),
});

interface GuardJob {
  readonly id: string;
  readonly kind?: string;
  readonly label?: string;
  readonly status: string;
}

interface ActiveChild {
  readonly id: string;
  readonly label: string;
}

interface SubagentLifecycleInfo {
  readonly id?: string;
  readonly parentSessionId?: string;
  readonly name?: string;
  readonly label?: string;
}

interface TurnStoppingPayload {
  readonly agent?: AgentLike;
  readonly signal?: AbortSignal;
}

function readArmedGoal(ctx: GateContextLike, agent: AgentLike): boolean {
  const goals =
    typeof ctx.get === "function"
      ? (ctx.get("goals") as
          | { get?(a: AgentLike): { phase?: string; activation?: string } | undefined }
          | undefined)
      : undefined;
  if (goals === undefined || typeof goals.get !== "function") return false;
  const goal = goals.get(agent);
  return goal !== undefined && goal.phase === "active" && goal.activation === "armed";
}

function collectRunningJobs(ctx: GateContextLike, agent: AgentLike): GuardJob[] {
  const jobs =
    typeof ctx.get === "function"
      ? (ctx.get("jobs") as { list?(caller?: string): readonly GuardJob[] } | undefined)
      : undefined;
  if (jobs === undefined || typeof jobs.list !== "function") return [];
  return jobs.list(agent.id).filter((job) => !JOB_TERMINAL.has(job.status));
}

function buildGuardMessage(children: readonly ActiveChild[], jobs: readonly GuardJob[]) {
  // 中文：子代理或后台任务仍在运行时阻断过早结束回合，要求先用 wait_agent / job_output 回收。
  const lines: string[] = [
    "In-flight work is still running, so this turn cannot close yet:",
    ...children.map((child) => `  - subagent ${child.label} (${child.id})`),
    ...jobs.map(
      (job) =>
        `  - background job ${job.id}${job.label ? ` (${job.label})` : job.kind ? ` (${job.kind})` : ""}`,
    ),
    "",
  ];
  const actions: string[] = [];
  if (children.length > 0) {
    actions.push("wait for running subagents with `wait_agent` (or inspect via `list_agents`)");
  }
  if (jobs.length > 0) {
    actions.push(
      "collect background commands with `job_output` or stop unneeded ones with `job_kill`",
    );
  }
  lines.push(`Handle all in-flight work before finishing: ${actions.join("; ")}.`);
  const summaryParts: string[] = [];
  if (children.length > 0) summaryParts.push(`${children.length} running subagent(s)`);
  if (jobs.length > 0) summaryParts.push(`${jobs.length} running job(s)`);
  return {
    role: "user" as const,
    content: [{ type: "text" as const, text: lines.join("\n") }],
    source: {
      kind: NOTICE_SOURCE_KIND,
      form: "notice" as const,
      summary: `Turn held for ${summaryParts.join(" and ")}`,
    },
    id: randomUUID(),
  };
}

export function apply(ctx: GateContextLike, rawConfig: ExitGuardConfig = {}): void {
  // Always exempt blocking wait tools from PTC run_code deadlines when dsh-better-ptc is mounted.
  registerPtcDeadlineExemption(ctx, "wait_agent");
  registerPtcDeadlineExemption(ctx, "job_output");

  const readEnabled = () => unwrapVolatileValue<boolean>(rawConfig.enabled) !== false;
  const readGuardJobs = () => unwrapVolatileValue<boolean>(rawConfig.guardJobs) === true;
  const readMaxWaitMs = () => {
    const val = unwrapVolatileValue<number>(rawConfig.maxWaitMs);
    return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : DEFAULT_MAX_WAIT_MS;
  };

  /** parentSessionId -> Map<childId, ActiveChild>. */
  const runningChildren = new Map<string, Map<string, ActiveChild>>();
  /** parentSessionId -> timestamp when current continuous blocking episode began. */
  const guardedSince = new Map<string, number>();

  const trackStart = (rawInfo: unknown, rawParent: unknown): void => {
    const info = rawInfo as SubagentLifecycleInfo | undefined;
    const parent = rawParent as AgentLike | undefined;
    const childId = info?.id;
    const parentId = info?.parentSessionId ?? parent?.id;
    if (typeof childId !== "string" || typeof parentId !== "string") return;
    let map = runningChildren.get(parentId);
    if (map === undefined) {
      map = new Map();
      runningChildren.set(parentId, map);
    }
    map.set(childId, {
      id: childId,
      label: info?.name ?? info?.label ?? childId,
    });
  };

  const trackEnd = (rawInfo: unknown, rawParent: unknown): void => {
    const info = rawInfo as SubagentLifecycleInfo | undefined;
    const parent = rawParent as AgentLike | undefined;
    const childId = info?.id;
    if (typeof childId !== "string") return;
    const parentId = info?.parentSessionId ?? parent?.id;
    if (typeof parentId === "string") {
      const map = runningChildren.get(parentId);
      if (map !== undefined) {
        map.delete(childId);
        if (map.size === 0) runningChildren.delete(parentId);
      }
      return;
    }
    for (const [ownerId, map] of runningChildren.entries()) {
      if (map.delete(childId) && map.size === 0) {
        runningChildren.delete(ownerId);
      }
    }
  };

  const cleanupAgent = (rawPayload: unknown): void => {
    const record =
      rawPayload !== null && rawPayload !== undefined && typeof rawPayload === "object"
        ? (rawPayload as { readonly agent?: AgentLike; readonly id?: unknown })
        : undefined;
    const id =
      typeof record?.agent?.id === "string"
        ? record.agent.id
        : typeof record?.id === "string"
          ? record.id
          : undefined;
    if (id === undefined) return;
    runningChildren.delete(id);
    guardedSince.delete(id);
  };

  ctx.effect?.(() => {
    if (typeof ctx.on !== "function") return undefined;
    const offStart = ctx.on("subagent/start", trackStart);
    const offEnd = ctx.on("subagent/end", trackEnd);
    const offDisposed = ctx.on("agent/disposed", cleanupAgent);
    const offStopping = ctx.on("agent/turn-stopping", (rawPayload: unknown) => {
      if (!readEnabled()) return;
      const payload = rawPayload as TurnStoppingPayload | undefined;
      const agent = payload?.agent;
      if (agent === undefined || payload?.signal?.aborted) return;
      if (!shouldApplyToAgent(ctx, agent, rawConfig.scope, { allowSubagents: true })) return;
      try {
        if (readArmedGoal(ctx, agent)) {
          guardedSince.delete(agent.id);
          return;
        }
        const children = [...(runningChildren.get(agent.id)?.values() ?? [])];
        const jobs = readGuardJobs() ? collectRunningJobs(ctx, agent) : [];
        if (children.length === 0 && jobs.length === 0) {
          guardedSince.delete(agent.id);
          return;
        }
        const maxWaitMs = readMaxWaitMs();
        if (maxWaitMs > 0) {
          const since = guardedSince.get(agent.id) ?? Date.now();
          guardedSince.set(agent.id, since);
          if (Date.now() - since >= maxWaitMs) {
            guardedSince.delete(agent.id);
            ctx.logger?.warn?.(
              `dsh-exit-guard: released turn for ${agent.id} after ${maxWaitMs}ms (${children.length} subagent(s), ${jobs.length} job(s) still running)`,
            );
            return;
          }
        }
        agent.steer?.(buildGuardMessage(children, jobs));
      } catch (error) {
        ctx.logger?.warn?.(`dsh-exit-guard: skipped: ${errorMessage(error)}`);
      }
    });
    return () => {
      offStart?.();
      offEnd?.();
      offDisposed?.();
      offStopping?.();
      runningChildren.clear();
      guardedSince.clear();
    };
  }, "dsh-exit-guard.lifecycle");
}
