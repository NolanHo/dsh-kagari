/**
 * `kagari-watchdog:job` — default job watchdog.
 *
 * Every job owned by this composition gets a policy when it is registered, so
 * the model does not have to opt in: a job it forgets is still observed. The
 * policy carries the expected lifetime (`durationMs`) and longest silence
 * (`quietMs`); both use the deployment defaults. There is no separate
 * model-facing watchdog override: explicit external pushes belong to the
 * scheduler.
 *
 * Two facts, each once per job until its condition changes:
 * - `silent`: `now - lastActivityAt >= quietMs` — the producer went quiet;
 * - `deadline`: `now - startedAt >= durationMs` — it outlived the expectation.
 *
 * Nothing periodic, and nothing about results: the host's completion notice
 * owns those, and it already wakes an idle parent. Codex's `exec_command`
 * never narrates a running command (it hands back a session id and the model
 * decides when to look), and omp delivers a background job's *result* as a new
 * turn rather than pushing its status. A timer that repeats "still running"
 * is noise in both designs, so it is not here either.
 *
 * Each alert type is one-shot per job until its condition changes (W14): new
 * output or a `job_output` read/wait re-arms it. There is no cooldown. After
 * `wakeBudget` notices without a read, delivery degrades to step-boundary
 * re-derivation.
 *
 * The output threshold counters are advisory: a `job_output` call clears them
 * and resets the stall timer, even though `kagari-jobs` owns the model's
 * consuming cursor.
 * @module plugins/job-watchdog
 */

import type {
  AgentLike,
  Disposer,
  JobEventLike,
  JobRecordLike,
  JobsServiceLike,
  KagariContext,
  PluginNoticeMessage,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { formatExactDuration } from "../lib/duration.ts";
import { createNoticeMessage, deliverNotice } from "../lib/notice.ts";

export const name = "kagari-watchdog:job";

// `tools/result` is scoped to `Scoped<ToolsService>` in DSH, so declaring
// `"tools"` in `inject` is required for this plugin to observe `bash` /
// `job_output` / `job_bypass` outcomes in live sessions.
export const inject = ["jobs", "agents", "tools"];

export interface JobWatchdogConfig {
  readonly enabled?: boolean;
  readonly minChars?: number;
  readonly minLines?: number;
  readonly quietMs?: number;
  readonly deadlineMs?: number;
  readonly durationMs?: number;
  readonly wakeBudget?: number;
  readonly managedTimer?: boolean;
}

export interface JobWatchdogHandle {
  readonly check: () => void;
}

interface JobRingChunk {
  readonly at?: number;
  readonly text: string;
  readonly channel?: string;
}

interface JobRingReadResult {
  readonly chunks: readonly JobRingChunk[];
  readonly next: number;
  readonly lossy?: boolean;
}

interface JobWatchdogJobsService extends JobsServiceLike {
  readAt?(id: string, from: number, owner?: string): JobRingReadResult;
}

interface JobPolicy {
  readonly jobId: string;
  readonly owner: string;
  readonly target: string;
  cursor: number;
  readonly keywords: string[];
  readonly minChars: number;
  readonly minLines: number;
  readonly quietMs: number;
  readonly durationMs: number;
  startedAt: number;
  lastActivityAt: number;
  lastAttentionAt?: number;
  settledAt?: number;
  collected: boolean;
  status: string;
  unreadChars: number;
  unreadLines: number;
  tail: string;
  wakes: number;
  pendingNoticeId?: string;
  pendingNoticeTarget?: string;
  refreshOnStep: boolean;
  refreshTrigger?: string;
  announced: { silent: boolean; deadline: boolean };
  armed: boolean;
  abort?: AbortController;
}

interface PreStepDecision {
  readonly kind: string;
  readonly messages: readonly unknown[];
  readonly [key: string]: unknown;
}

/** Job/subagent watchdog horizon; longer observation belongs to monitor. */
const WATCHDOG_MAX_GAP_MS = 10 * 60 * 1000;
/** Judgment tick; also the physical floor of `quietMs`. */
const TICK_MS = 15_000;
const MIN_QUIET_MS = TICK_MS;
const MAX_QUIET_MS = WATCHDOG_MAX_GAP_MS;
const MIN_DURATION_MS = 10_000;
const MAX_DURATION_MS = WATCHDOG_MAX_GAP_MS;

const DEFAULTS = {
  enabled: true,
  // Content thresholds are OFF unless a caller asks for them: a job that pings
  // the model every 300 characters is noise. Silence and overrun are the two
  // facts that make a forgotten job visible.
  minChars: Number.POSITIVE_INFINITY,
  minLines: Number.POSITIVE_INFINITY,
  quietMs: 180_000,
  deadlineMs: 600_000,
  wakeBudget: 5,
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function settingMs(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? clamp(value, min, max)
    : fallback;
}

function bound(text: string, max = 1200): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function buildNotice(policy: JobPolicy, job: JobRecordLike, trigger: string): PluginNoticeMessage {
  const now = Date.now();
  const lines = [
    `kagari job ${job.id} (${job.kind ?? "job"}): ${job.status ?? "unknown"}`,
    `trigger: ${trigger}`,
  ];
  if (trigger === "silent") {
    lines.push(
      `silent: ${formatExactDuration(now - policy.lastActivityAt)} (quiet ${formatExactDuration(policy.quietMs)})`,
    );
  }
  if (trigger === "deadline") {
    lines.push(
      `running: ${formatExactDuration(now - policy.startedAt)} (expected ${formatExactDuration(policy.durationMs)})`,
    );
  }
  lines.push(`unread: ${policy.unreadChars} chars / ${policy.unreadLines} lines`);
  if (job.detail !== undefined) lines.push(`detail: ${job.detail}`);
  if (policy.tail !== "") lines.push("", bound(policy.tail));
  const live = job.status === "running" || job.status === "stopping";
  lines.push(
    "",
    live
      ? `job_output("${job.id}") to read; job_kill("${job.id}") to stop`
      : `job_output("${job.id}") to read the output`,
  );
  return createNoticeMessage(
    "plugin:kagari-watchdog:job",
    lines.join("\n"),
    `kagari job ${job.id}: ${trigger}`,
  );
}

export function apply(ctx: KagariContext, config: JobWatchdogConfig = {}): JobWatchdogHandle {
  // The deployment can still violate the pair; keep the invariant.
  const durationMs = settingMs(
    config.deadlineMs ?? config.durationMs,
    DEFAULTS.deadlineMs,
    MIN_DURATION_MS,
    MAX_DURATION_MS,
  );
  const quietMs = Math.min(
    settingMs(config.quietMs, DEFAULTS.quietMs, MIN_QUIET_MS, MAX_QUIET_MS),
    durationMs,
  );
  const settings = {
    ...DEFAULTS,
    ...config,
    quietMs,
    durationMs,
  };
  const jobsService = ctx.jobs as JobWatchdogJobsService | undefined;

  /** jobId -> policy. */
  const policies = new Map<string, JobPolicy>();

  const deliver = (policy: JobPolicy, job: JobRecordLike, trigger: string): boolean => {
    // A job the creating tool call is still waiting on is observed, not
    // forgotten: its tool result is the delivery, so hold every notice.
    if (!policy.armed) return false;
    // Displacement suppression (W13): while the target has not consumed the
    // previous notice, skip the next one and keep accumulating unread content.
    // Settlement is the terminal fact and must never be displaced.
    if (trigger !== "settled" && policy.pendingNoticeId !== undefined) return false;
    const target =
      ctx.agents?.get(policy.target) ??
      (policy.owner === undefined ? undefined : ctx.agents?.get(policy.owner));
    if (target === undefined) return false;
    const notice = buildNotice(policy, job, trigger);
    // Record before handing off: an idle target can claim the message during
    // the same turn, and the claim handler must find the pending id.
    if (policy.wakes >= settings.wakeBudget) {
      // The wake budget is spent. Queuing this text would deliver a snapshot:
      // by the time the session next runs, the job may have settled and the
      // line "still quiet for 3 minutes" would be false. Mark the fact and
      // re-derive it at the next step boundary instead.
      policy.refreshOnStep = true;
      policy.refreshTrigger = trigger;
      return false;
    }
    policy.pendingNoticeId = notice.id;
    policy.pendingNoticeTarget = target.id;
    if (!deliverNotice(target, notice)) {
      if (policy.pendingNoticeId === notice.id) {
        policy.pendingNoticeId = undefined;
        policy.pendingNoticeTarget = undefined;
      }
      return false;
    }
    policy.unreadChars = 0;
    policy.unreadLines = 0;
    policy.tail = "";
    policy.wakes += 1;
    // Any delivered notice is an attempt to make the model look at the job.
    policy.lastAttentionAt = Date.now();
    return true;
  };

  const createPolicy = (
    job: JobRecordLike,
    owner: string,
    skipExistingOutput: boolean,
  ): JobPolicy => {
    let cursor = 0;
    if (skipExistingOutput && jobsService?.readAt !== undefined) {
      try {
        cursor = jobsService.readAt(job.id, 0, owner).next;
      } catch {
        // An unreadable ring starts at zero; the first output event advances it.
      }
    }
    return {
      jobId: job.id,
      owner,
      target: owner,
      cursor,
      keywords: [],
      minChars: settings.minChars,
      minLines: settings.minLines,
      quietMs: settings.quietMs,
      durationMs: settings.durationMs,
      startedAt: job.startedAt ?? Date.now(),
      lastActivityAt: Date.now(),
      settledAt: undefined,
      collected: false,
      status: "running",
      unreadChars: 0,
      unreadLines: 0,
      tail: "",
      wakes: 0,
      pendingNoticeId: undefined,
      pendingNoticeTarget: undefined,
      refreshOnStep: false,
      refreshTrigger: undefined,
      announced: { silent: false, deadline: false },
      // A bash job's tool result delivers its output until the call returns;
      // post-execute re-arms it (background) or re-arms and clears (promoted).
      armed: job.kind !== "bash",
      abort: undefined,
    };
  };

  const onOutput = (policy: JobPolicy): void => {
    // Any append is activity, including producer narration on the log channel.
    policy.lastActivityAt = Date.now();
    policy.announced.silent = false;
    // While the creating call still waits, its result owns the output: skip
    // the ring instead of copying the same bytes into the observer.
    if (!policy.armed || jobsService?.readAt === undefined) return;
    let read: JobRingReadResult;
    try {
      read = jobsService.readAt(policy.jobId, policy.cursor, policy.owner);
    } catch {
      return;
    }
    policy.cursor = read.next;
    let text = "";
    for (const chunk of read.chunks) {
      if (chunk.channel === "log") continue;
      text += chunk.text;
    }
    if (text === "") return;
    policy.unreadChars += text.length;
    policy.unreadLines += text.split("\n").length - 1;
    policy.tail = (policy.tail + text).slice(-2000);
    let job: JobRecordLike | undefined;
    try {
      job = jobsService.get?.(policy.jobId, policy.owner);
    } catch {
      return;
    }
    if (job === undefined) return;
    const keyword = policy.keywords.find((candidate) => text.includes(candidate));
    if (keyword !== undefined) {
      deliver(policy, job, `keyword "${keyword}"`);
      return;
    }
    if (policy.unreadChars >= policy.minChars || policy.unreadLines >= policy.minLines) {
      deliver(policy, job, "output threshold");
    }
  };

  /** Move the cursor past output the creating call already delivered. */
  const skipBacklog = (policy: JobPolicy): void => {
    if (jobsService?.readAt === undefined) return;
    try {
      policy.cursor = jobsService.readAt(policy.jobId, 0, policy.owner).next;
    } catch {
      // An unreadable ring starts at zero; the first output event advances it.
    }
  };

  /** Arm a policy whose creating call has returned the job id. */
  const onBashResult = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    const record = value as { readonly jobId?: unknown; readonly kind?: unknown };
    if (typeof record.jobId !== "string") return;
    const policy = policies.get(record.jobId);
    if (policy === undefined) return;
    if (record.kind === "held") return;
    policy.armed = true;
    if (record.kind === "promoted") {
      // The promoted result already carried the output so far.
      skipBacklog(policy);
      policy.lastActivityAt = Date.now();
      policy.announced.silent = false;
      policy.unreadChars = 0;
      policy.unreadLines = 0;
      policy.tail = "";
    }
  };

  /** Reset attention clocks for a job the model explicitly read or waited on. */
  const resetAttention = (jobId: unknown): void => {
    if (typeof jobId !== "string" || jobId === "") return;
    const policy = policies.get(jobId);
    if (policy === undefined) return;
    policy.lastActivityAt = Date.now();
    policy.lastAttentionAt = Date.now();
    policy.announced.silent = false;
    policy.collected = true;
    policy.unreadChars = 0;
    policy.unreadLines = 0;
    policy.tail = "";
    policy.wakes = 0;
    policy.pendingNoticeId = undefined;
    policy.pendingNoticeTarget = undefined;
    policy.refreshOnStep = false;
  };

  /** A read or wait through `job_output` is attention: reset both clocks. */
  const onRead = (value: unknown, args: Record<string, unknown> | undefined): void => {
    const valueRecord =
      value !== null && typeof value === "object"
        ? (value as { readonly job?: { readonly id?: unknown } })
        : undefined;
    const jobId =
      typeof valueRecord?.job?.id === "string"
        ? valueRecord.job.id
        : typeof args?.job_id === "string"
          ? args.job_id
          : undefined;
    resetAttention(jobId);
  };

  /** A released held job starts its command now, not when it was registered. */
  const onBypass = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    const record = value as { readonly accepted?: unknown; readonly jobId?: unknown };
    if (record.accepted !== true || typeof record.jobId !== "string") return;
    const policy = policies.get(record.jobId);
    if (policy === undefined) return;
    policy.armed = true;
    skipBacklog(policy);
    policy.startedAt = Date.now();
    policy.lastActivityAt = Date.now();
    policy.lastAttentionAt = Date.now();
    policy.announced = { silent: false, deadline: false };
    policy.pendingNoticeId = undefined;
    policy.pendingNoticeTarget = undefined;
  };

  ctx.effect?.(
    () =>
      ctx.jobs?.events?.subscribe({ owners: "scope" }, (event: JobEventLike) => {
        if (event.type === "registered") {
          // W1: observation is unconditional; `enabled` is a deployment switch,
          // never a model-facing one.
          if (
            settings.enabled &&
            event.job !== undefined &&
            event.job.owner !== undefined &&
            !policies.has(event.job.id)
          ) {
            policies.set(event.job.id, createPolicy(event.job, event.job.owner, false));
          }
          return;
        }
        if (event.type === "output") {
          if (event.id !== undefined) {
            const policy = policies.get(event.id);
            if (policy !== undefined) onOutput(policy);
          }
          return;
        }
        if (event.type === "progress") {
          // Periodic progress lines (for example `kagari-bash`'s 10s elapsed
          // ticker) only confirm the process handle still exists, not that the
          // producer emitted output; refreshing `lastActivityAt` here would
          // defeat `silent` detection for hung jobs.
          return;
        }
        if (event.type === "settled") {
          if (event.job !== undefined) {
            const policy = policies.get(event.job.id);
            if (policy !== undefined) {
              // The host's tool-jobs listener owns the settlement notice. The
              // policy stays alive only long enough to notice an unread result;
              // `check()` drops it after the grace window.
              policy.abort?.abort();
              policy.settledAt = Date.now();
              policy.status = "settled";
            }
          }
          return;
        }
        if (event.type === "removed" && event.job !== undefined) {
          const policy = policies.get(event.job.id);
          policy?.abort?.abort();
          policies.delete(event.job.id);
        }
      }),
    "kagari-watchdog:job.events",
  );

  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on("tools/result", (exec: ToolExecLike, result: ToolResultLike) => {
      if (result.isError === true) return;
      if (exec.name === "job_output") onRead(result.value, exec.arguments);
      else if (exec.name === "bash") onBashResult(result.value);
      else if (exec.name === "job_bypass") onBypass(result.value);
    });
  }, "kagari-watchdog:job.tools-result");

  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on(
      "agent/inbox/claimed",
      ({
        agent,
        message,
      }: {
        readonly agent: AgentLike;
        readonly message: { readonly id?: string };
      }) => {
        for (const policy of policies.values()) {
          if (policy.pendingNoticeId !== message.id) continue;
          if (
            policy.pendingNoticeTarget !== agent.id &&
            policy.target !== agent.id &&
            policy.owner !== agent.id
          )
            continue;
          policy.pendingNoticeId = undefined;
          policy.pendingNoticeTarget = undefined;
        }
      },
    );
  }, "kagari-watchdog:job.claimed");

  /**
   * Deliver the facts the wake budget left behind, freshly rendered.
   *
   * A queued notice is a snapshot; a step boundary is the moment the model is
   * about to look. Re-deriving here means the model never reads a stale alarm
   * ("quiet for 3 minutes") about a job that has since finished, and it costs
   * no extra turn: the line rides a step that was going to happen anyway.
   */
  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on(
      "agent/pre-step",
      async ({ agent }: { readonly agent: AgentLike }, next: () => Promise<PreStepDecision>) => {
        const decision = await next();
        if (decision.kind === "reject") return decision;
        const pending = [...policies.values()].filter(
          (policy) => policy.refreshOnStep && policy.target === agent.id,
        );
        if (pending.length === 0) return decision;
        const messages = [...decision.messages];
        for (const policy of pending) {
          policy.refreshOnStep = false;
          let job: JobRecordLike | undefined;
          try {
            job = jobsService?.get?.(policy.jobId, policy.owner);
          } catch {
            continue;
          }
          // Only a live job earns a line; a settled one already has the host's
          // completion notice.
          if (job === undefined || (job.status !== "running" && job.status !== "stopping")) {
            continue;
          }
          messages.push(buildNotice(policy, job, policy.refreshTrigger ?? "silent"));
          policy.lastAttentionAt = Date.now();
          policy.wakes += 1;
        }
        if (messages.length === decision.messages.length) return decision;
        return { ...decision, messages };
      },
    );
  }, "kagari-watchdog:job.pre-step");

  const check = (): void => {
    const now = Date.now();
    for (const policy of policies.values()) {
      let job: JobRecordLike | undefined;
      try {
        job = jobsService?.get?.(policy.jobId, policy.owner);
      } catch {
        policy.abort?.abort();
        policies.delete(policy.jobId);
        continue;
      }
      if (job === undefined) {
        policy.abort?.abort();
        policies.delete(policy.jobId);
        continue;
      }
      if (job.status !== "running" && job.status !== "stopping") {
        // Settled: the host's completion notice is the delivery. Pushing a
        // second "you never read it" notice would be a nag about a fact the
        // model already received (omp delivers the result as the new turn and
        // stops there), so the policy simply ends here.
        policies.delete(policy.jobId);
        continue;
      }
      if (policy.settledAt !== undefined) {
        // The registry still reports a live status after the settle event was
        // dispatched; reset the marker so the deadline clock is not frozen.
        policy.settledAt = undefined;
      }
      if (!policy.armed) continue;
      // At most one notice per tick: the remaining conditions keep their
      // unannounced state and surface on a later tick, not as a burst.
      // No cooldown: each type fires once, then waits for a state change.
      if (now - policy.startedAt >= policy.durationMs && !policy.announced.deadline) {
        if (deliver(policy, job, "deadline")) policy.announced.deadline = true;
        continue;
      }
      if (now - policy.lastActivityAt >= policy.quietMs && !policy.announced.silent) {
        if (deliver(policy, job, "silent")) policy.announced.silent = true;
      }
    }
  };

  if (config.managedTimer !== false) {
    const timer = setInterval(check, TICK_MS);
    timer.unref?.();
    ctx.effect?.(() => () => clearInterval(timer), "kagari-watchdog:job.timer");
  }
  ctx.effect?.(
    () => () => {
      for (const policy of policies.values()) policy.abort?.abort();
      policies.clear();
    },
    "kagari-watchdog:job.policies",
  );

  return { check };
}
