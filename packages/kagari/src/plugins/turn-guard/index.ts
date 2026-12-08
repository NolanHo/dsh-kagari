/**
 * `kagari-turn-guard` — prevent premature turn closure while direct children
 * or background jobs are still running, without burning redundant turns on long
 * or nearly-done work.
 *
 * Design:
 * 1. **Smart bypass**: if the parent already waited through a timed-out
 *    `wait_agent` (for children) or timed-out `job_output(wait)` (for jobs) in
 *    this turn, or every running child/job has crossed `longRunningMs` without
 *    a fresh dispatch, let the turn close cleanly so settlement/completion
 *    notices open the next turn.
 * 2. **Grace wait (`graceMs`)**: before steering a reminder, wait briefly for
 *    `subagent/end`, `jobs` settlement, or next-step inbox arrival
 *    (`agent/inbox/inserted`). Nearly-finished work lands straight in the inbox
 *    and continues the turn with zero guard noise and zero extra LLM round trips.
 * 3. **Unambiguous factual steer**: when the grace expires and children or jobs
 *    still run, steer one concise notice listing each active child/job with its
 *    observed elapsed time and valid actions, without contradictory "end the
 *    turn" instructions.
 * 4. **Bounded fail-safe**: still nudges at most once per turn, exempts
 *    `dsh-mnemon` background subagents (`mnemon-*`), and fails open on query
 *    errors so a wedged child or job can never hold a session hostage.
 *
 * Derived from omdsh-dev/dsh-better-dsh `packages/dsh-better-subagent`
 * (`child-exit-guard`). Apache-2.0; see NOTICE.
 * @module plugins/turn-guard
 */

import type {
  AgentLike,
  JobRecordLike,
  JobsServiceLike,
  KagariContext,
  PluginNoticeMessage,
  SubagentEntry,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { attachChildProgress, liveChildProgress } from "../lib/child-progress.ts";
import { CODE_FILE_EXTENSIONS, codeFilePathsOf, editedPathsOf } from "../lib/code-files.ts";
import { errorMessage } from "../lib/errors.ts";
import { isHeldJob } from "../lib/held-jobs.ts";
import { isMnemonAgentId, isMnemonManagedAgent } from "../lib/mnemon.ts";
import { createNoticeMessage, deliverNotice } from "../lib/notice.ts";
import { isReadOnlyBashCommand } from "../lib/shell-lex.ts";
import { childStatus, directChildren } from "../lib/subagents.ts";
import { isWorkerTier, resolvePromptTier } from "../lib/tier.ts";
import {
  clearAgentWaitState,
  clearChildStarted,
  clearJobWaitTimedOut,
  clearWaitTimedOut,
  getChildStartedAt,
  getJobWaitTimedOutAt,
  getLastJobStartedAt,
  getLastSpawnAt,
  getWaitTimedOutAt,
  recordChildStarted,
  recordJobStarted,
} from "../lib/turn-wait-state.ts";

export const name = "kagari-turn-guard";

// Declaring `"tools"` ensures `tools/result` reaches this plugin in scoped DSH hosts.
export const inject = ["agents", "subagents", "tools"];

export const DEFAULTS = {
  enabled: true,
  maxChildrenInNotice: 8,
  /** Brief grace wait before steering; 0 disables the grace wait. */
  graceMs: 10_000,
  /** Children older than this are treated as long-running async work. */
  longRunningMs: 600_000,
  /** Nudge once when a turn with code edits tries to finish without running verification. */
  verifyEdits: true,
  /** Whether leaf L2 workers also receive the one-shot unverified-edit finish nudge. */
  verifyWorkers: true,
  /** Max edited file paths listed in the unverified-edit finish notice. */
  maxEditedFilesInNotice: 6,
};

export interface TurnGuardConfig {
  readonly enabled?: boolean;
  readonly maxChildrenInNotice?: number;
  readonly graceMs?: number;
  readonly longRunningMs?: number;
  readonly verifyEdits?: boolean;
  readonly verifyWorkers?: boolean;
  readonly verifyCodeExtensions?: readonly string[];
  readonly maxEditedFilesInNotice?: number;
}

interface EditVerifyState {
  readonly editedFiles: Set<string>;
  nudgedForTurn?: number;
  nudgedThisCycle: boolean;
}

export interface GuardNoticeTiming {
  readonly now?: number;
  readonly startedAt?: (childId: string) => number | undefined;
  readonly progressOf?: (
    childId: string,
  ) => { readonly phase?: string; readonly phaseStartedAt?: number } | undefined;
  readonly runningJobs?: readonly JobRecordLike[];
}

interface TurnStoppingPayload {
  readonly agent?: AgentLike & { steer?: (message: PluginNoticeMessage) => void };
  readonly turn?: number;
  readonly signal?: AbortSignal;
}

interface InboxInsertedPayload {
  readonly agent?: AgentLike;
  readonly target?: string;
  readonly message?: { readonly id?: unknown };
}

/**
 * Determine whether an `agent/inbox/inserted` event landed in `nextStep`.
 * Real DSH omits `payload.target` and exposes `recipient.inbox.nextStep`;
 * fall back to `payload.target` only for minimal mocks lacking `inbox.nextStep`.
 */
function isNextStepInsertion(payload: InboxInsertedPayload): boolean {
  const recipient = payload.agent;
  if (recipient === undefined) return false;
  const nextStep = recipient.inbox?.nextStep;
  if (Array.isArray(nextStep)) {
    const messageId = payload.message?.id;
    if (typeof messageId === "string" && messageId !== "") {
      return nextStep.some((item) => item?.id === messageId);
    }
    if (payload.target !== undefined) return payload.target === "next-step";
    return nextStep.length > 0;
  }
  return payload.target === undefined || payload.target === "next-step";
}

/**
 * Format elapsed runtime compactly (`42s`, `3m12s`).
 * @param ms - duration in milliseconds.
 * @returns compact elapsed string.
 */
function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1_000));
  const minutes = Math.floor(total / 60);
  if (minutes === 0) return `${total}s`;
  return `${minutes}m${String(total % 60).padStart(2, "0")}s`;
}

/**
 * A child is running when `childStatus` says so.
 * @param ctx - preset context.
 * @param child - one direct-child catalog entry.
 * @returns whether the child is currently running.
 */
export function isRunning(
  ctx: Pick<KagariContext, "agents">,
  child: SubagentEntry | undefined,
): boolean {
  if (child === undefined || isMnemonAgentId(child.id)) return false;
  return childStatus(ctx, child) === "running";
}

/**
 * List running/stopping background jobs owned by `agentId`, failing open when
 * the host jobs service is absent.
 * @param ctx - preset context.
 * @param agentId - owner agent id.
 * @returns active unheld jobs.
 */
export function activeJobs(ctx: Pick<KagariContext, "get">, agentId: string): JobRecordLike[] {
  const jobs =
    typeof ctx.get === "function" ? (ctx.get("jobs") as JobsServiceLike | undefined) : undefined;
  if (jobs === undefined || typeof jobs.list !== "function") return [];
  try {
    const list = jobs.list(agentId);
    if (!Array.isArray(list)) return [];
    return list.filter(
      (job) =>
        (job?.status === "running" || job?.status === "stopping") &&
        job?.held !== true &&
        !isHeldJob(jobs, job?.id),
    );
  } catch {
    return [];
  }
}

/**
 * Build the factual steer notice (model-visible and logged).
 * @param running - running direct-child entries.
 * @param shown - how many children/jobs the notice names.
 * @param id - optional message id override (defaults to a fresh UUID).
 * @param timing - optional timing, progress, and job context.
 * @returns a user-role plugin notice.
 */
export function buildGuardNotice(
  running: readonly SubagentEntry[],
  shown: number,
  id?: string,
  timing: GuardNoticeTiming = {},
): PluginNoticeMessage {
  const now = timing.now ?? Date.now();
  const runningJobs = Array.isArray(timing.runningJobs) ? timing.runningJobs : [];
  const named = running.slice(0, shown);
  const moreChildren =
    running.length > named.length ? ` (+${running.length - named.length} more)` : "";
  const childLines = named.map((child) => {
    const alias =
      typeof child.name === "string" && child.name !== ""
        ? child.name
        : typeof child.path === "string" && child.path !== ""
          ? child.path
          : undefined;
    const identity =
      alias !== undefined && alias !== child.id ? `${alias} (${child.id})` : child.id;
    const label =
      typeof child.label === "string" && child.label !== "" && child.label !== alias
        ? ` ${child.label}`
        : "";
    const since = timing.startedAt?.(child.id);
    const runtime = typeof since === "number" ? ` · running ${formatElapsed(now - since)}` : "";
    const progress = timing.progressOf?.(child.id);
    const phase =
      typeof progress?.phase === "string" && progress.phase !== ""
        ? ` · phase: ${progress.phase}${
            typeof progress.phaseStartedAt === "number"
              ? ` (${formatElapsed(now - progress.phaseStartedAt)})`
              : ""
          }`
        : "";
    return `- ${identity}${label}${runtime}${phase}`;
  });
  const namedJobs = runningJobs.slice(0, shown);
  const moreJobs =
    runningJobs.length > namedJobs.length
      ? ` (+${runningJobs.length - namedJobs.length} more)`
      : "";
  const jobLines = namedJobs.map((job) => {
    const kind = typeof job.kind === "string" && job.kind !== "" ? `[${job.kind}] ` : "";
    const label = typeof job.label === "string" && job.label !== "" ? ` ${job.label}` : "";
    const runtime =
      typeof job.startedAt === "number" ? ` · running ${formatElapsed(now - job.startedAt)}` : "";
    const detail = typeof job.detail === "string" && job.detail !== "" ? ` · ${job.detail}` : "";
    return `- job ${job.id} ${kind}${label.trim()}${runtime}${detail}`.replace(/\s+/gu, " ");
  });
  const waitRefs = named.map((child) =>
    typeof child.name === "string" && child.name !== "" ? child.name : child.id,
  );
  const firstJobId = namedJobs[0]?.id;

  // 中文：清晰无矛盾的守卫通知——同时覆盖在途子代理与后台作业（按实际在途集合渲染），
  // 列出名称/ID/已运行时长与实时阶段，并给出明确有效动作（继续独立工作、无阻塞检查、
  // 事件驱动等待、或主动终止），不再出现「一边拦住、一边叫模型结束本轮」的矛盾措辞。
  const headerLine =
    runningJobs.length === 0
      ? `kagari turn guard: ${running.length} direct subagent(s) are still running${moreChildren}. Do not hand off an incomplete turn while they are active.`
      : running.length === 0
        ? `kagari turn guard: ${runningJobs.length} background job(s) are still running${moreJobs}. Do not hand off an incomplete turn while they are active.`
        : `kagari turn guard: ${running.length} direct subagent(s)${moreChildren} and ${runningJobs.length} background job(s)${moreJobs} are still running. Do not hand off an incomplete turn while they are active.`;
  const summaryParts: string[] = [];
  if (running.length > 0) summaryParts.push(`${running.length} subagent(s)`);
  if (runningJobs.length > 0) summaryParts.push(`${runningJobs.length} job(s)`);

  const lines = [
    headerLine,
    "",
    ...childLines,
    ...jobLines,
    "",
    "Choose one action:",
    "- Continue independent work that does not depend on their output.",
    ...(waitRefs.length > 0
      ? [
          `- Inspect incremental progress without blocking: list_agents({ agent: ${JSON.stringify(waitRefs[0])} }).`,
          `- Wait for their settlement or questions with wait_agent({ agent: ${JSON.stringify(waitRefs)} }).`,
          "- Stop a wedged or unneeded child with interrupt_agent.",
        ]
      : []),
    ...(typeof firstJobId === "string"
      ? [
          `- Collect or wait for a job with job_output({ job_id: ${JSON.stringify(firstJobId)}, wait: true }) (or use match for a ready condition).`,
          `- Stop a wedged or unneeded job with job_kill({ job_id: ${JSON.stringify(firstJobId)} }).`,
        ]
      : []),
  ];
  const text = lines.join("\n");
  const notice = createNoticeMessage(
    "plugin:kagari-turn-guard",
    text,
    `kagari turn guard: ${summaryParts.join(" and ")} still running`,
  );
  return id === undefined ? notice : { ...notice, id };
}

/**
 * Build the one-shot verification-first finish nudge when code edits in the turn
 * have not been followed by a verification command or diagnostic check.
 * @param files - edited source-code file paths in the current turn.
 * @param maxShown - maximum paths to list explicitly.
 * @param id - optional message id override.
 * @returns a user-role plugin notice.
 */
export function buildUnverifiedEditNotice(
  files: readonly string[],
  maxShown = DEFAULTS.maxEditedFilesInNotice,
  id?: string,
): PluginNoticeMessage {
  const shown = files.slice(0, maxShown);
  const more = files.length > shown.length ? ` (+${files.length - shown.length} more)` : "";
  // 中文：验证闭环一次性提醒——仅在本轮修改了代码文件且尚未跑过非只读验证命令/LSP 检查时
  // 触发至多 1 次，引导模型运行测试/构建/类型检查，或显式披露未验证原因；绝不无限拦截。
  const lines = [
    `kagari turn guard: ${files.length} unverified code edit(s) in this turn without running verification${more}:`,
    ...shown.map((filePath) => `- ${filePath}`),
    "",
    "Run the relevant verification command (tests, build, typecheck, or lint) before finishing, or if verification cannot run in this environment, explicitly report what remains executed-but-unverified and why.",
  ];
  const notice = createNoticeMessage(
    "plugin:kagari-turn-guard",
    lines.join("\n"),
    `kagari turn guard: ${files.length} unverified code edit(s)`,
  );
  return id === undefined ? notice : { ...notice, id };
}

/**
 * Wait briefly for a child settlement, a job settlement, or a parent next-step inbox event.
 */
function waitGrace(
  graceMs: number,
  parentId: string,
  childIds: ReadonlySet<string>,
  jobIds: ReadonlySet<string>,
  childWaiters: Set<(childId: string) => void>,
  jobWaiters: Set<(jobId: string) => void>,
  inboxWaiters: Map<string, Set<() => void>>,
  signal: AbortSignal | undefined,
): Promise<"inbox" | "child-ended" | "job-ended" | "timeout" | "aborted"> {
  if (!(graceMs > 0)) return Promise.resolve("timeout");
  if (signal?.aborted) return Promise.resolve("aborted");
  return new Promise((resolve) => {
    let done = false;
    const cleanup = (): void => {
      done = true;
      clearTimeout(timer);
      childWaiters.delete(onChildEnd);
      jobWaiters.delete(onJobEnd);
      const set = inboxWaiters.get(parentId);
      if (set !== undefined) {
        set.delete(onInbox);
        if (set.size === 0) inboxWaiters.delete(parentId);
      }
      signal?.removeEventListener?.("abort", onAbort);
    };
    const finish = (
      outcome: "inbox" | "child-ended" | "job-ended" | "timeout" | "aborted",
    ): void => {
      if (done) return;
      cleanup();
      resolve(outcome);
    };
    const onChildEnd = (childId: string): void => {
      if (childIds.has(childId)) finish("child-ended");
    };
    const onJobEnd = (jobId: string): void => {
      if (jobIds.has(jobId)) finish("job-ended");
    };
    const onInbox = (): void => finish("inbox");
    const onAbort = (): void => finish("aborted");
    const timer = setTimeout(() => finish("timeout"), graceMs);
    timer.unref?.();
    childWaiters.add(onChildEnd);
    jobWaiters.add(onJobEnd);
    const set = inboxWaiters.get(parentId) ?? new Set();
    set.add(onInbox);
    inboxWaiters.set(parentId, set);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/**
 * Mount `kagari-turn-guard` onto the Cordis context.
 * @param ctx - preset context.
 * @param config - `enabled`, `maxChildrenInNotice`, `graceMs`, `longRunningMs`.
 */
export function apply(ctx: KagariContext, config: TurnGuardConfig = {}): void {
  const settings = { ...DEFAULTS, ...config };
  const codeExtensions: ReadonlySet<string> =
    Array.isArray(config.verifyCodeExtensions) && config.verifyCodeExtensions.length > 0
      ? new Set(config.verifyCodeExtensions.map((ext) => String(ext).toLowerCase()))
      : CODE_FILE_EXTENSIONS;
  attachChildProgress(ctx);
  /** agentId -> the turn number that already received an active-work nudge. */
  const nudged = new Map<string, number | undefined>();
  /** agentId -> unverified code edits tracked in the active turn. */
  const editVerify = new Map<string, EditVerifyState>();
  /** Live grace-wait listeners notified on `subagent/end`. */
  const childEndWaiters = new Set<(childId: string) => void>();
  /** Live grace-wait listeners notified on `jobs` settlement. */
  const jobEndWaiters = new Set<(jobId: string) => void>();
  /** parentId -> live grace-wait listeners notified on next-step inbox arrival. */
  const inboxWaiters = new Map<string, Set<() => void>>();

  const shouldBypassChildrenForLongRunning = (
    agentId: string,
    running: readonly SubagentEntry[],
    now: number,
  ): boolean => {
    if (!(settings.longRunningMs > 0)) return false;
    const lastSpawn = getLastSpawnAt(ctx.agents, agentId);
    if (typeof lastSpawn === "number" && now - lastSpawn < settings.longRunningMs) return false;
    for (const child of running) {
      const startedAt = getChildStartedAt(ctx.agents, child.id);
      if (typeof startedAt !== "number" || now - startedAt < settings.longRunningMs) return false;
    }
    return true;
  };

  const shouldBypassJobsForLongRunning = (
    agentId: string,
    runningJobs: readonly JobRecordLike[],
    now: number,
  ): boolean => {
    if (!(settings.longRunningMs > 0)) return false;
    const lastJob = getLastJobStartedAt(ctx.agents, agentId);
    if (typeof lastJob === "number" && now - lastJob < settings.longRunningMs) return false;
    for (const job of runningJobs) {
      const startedAt = job?.startedAt;
      if (typeof startedAt !== "number" || now - startedAt < settings.longRunningMs) return false;
    }
    return true;
  };

  const checkUnverifiedEdits = (
    agent: AgentLike & { steer?: (message: PluginNoticeMessage) => void },
    turn: number | undefined,
  ): boolean => {
    if (settings.verifyEdits !== true) return false;
    if (settings.verifyWorkers === false && isWorkerTier(resolvePromptTier({ agent }))) {
      return false;
    }
    const verifyState = editVerify.get(agent.id);
    if (verifyState === undefined || verifyState.editedFiles.size === 0) return false;
    if (verifyState.nudgedForTurn === turn || verifyState.nudgedThisCycle) {
      ctx.logger?.warn?.(
        `kagari turn guard: ${verifyState.editedFiles.size} unverified code edit(s) remain after nudge; allowing turn ${turn} to end`,
      );
      return false;
    }
    const notice = buildUnverifiedEditNotice(
      [...verifyState.editedFiles],
      settings.maxEditedFilesInNotice,
    );
    if (typeof agent.steer === "function") {
      agent.steer(notice);
    } else {
      deliverNotice(agent, notice);
    }
    verifyState.nudgedForTurn = turn;
    verifyState.nudgedThisCycle = true;
    return true;
  };

  const guard = async (payload: TurnStoppingPayload | undefined): Promise<void> => {
    if (settings.enabled !== true || payload === undefined) return;
    const agent = payload.agent;
    if (agent === undefined || payload.signal?.aborted) return;
    if (isMnemonManagedAgent(agent)) return;
    const signal = payload.signal ?? AbortSignal.timeout(Math.max(2_000, settings.graceMs + 2_000));
    let children = await directChildren(ctx, agent.id, signal);
    const running = children.filter((child) => isRunning(ctx, child));
    const runningJobs = activeJobs(ctx, agent.id);
    if (running.length === 0 && runningJobs.length === 0) {
      nudged.delete(agent.id);
      checkUnverifiedEdits(agent, payload.turn);
      return;
    }

    const now = Date.now();
    // Evaluate smart bypasses independently for children and jobs:
    // - timed-out `wait_agent` / longRunning children bypass children
    // - timed-out `job_output(wait)` / longRunning jobs bypass jobs
    const childTimedOut =
      running.length > 0 && getWaitTimedOutAt(ctx.agents, agent.id) !== undefined;
    const childLongRunning =
      running.length > 0 && shouldBypassChildrenForLongRunning(agent.id, running, now);
    const jobTimedOut =
      runningJobs.length > 0 && getJobWaitTimedOutAt(ctx.agents, agent.id) !== undefined;
    const jobLongRunning =
      runningJobs.length > 0 && shouldBypassJobsForLongRunning(agent.id, runningJobs, now);

    const childrenBypassed = running.length === 0 || childTimedOut || childLongRunning;
    const jobsBypassed = runningJobs.length === 0 || jobTimedOut || jobLongRunning;

    if (childrenBypassed && jobsBypassed) {
      if (checkUnverifiedEdits(agent, payload.turn)) return;
      const reasons: string[] = [];
      if (childTimedOut) reasons.push("timed-out wait_agent");
      else if (childLongRunning) reasons.push("long-running children");
      if (jobTimedOut) reasons.push("timed-out job_output");
      else if (jobLongRunning) reasons.push("long-running jobs");
      ctx.logger?.warn?.(
        `kagari turn guard: allowing turn ${payload.turn} to end (${reasons.join(", ")}; ${running.length} child(ren), ${runningJobs.length} job(s) still running)`,
      );
      return;
    }

    // Only keep the non-bypassed half in the grace wait / steer notice.
    let gatedChildren = childrenBypassed ? [] : running;
    let gatedJobs = jobsBypassed ? [] : runningJobs;

    // Bounded fail-safe: nudge at most once per turn.
    if (nudged.get(agent.id) === payload.turn) {
      ctx.logger?.warn?.(
        `kagari turn guard: ${gatedChildren.length} child(ren) and ${gatedJobs.length} job(s) still running after the nudge; allowing turn ${payload.turn} to end`,
      );
      return;
    }

    // Grace wait: give nearly-finished children/jobs a short window to settle
    // and land their notice directly in the inbox before spending another LLM step.
    if (settings.graceMs > 0) {
      const outcome = await waitGrace(
        settings.graceMs,
        agent.id,
        new Set(gatedChildren.map((child) => child.id)),
        new Set(gatedJobs.map((job) => job.id)),
        childEndWaiters,
        jobEndWaiters,
        inboxWaiters,
        payload.signal,
      );
      if (outcome === "aborted" || payload.signal?.aborted) return;
      if (outcome === "inbox") return;
      if (gatedChildren.length > 0) {
        children = await directChildren(ctx, agent.id, signal);
        gatedChildren = children.filter((child) => isRunning(ctx, child));
      }
      if (gatedJobs.length > 0) {
        gatedJobs = activeJobs(ctx, agent.id);
      }
      if (gatedChildren.length === 0 && gatedJobs.length === 0) {
        nudged.delete(agent.id);
        return;
      }
    }

    if (payload.signal?.aborted) return;
    const notice = buildGuardNotice(gatedChildren, settings.maxChildrenInNotice, undefined, {
      startedAt: (childId) => getChildStartedAt(ctx.agents, childId),
      progressOf: (childId) => liveChildProgress(ctx, childId),
      runningJobs: gatedJobs,
    });
    if (typeof agent.steer === "function") {
      agent.steer(notice);
    } else {
      deliverNotice(agent, notice);
    }
    nudged.set(agent.id, payload.turn);
  };

  ctx.effect?.(() => {
    if (typeof ctx.on !== "function") return;
    const offStopping = ctx.on("agent/turn-stopping", (payload: TurnStoppingPayload | undefined) =>
      guard(payload).catch((error: unknown) => {
        ctx.logger?.warn?.(`kagari turn guard skipped: ${errorMessage(error)}`);
      }),
    );
    const offStart = ctx.on(
      "subagent/start",
      (info?: {
        readonly id?: string;
        readonly parentSessionId?: string;
        readonly parentId?: string;
      }) => {
        if (typeof info?.id !== "string" || isMnemonAgentId(info.id)) return;
        recordChildStarted(ctx.agents, info.parentSessionId ?? info.parentId, info.id);
      },
    );
    const offEnd = ctx.on("subagent/end", (info?: { readonly id?: string }) => {
      if (typeof info?.id !== "string") return;
      clearChildStarted(ctx.agents, info.id);
      for (const notify of Array.from(childEndWaiters)) notify(info.id);
    });
    const jobs =
      typeof ctx.get === "function" ? (ctx.get("jobs") as JobsServiceLike | undefined) : undefined;
    const offJobs = jobs?.events?.subscribe?.({ owners: "scope" }, (event) => {
      if (
        event?.type === "registered" &&
        event.job !== undefined &&
        event.job.held !== true &&
        !isHeldJob(jobs, event.job.id)
      ) {
        recordJobStarted(ctx.agents, event.job.owner, event.job.startedAt ?? Date.now());
      } else if (event?.type === "settled" && typeof event.job?.id === "string") {
        for (const notify of Array.from(jobEndWaiters)) notify(event.job.id);
      }
    });
    const offInbox = ctx.on("agent/inbox/inserted", (payload: InboxInsertedPayload = {}) => {
      const recipient = payload.agent;
      if (recipient === undefined || typeof recipient.id !== "string") return;
      if (!isNextStepInsertion(payload)) return;
      for (const notify of Array.from(inboxWaiters.get(recipient.id) ?? [])) notify();
    });
    const offToolResult = ctx.on(
      "tools/result",
      (exec: ToolExecLike | undefined, result: ToolResultLike | undefined) => {
        if (settings.verifyEdits !== true) return;
        const agent = exec?.agent;
        if (agent === undefined || typeof agent.id !== "string" || isMnemonManagedAgent(agent)) {
          return;
        }
        const toolName = exec?.name;
        if (toolName === "edit" || toolName === "write" || toolName === "apply_patch") {
          if (result?.isError === true) return;
          const codeFiles = codeFilePathsOf(
            editedPathsOf(toolName, exec?.arguments),
            codeExtensions,
          );
          if (codeFiles.length === 0) return;
          let state = editVerify.get(agent.id);
          if (state === undefined) {
            state = { editedFiles: new Set(), nudgedThisCycle: false };
            editVerify.set(agent.id, state);
          }
          for (const filePath of codeFiles) state.editedFiles.add(filePath);
          state.nudgedThisCycle = false;
          return;
        }

        const state = editVerify.get(agent.id);
        if (state === undefined || state.editedFiles.size === 0) return;

        if (toolName === "lsp") {
          if (result?.isError !== true) {
            state.editedFiles.clear();
            state.nudgedThisCycle = false;
          }
          return;
        }

        if (toolName === "bash" || toolName === "pwsh") {
          // Held or admission-denied commands never executed, so they do not verify edits.
          const val = result?.value as { readonly kind?: unknown } | undefined;
          if (val?.kind === "held") return;
          if (result?.isError === true) {
            const firstText = Array.isArray(result.content) ? result.content[0]?.text : undefined;
            if (
              typeof firstText === "string" &&
              (firstText.includes("KAGARI_FORBIDDEN") || firstText.includes("KAGARI_ADMISSION"))
            ) {
              return;
            }
          }
          const cmd = typeof exec?.arguments?.command === "string" ? exec.arguments.command : "";
          const readOnly = cmd !== "" && isReadOnlyBashCommand(cmd);
          if (!readOnly) {
            state.editedFiles.clear();
            state.nudgedThisCycle = false;
          }
        }
      },
    );
    const offStatus = ctx.on(
      "agent/status",
      ({ agent, status }: { readonly agent?: AgentLike; readonly status?: string } = {}) => {
        if (agent === undefined || typeof agent.id !== "string") return;
        if (status !== "running") {
          nudged.delete(agent.id);
          editVerify.delete(agent.id);
          clearWaitTimedOut(ctx.agents, agent.id);
          clearJobWaitTimedOut(ctx.agents, agent.id);
        }
      },
    );
    const offDisposed = ctx.on("agent/disposed", (payload: unknown) => {
      const record =
        payload !== null && payload !== undefined && typeof payload === "object"
          ? (payload as { readonly agent?: AgentLike; readonly id?: unknown })
          : undefined;
      const disposedId =
        typeof record?.agent?.id === "string"
          ? record.agent.id
          : typeof record?.id === "string"
            ? record.id
            : undefined;
      if (disposedId === undefined) return;
      nudged.delete(disposedId);
      editVerify.delete(disposedId);
      inboxWaiters.delete(disposedId);
      clearAgentWaitState(ctx.agents, disposedId);
    });
    return () => {
      offStopping?.();
      offStart?.();
      offEnd?.();
      offJobs?.();
      offInbox?.();
      offToolResult?.();
      offStatus?.();
      offDisposed?.();
      nudged.clear();
      editVerify.clear();
      childEndWaiters.clear();
      jobEndWaiters.clear();
      inboxWaiters.clear();
    };
  }, "kagari-turn-guard.stopping");
}
