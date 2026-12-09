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
import { hostKeyOf, scopeKeyOf } from "../lib/cordis-identity.ts";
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
  readonly watchInteractiveSilent?: boolean;
  readonly managedTimer?: boolean;
}

interface ResolvedJobWatchdogSettings {
  readonly enabled: boolean;
  readonly minChars: number;
  readonly minLines: number;
  readonly quietMs: number;
  readonly durationMs: number;
  readonly wakeBudget: number;
  readonly watchInteractiveSilent: boolean;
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
  readonly kind?: string;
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

interface ScopeBinding {
  readonly callers: Set<KagariContext>;
  owner?: KagariContext;
  disposers: Disposer[];
}

interface WatchdogMember {
  readonly ctx: KagariContext;
  readonly settings: ResolvedJobWatchdogSettings;
}

interface HostState {
  readonly policies: Map<string, JobPolicy>;
  readonly activeWaits: Map<string, number>;
  readonly trackedWaitExecs: WeakMap<object, string>;
  readonly scopeBindings: Map<object, ScopeBinding>;
  readonly members: Set<WatchdogMember>;
  leader?: WatchdogMember;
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
  watchInteractiveSilent: false,
};

/**
 * Host-shared job-watchdog state keyed by `hostKeyOf(ctx)`, so multiple preset
 * scopes (`kagari` + `kagari-ptc`) share one policy table, one in-flight wait
 * table, and one active `check()` leader.
 */
const HOST_STATES = new WeakMap<object, HostState>();

function createHostState(): HostState {
  return {
    policies: new Map(),
    activeWaits: new Map(),
    trackedWaitExecs: new WeakMap(),
    scopeBindings: new Map(),
    members: new Set(),
    leader: undefined,
  };
}

function hostStateFor(ctx: KagariContext): HostState {
  const key = hostKeyOf(ctx);
  if (key === undefined) return createHostState();
  let state = HOST_STATES.get(key);
  if (state === undefined) {
    state = createHostState();
    HOST_STATES.set(key, state);
  }
  return state;
}

function isWaitJobOutputArgs(args: Record<string, unknown> | undefined): boolean {
  if (args === undefined) return false;
  return args.wait === true || (typeof args.match === "string" && args.match !== "");
}

function markTriggerAnnounced(policy: JobPolicy, trigger: string): void {
  if (trigger === "silent") policy.announced.silent = true;
  else if (trigger === "deadline") policy.announced.deadline = true;
}

function incrementActiveWait(hostState: HostState, jobId: string): void {
  hostState.activeWaits.set(jobId, (hostState.activeWaits.get(jobId) ?? 0) + 1);
}

function decrementActiveWait(hostState: HostState, jobId: string): void {
  const count = hostState.activeWaits.get(jobId) ?? 0;
  if (count <= 1) hostState.activeWaits.delete(jobId);
  else hostState.activeWaits.set(jobId, count - 1);
}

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

export function apply(rootCtx: KagariContext, config: JobWatchdogConfig = {}): JobWatchdogHandle {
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
  const settings: ResolvedJobWatchdogSettings = {
    enabled: config.enabled ?? DEFAULTS.enabled,
    minChars: config.minChars ?? DEFAULTS.minChars,
    minLines: config.minLines ?? DEFAULTS.minLines,
    quietMs,
    durationMs,
    wakeBudget: config.wakeBudget ?? DEFAULTS.wakeBudget,
    watchInteractiveSilent: config.watchInteractiveSilent ?? DEFAULTS.watchInteractiveSilent,
  };

  const hostState = hostStateFor(rootCtx);
  const policies = hostState.policies;

  const activeSettings = (): ResolvedJobWatchdogSettings => hostState.leader?.settings ?? settings;

  const deliver = (
    activeCtx: KagariContext,
    policy: JobPolicy,
    job: JobRecordLike,
    trigger: string,
  ): boolean => {
    // A job the creating tool call is still waiting on is observed, not
    // forgotten: its tool result is the delivery, so hold every notice.
    if (!policy.armed) return false;
    // Displacement suppression (W13): while the target has not consumed the
    // previous notice, skip the next one and keep accumulating unread content.
    // Settlement is the terminal fact and must never be displaced.
    if (trigger !== "settled" && policy.pendingNoticeId !== undefined) return false;
    const target =
      activeCtx.agents?.get(policy.target) ??
      (policy.owner === undefined ? undefined : activeCtx.agents?.get(policy.owner));
    if (target === undefined) return false;
    const notice = buildNotice(policy, job, trigger);
    // Record before handing off: an idle target can claim the message during
    // the same turn, and the claim handler must find the pending id.
    if (policy.wakes >= activeSettings().wakeBudget) {
      // The wake budget is spent. Queuing this text would deliver a snapshot:
      // by the time the session next runs, the job may have settled and the
      // line "still quiet for 3 minutes" would be false. Mark the fact and
      // re-derive it at the next step boundary instead, and mark the trigger
      // announced so subsequent 15s ticks do not re-arm `refreshOnStep` in a loop.
      policy.refreshOnStep = true;
      policy.refreshTrigger = trigger;
      markTriggerAnnounced(policy, trigger);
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
    activeJobs: JobWatchdogJobsService | undefined,
    job: JobRecordLike,
    owner: string,
    skipExistingOutput: boolean,
  ): JobPolicy => {
    const cfg = activeSettings();
    let cursor = 0;
    if (skipExistingOutput && activeJobs?.readAt !== undefined) {
      try {
        cursor = activeJobs.readAt(job.id, 0, owner).next;
      } catch {
        // An unreadable ring starts at zero; the first output event advances it.
      }
    }
    return {
      jobId: job.id,
      kind: job.kind,
      owner,
      target: owner,
      cursor,
      keywords: [],
      minChars: cfg.minChars,
      minLines: cfg.minLines,
      quietMs: cfg.quietMs,
      durationMs: cfg.durationMs,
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

  const onOutput = (activeCtx: KagariContext, policy: JobPolicy): void => {
    const activeJobs = activeCtx.jobs as JobWatchdogJobsService | undefined;
    // Any append is activity, including producer narration on the log channel.
    policy.lastActivityAt = Date.now();
    // Once wakeBudget is spent, require explicit `job_output` attention to
    // re-arm `silent` alerts so a dribbling job cannot trigger endless step notices.
    if (policy.wakes < activeSettings().wakeBudget) {
      policy.announced.silent = false;
    }
    // While the creating call still waits, its result owns the output: skip
    // the ring instead of copying the same bytes into the observer.
    if (!policy.armed || activeJobs?.readAt === undefined) return;
    let read: JobRingReadResult;
    try {
      read = activeJobs.readAt(policy.jobId, policy.cursor, policy.owner);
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
      job = activeJobs.get?.(policy.jobId, policy.owner);
    } catch {
      return;
    }
    if (job === undefined) return;
    const keyword = policy.keywords.find((candidate) => text.includes(candidate));
    if (keyword !== undefined) {
      deliver(activeCtx, policy, job, `keyword "${keyword}"`);
      return;
    }
    if (policy.unreadChars >= policy.minChars || policy.unreadLines >= policy.minLines) {
      deliver(activeCtx, policy, job, "output threshold");
    }
  };

  /** Move the cursor past output the creating call already delivered. */
  const skipBacklog = (activeJobs: JobWatchdogJobsService | undefined, policy: JobPolicy): void => {
    if (activeJobs?.readAt === undefined) return;
    try {
      policy.cursor = activeJobs.readAt(policy.jobId, 0, policy.owner).next;
    } catch {
      // An unreadable ring starts at zero; the first output event advances it.
    }
  };

  /** Arm a policy whose creating call has returned the job id. */
  const onBashResult = (activeCtx: KagariContext, value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    const record = value as { readonly jobId?: unknown; readonly kind?: unknown };
    if (typeof record.jobId !== "string") return;
    const policy = policies.get(record.jobId);
    if (policy === undefined) return;
    if (record.kind === "held") return;
    policy.armed = true;
    if (record.kind === "promoted") {
      // The promoted result already carried the output so far.
      skipBacklog(activeCtx.jobs as JobWatchdogJobsService | undefined, policy);
      policy.lastActivityAt = Date.now();
      policy.announced.silent = false;
      policy.unreadChars = 0;
      policy.unreadLines = 0;
      policy.tail = "";
    }
  };

  /** Reset attention clocks for a job the model explicitly read or waited on. */
  const resetAttention = (activeCtx: KagariContext, jobId: unknown): void => {
    if (typeof jobId !== "string" || jobId === "") return;
    const policy = policies.get(jobId);
    if (policy === undefined) return;
    if (policy.pendingNoticeId !== undefined) {
      const noticeTarget =
        (policy.pendingNoticeTarget !== undefined
          ? activeCtx.agents?.get(policy.pendingNoticeTarget)
          : undefined) ??
        activeCtx.agents?.get(policy.target) ??
        activeCtx.agents?.get(policy.owner);
      try {
        noticeTarget?.inbox?.remove?.(policy.pendingNoticeId);
      } catch {
        // Already claimed or discarded from inbox.
      }
    }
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
    policy.refreshTrigger = undefined;
  };

  /** A read or wait through `job_output` is attention: reset both clocks. */
  const onRead = (
    activeCtx: KagariContext,
    value: unknown,
    args: Record<string, unknown> | undefined,
  ): void => {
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
    resetAttention(activeCtx, jobId);
  };

  /** A released held job starts its command now, not when it was registered. */
  const onBypass = (activeCtx: KagariContext, value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    const record = value as { readonly accepted?: unknown; readonly jobId?: unknown };
    if (record.accepted !== true || typeof record.jobId !== "string") return;
    const policy = policies.get(record.jobId);
    if (policy === undefined) return;
    policy.armed = true;
    skipBacklog(activeCtx.jobs as JobWatchdogJobsService | undefined, policy);
    policy.startedAt = Date.now();
    policy.lastActivityAt = Date.now();
    policy.lastAttentionAt = Date.now();
    policy.announced = { silent: false, deadline: false };
    policy.pendingNoticeId = undefined;
    policy.pendingNoticeTarget = undefined;
  };

  const clearPendingNotice = (
    agent: AgentLike | undefined,
    message: { readonly id?: string } | undefined,
  ): void => {
    if (agent === undefined || typeof message?.id !== "string") return;
    for (const policy of policies.values()) {
      if (policy.pendingNoticeId !== message.id) continue;
      if (
        policy.pendingNoticeTarget !== agent.id &&
        policy.target !== agent.id &&
        policy.owner !== agent.id
      ) {
        continue;
      }
      policy.pendingNoticeId = undefined;
      policy.pendingNoticeTarget = undefined;
    }
  };

  const mountScopeListeners = (binding: ScopeBinding, scopeCtx: KagariContext): void => {
    binding.owner = scopeCtx;
    const disposers: Disposer[] = [];
    const ownerJobs = scopeCtx.jobs as JobWatchdogJobsService | undefined;

    const offJobEvents = ownerJobs?.events?.subscribe(
      { owners: "scope" },
      (event: JobEventLike) => {
        if (event.type === "registered") {
          // W1: observation is unconditional; `enabled` is a deployment switch,
          // never a model-facing one.
          if (
            activeSettings().enabled &&
            event.job !== undefined &&
            event.job.owner !== undefined &&
            !policies.has(event.job.id)
          ) {
            policies.set(event.job.id, createPolicy(ownerJobs, event.job, event.job.owner, false));
          }
          return;
        }
        if (event.type === "output") {
          if (event.id !== undefined) {
            const policy = policies.get(event.id);
            if (policy !== undefined) onOutput(scopeCtx, policy);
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
            hostState.activeWaits.delete(event.job.id);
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
          hostState.activeWaits.delete(event.job.id);
          const policy = policies.get(event.job.id);
          policy?.abort?.abort();
          policies.delete(event.job.id);
        }
      },
    );
    if (typeof offJobEvents === "function") disposers.push(offJobEvents);

    if (typeof scopeCtx.on === "function") {
      const push = (off: Disposer | undefined): void => {
        if (typeof off === "function") disposers.push(off);
      };
      // Alias as `ctx` locally so static host-surface checks (`check-surface.mjs`)
      // observe every subscribed DSH event directly on `.on(...)`.
      const bindEvents = (ctx: KagariContext): void => {
        if (typeof ctx.on !== "function") return;
        push(
          ctx.on(
            "tools/pre-execute",
            async (exec: ToolExecLike | undefined, next: () => Promise<unknown>) => {
              const jobId =
                exec?.name === "job_output" &&
                isWaitJobOutputArgs(exec.arguments) &&
                typeof exec.arguments?.job_id === "string" &&
                exec.arguments.job_id !== ""
                  ? exec.arguments.job_id
                  : undefined;
              const decision = await next();
              const denied =
                decision !== null &&
                typeof decision === "object" &&
                (decision as { readonly kind?: unknown }).kind === "deny";
              if (jobId !== undefined && !denied) {
                incrementActiveWait(hostState, jobId);
                if (exec !== undefined && typeof exec === "object") {
                  hostState.trackedWaitExecs.set(exec, jobId);
                }
              }
              return decision;
            },
          ),
        );

        push(
          ctx.on("tools/result", (exec: ToolExecLike, result: ToolResultLike) => {
            if (exec.name === "job_output") {
              const trackedJobId =
                typeof exec === "object" && exec !== null
                  ? hostState.trackedWaitExecs.get(exec)
                  : undefined;
              if (trackedJobId !== undefined) {
                hostState.trackedWaitExecs.delete(exec);
                decrementActiveWait(hostState, trackedJobId);
              } else if (
                isWaitJobOutputArgs(exec.arguments) &&
                typeof exec.arguments?.job_id === "string" &&
                exec.arguments.job_id !== ""
              ) {
                decrementActiveWait(hostState, exec.arguments.job_id);
              }
            }
            if (result.isError === true) return;
            if (exec.name === "job_output") onRead(ctx, result.value, exec.arguments);
            else if (exec.name === "bash") onBashResult(ctx, result.value);
            else if (exec.name === "job_bypass") onBypass(ctx, result.value);
          }),
        );

        push(
          ctx.on(
            "agent/inbox/claimed",
            (payload?: {
              readonly agent?: AgentLike;
              readonly message?: { readonly id?: string };
            }) => {
              clearPendingNotice(payload?.agent, payload?.message);
            },
          ),
        );

        push(
          ctx.on(
            "agent/inbox/discarded",
            (payload?: {
              readonly agent?: AgentLike;
              readonly message?: { readonly id?: string };
            }) => {
              clearPendingNotice(payload?.agent, payload?.message);
            },
          ),
        );

        /**
         * Deliver the facts the wake budget left behind, freshly rendered.
         *
         * A queued notice is a snapshot; a step boundary is the moment the model is
         * about to look. Re-deriving here means the model never reads a stale alarm
         * ("quiet for 3 minutes") about a job that has since finished, and it costs
         * no extra turn: the line rides a step that was going to happen anyway.
         */
        push(
          ctx.on(
            "agent/pre-step",
            async (
              { agent }: { readonly agent: AgentLike },
              next: () => Promise<PreStepDecision>,
            ) => {
              const decision = await next();
              if (decision.kind === "reject") return decision;
              const pending = [...policies.values()].filter(
                (policy) => policy.refreshOnStep && policy.target === agent.id,
              );
              if (pending.length === 0) return decision;
              const messages = [...decision.messages];
              for (const policy of pending) {
                const trigger = policy.refreshTrigger ?? "silent";
                policy.refreshOnStep = false;
                policy.refreshTrigger = undefined;
                markTriggerAnnounced(policy, trigger);
                let job: JobRecordLike | undefined;
                try {
                  job = ownerJobs?.get?.(policy.jobId, policy.owner);
                } catch {
                  continue;
                }
                // Only a live job earns a line; a settled one already has the host's
                // completion notice.
                if (job === undefined || (job.status !== "running" && job.status !== "stopping")) {
                  continue;
                }
                messages.push(buildNotice(policy, job, trigger));
                policy.unreadChars = 0;
                policy.unreadLines = 0;
                policy.tail = "";
                policy.lastAttentionAt = Date.now();
                policy.wakes += 1;
              }
              if (messages.length === decision.messages.length) return decision;
              return { ...decision, messages };
            },
          ),
        );
      };
      bindEvents(scopeCtx);
    }

    binding.disposers = disposers;
  };

  const unmountScopeListeners = (binding: ScopeBinding): void => {
    for (const off of binding.disposers) {
      try {
        off();
      } catch {
        // Already disposed during scope teardown.
      }
    }
    binding.disposers = [];
    binding.owner = undefined;
  };

  const scopeKey = scopeKeyOf(rootCtx);
  let binding = hostState.scopeBindings.get(scopeKey);
  if (binding === undefined) {
    binding = { callers: new Set(), owner: undefined, disposers: [] };
    hostState.scopeBindings.set(scopeKey, binding);
  }
  binding.callers.add(rootCtx);
  if (binding.owner === undefined) {
    mountScopeListeners(binding, rootCtx);
  }

  const member: WatchdogMember = { ctx: rootCtx, settings };
  hostState.members.add(member);
  if (hostState.leader === undefined) {
    hostState.leader = member;
  }

  const check = (): void => {
    if (hostState.leader !== member) return;
    const jobsService = rootCtx.jobs as JobWatchdogJobsService | undefined;
    const now = Date.now();
    for (const policy of policies.values()) {
      let job: JobRecordLike | undefined;
      try {
        job = jobsService?.get?.(policy.jobId, policy.owner);
      } catch {
        policy.abort?.abort();
        policies.delete(policy.jobId);
        hostState.activeWaits.delete(policy.jobId);
        continue;
      }
      if (job === undefined) {
        policy.abort?.abort();
        policies.delete(policy.jobId);
        hostState.activeWaits.delete(policy.jobId);
        continue;
      }
      if (job.status !== "running" && job.status !== "stopping") {
        // Settled: the host's completion notice is the delivery. Pushing a
        // second "you never read it" notice would be a nag about a fact the
        // model already received (omp delivers the result as the new turn and
        // stops there), so the policy simply ends here.
        policies.delete(policy.jobId);
        hostState.activeWaits.delete(policy.jobId);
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
        if (deliver(rootCtx, policy, job, "deadline")) policy.announced.deadline = true;
        continue;
      }
      const suppressInteractiveSilent =
        policy.kind === "interactive" && settings.watchInteractiveSilent !== true;
      const activelyAwaited = (hostState.activeWaits.get(policy.jobId) ?? 0) > 0;
      if (
        !suppressInteractiveSilent &&
        !activelyAwaited &&
        now - policy.lastActivityAt >= policy.quietMs &&
        !policy.announced.silent
      ) {
        if (deliver(rootCtx, policy, job, "silent")) policy.announced.silent = true;
      }
    }
  };

  if (config.managedTimer !== false) {
    const timer = setInterval(check, TICK_MS);
    timer.unref?.();
    rootCtx.effect?.(() => () => clearInterval(timer), "kagari-watchdog:job.timer");
  }
  const activeBinding = binding;
  rootCtx.effect?.(
    () => () => {
      activeBinding.callers.delete(rootCtx);
      if (activeBinding.owner === rootCtx) {
        unmountScopeListeners(activeBinding);
        const nextOwner = activeBinding.callers.values().next().value;
        if (nextOwner !== undefined) {
          mountScopeListeners(activeBinding, nextOwner);
        }
      }
      if (activeBinding.callers.size === 0) {
        unmountScopeListeners(activeBinding);
        hostState.scopeBindings.delete(scopeKey);
      }
      hostState.members.delete(member);
      if (hostState.leader === member) {
        hostState.leader = hostState.members.values().next().value;
      }
      if (hostState.members.size === 0) {
        for (const policy of policies.values()) policy.abort?.abort();
        policies.clear();
        hostState.activeWaits.clear();
      }
    },
    "kagari-watchdog:job.lifecycle",
  );

  return { check };
}
