/**
 * `kagari-exit-guard` — single-owner premature-exit guard for running direct
 * subagents and local background jobs, plus `betterPtc` deadline exemptions
 * for `wait_agent` and `job_output`.
 *
 * Design principles (docs/HARNESS_DESIGN.md):
 * - Single `agent/turn-stopping` owner: intercepts turn closure only when this
 *   agent still has running direct subagents (`subagent/start`/`subagent/end`)
 *   or non-terminal local background jobs (`ctx.get("jobs").list(agent.id)`).
 * - Yields to `dsh-better-goal` when the agent has an armed active goal, so
 *   goal-round waiting and turn exit guarding never double-wait.
 * - Bounded wait escape hatch (`maxWaitMs`, default 30m; `0` = unbounded) per
 *   blocking episode; user interruption (`signal.aborted`) always escapes.
 * - Fail-open on query errors: a guard must never wedge a healthy session.
 * - Registers `wait_agent` and `job_output` with optional `ctx.betterPtc` so
 *   blocking waits inside `kagari-ptc` `run_code` do not consume the PTC timer.
 * @module plugins/exit-guard
 */

import { randomUUID } from "node:crypto";
import type { AgentLike, KagariContext } from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";
import { isMnemonManagedAgent } from "../lib/mnemon.ts";
import { registerPtcDeadlineExemption } from "../lib/ptc-exempt.ts";

export const name = "kagari-exit-guard";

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
   * `false` (subagents only) per Wave 10 ablation (`-7.56% p=0.033` when
   * blocking legitimate persistent local services/daemons).
   */
  readonly guardJobs?: boolean;
  /**
   * Maximum wall-clock duration (ms) to hold one blocking episode before
   * allowing the turn to finish. `0` disables the timeout. Defaults to 30m.
   */
  readonly maxWaitMs?: number;
}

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
  readonly agent?: AgentLike & { steer?(message: unknown): void };
  readonly signal?: AbortSignal;
}

function readArmedGoal(ctx: KagariContext, agent: AgentLike): boolean {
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

function collectRunningJobs(ctx: KagariContext, agent: AgentLike): GuardJob[] {
  const jobs =
    typeof ctx.get === "function"
      ? (ctx.get("jobs") as { list?(caller?: string): readonly GuardJob[] } | undefined)
      : undefined;
  if (jobs === undefined || typeof jobs.list !== "function") return [];
  return jobs.list(agent.id).filter((job) => !JOB_TERMINAL.has(job.status));
}

function buildGuardMessage(children: readonly ActiveChild[], jobs: readonly GuardJob[]) {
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

export function apply(ctx: KagariContext, config: ExitGuardConfig = {}): void {
  // Always exempt blocking wait tools from PTC run_code deadlines when dsh-better-ptc is mounted.
  registerPtcDeadlineExemption(ctx, "wait_agent");
  registerPtcDeadlineExemption(ctx, "job_output");

  if (config.enabled === false) return;
  const guardJobs = config.guardJobs === true;
  const maxWaitMs =
    typeof config.maxWaitMs === "number" &&
    Number.isFinite(config.maxWaitMs) &&
    config.maxWaitMs >= 0
      ? config.maxWaitMs
      : DEFAULT_MAX_WAIT_MS;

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
      const payload = rawPayload as TurnStoppingPayload | undefined;
      const agent = payload?.agent;
      if (agent === undefined || payload?.signal?.aborted) return;
      if (isMnemonManagedAgent(agent)) return;
      try {
        if (readArmedGoal(ctx, agent)) {
          guardedSince.delete(agent.id);
          return;
        }
        const children = [...(runningChildren.get(agent.id)?.values() ?? [])];
        const jobs = guardJobs ? collectRunningJobs(ctx, agent) : [];
        if (children.length === 0 && jobs.length === 0) {
          guardedSince.delete(agent.id);
          return;
        }
        if (maxWaitMs > 0) {
          const since = guardedSince.get(agent.id) ?? Date.now();
          guardedSince.set(agent.id, since);
          if (Date.now() - since >= maxWaitMs) {
            guardedSince.delete(agent.id);
            ctx.logger?.warn?.(
              `kagari-exit-guard: released turn for ${agent.id} after ${maxWaitMs}ms (${children.length} subagent(s), ${jobs.length} job(s) still running)`,
            );
            return;
          }
        }
        agent.steer?.(buildGuardMessage(children, jobs));
      } catch (error) {
        // Fail-open: never wedge a turn if inspection fails.
        ctx.logger?.warn?.(`kagari-exit-guard: skipped: ${errorMessage(error)}`);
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
  }, "kagari-exit-guard.lifecycle");
}
