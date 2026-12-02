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
 * output or a read (`job_output` / `job_wait`) re-arms it. There is no
 * cooldown. After `wakeBudget` notices without a read, delivery degrades to
 * step-boundary re-derivation.
 *
 * The output threshold counters are advisory: a read through `job_output` or
 * `job_wait` clears them and resets the stall timer, even though the host owns
 * the model's consuming cursor.
 */

export const name = "kagari-watchdog:job";

export const inject = ["jobs", "agents"];

/** Job/subagent watchdog horizon; longer observation belongs to monitor. */
const WATCHDOG_MAX_GAP_MS = 10 * 60 * 1000;
/** Judgment tick; also the physical floor of `quietMs`. */
const TICK_MS = 15_000;
const MIN_QUIET_MS = TICK_MS;
const MAX_QUIET_MS = WATCHDOG_MAX_GAP_MS;
const MIN_DURATION_MS = 10_000;
const MAX_DURATION_MS = WATCHDOG_MAX_GAP_MS;
const UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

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

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function formatDuration(ms) {
  if (ms !== 0 && ms % UNIT_MS.h === 0) return `${ms / UNIT_MS.h}h`;
  if (ms !== 0 && ms % UNIT_MS.m === 0) return `${ms / UNIT_MS.m}m`;
  if (ms !== 0 && ms % UNIT_MS.s === 0) return `${ms / UNIT_MS.s}s`;
  return `${ms}ms`;
}

function settingMs(value, fallback, min, max) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? clamp(value, min, max)
    : fallback;
}

function bound(text, max = 1200) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function buildNotice(policy, job, trigger) {
  const now = Date.now();
  const lines = [`kagari job ${job.id} (${job.kind}): ${job.status}`, `trigger: ${trigger}`];
  if (trigger === "silent") {
    lines.push(
      `silent: ${formatDuration(now - policy.lastActivityAt)} (quiet ${formatDuration(policy.quietMs)})`,
    );
  }
  if (trigger === "deadline") {
    lines.push(
      `running: ${formatDuration(now - policy.startedAt)} (expected ${formatDuration(policy.durationMs)})`,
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
  const text = lines.join("\n");
  return {
    role: "user",
    id: crypto.randomUUID(),
    content: [{ type: "text", text }],
    source: {
      kind: "plugin:kagari-watchdog:job",
      form: "notice",
      summary: `kagari job ${job.id}: ${trigger}`,
    },
  };
}

export function apply(ctx, config = {}) {
  const settings = {
    ...DEFAULTS,
    ...config,
    quietMs: settingMs(config.quietMs, DEFAULTS.quietMs, MIN_QUIET_MS, MAX_QUIET_MS),
    durationMs: settingMs(config.durationMs, DEFAULTS.durationMs, MIN_DURATION_MS, MAX_DURATION_MS),
  };
  // The deployment can still violate the pair; keep the invariant.
  settings.durationMs = settingMs(
    config.deadlineMs ?? config.durationMs,
    DEFAULTS.deadlineMs,
    MIN_DURATION_MS,
    MAX_DURATION_MS,
  );
  settings.quietMs = Math.min(settings.quietMs, settings.durationMs);
  /** jobId -> policy. */
  const policies = new Map();

  const deliver = (policy, job, trigger) => {
    // A job the creating tool call is still waiting on is observed, not
    // forgotten: its tool result is the delivery, so hold every notice.
    if (!policy.armed) return false;
    // Displacement suppression (W13): while the target has not consumed the
    // previous notice, skip the next one and keep accumulating unread content.
    // Settlement is the terminal fact and must never be displaced.
    if (trigger !== "settled" && policy.pendingNoticeId !== undefined) return false;
    const target =
      ctx.agents.get(policy.target) ??
      (policy.owner === undefined ? undefined : ctx.agents.get(policy.owner));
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
    if (target.status === "idle") target.followup(notice);
    else target.steer(notice);
    policy.unreadChars = 0;
    policy.unreadLines = 0;
    policy.tail = "";
    policy.wakes += 1;
    // Any delivered notice is an attempt to make the model look at the job.
    policy.lastAttentionAt = Date.now();
    return true;
  };

  const createPolicy = (job, owner, skipExistingOutput) => {
    let cursor = 0;
    if (skipExistingOutput) {
      try {
        cursor = ctx.jobs.readAt(job.id, 0, owner).next;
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
      startedAt: job.startedAt,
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

  const onOutput = (policy) => {
    // Any append is activity, including producer narration on the log channel.
    policy.lastActivityAt = Date.now();
    policy.announced.silent = false;
    // While the creating call still waits, its result owns the output: skip
    // the ring instead of copying the same bytes into the observer.
    if (!policy.armed) return;
    let read;
    try {
      read = ctx.jobs.readAt(policy.jobId, policy.cursor, policy.owner);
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
    let job;
    try {
      job = ctx.jobs.get(policy.jobId, policy.owner);
    } catch {
      return;
    }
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
  const skipBacklog = (policy) => {
    try {
      policy.cursor = ctx.jobs.readAt(policy.jobId, 0, policy.owner).next;
    } catch {
      // An unreadable ring starts at zero; the first output event advances it.
    }
  };

  /** Arm a policy whose creating call has returned the job id. */
  const onBashResult = (value) => {
    if (value === null || typeof value !== "object" || typeof value.jobId !== "string") return;
    const policy = policies.get(value.jobId);
    if (policy === undefined) return;
    if (value.kind === "held") return;
    policy.armed = true;
    if (value.kind === "promoted") {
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
  const resetAttention = (jobId) => {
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

  /** A read through `job_output` is attention: reset both clocks. */
  const onRead = (value) => {
    if (value === null || typeof value !== "object") return;
    const job = value.job;
    if (job === null || typeof job !== "object") return;
    resetAttention(job.id);
  };

  /** A `job_wait` call inspects the job's output stream and counts as attention. */
  const onJobWait = (value, args) => {
    const jobId =
      value !== null && typeof value === "object" && typeof value.jobId === "string"
        ? value.jobId
        : args !== null && typeof args === "object" && typeof args.job_id === "string"
          ? args.job_id
          : undefined;
    resetAttention(jobId);
  };

  /** A released held job starts its command now, not when it was registered. */
  const onBypass = (value) => {
    if (value === null || typeof value !== "object" || value.accepted !== true) return;
    if (typeof value.jobId !== "string") return;
    const policy = policies.get(value.jobId);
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

  ctx.effect(
    () =>
      ctx.jobs.events.subscribe({ owners: "scope" }, (event) => {
        if (event.type === "registered") {
          // W1: observation is unconditional; `enabled` is a deployment switch,
          // never a model-facing one.
          if (settings.enabled && event.job.owner !== undefined && !policies.has(event.job.id)) {
            policies.set(event.job.id, createPolicy(event.job, event.job.owner, false));
          }
          return;
        }
        if (event.type === "output") {
          const policy = policies.get(event.id);
          if (policy !== undefined) onOutput(policy);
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
          const policy = policies.get(event.job.id);
          if (policy !== undefined) {
            // The host's tool-jobs listener owns the settlement notice. The
            // policy stays alive only long enough to notice an unread result;
            // `check()` drops it after the grace window.
            policy.abort?.abort();
            policy.settledAt = Date.now();
            policy.status = "settled";
          }
          return;
        }
        if (event.type === "removed") {
          const policy = policies.get(event.job.id);
          policy?.abort?.abort();
          policies.delete(event.job.id);
        }
      }),
    "kagari-watchdog:job.events",
  );

  ctx.effect(
    () =>
      ctx.on(
        "tools/post-execute",
        async (exec, result, next) => {
          if (result.isError !== true) {
            if (exec.name === "job_output") onRead(result.value);
            else if (exec.name === "job_wait") onJobWait(result.value, exec.arguments);
            else if (exec.name === "bash") onBashResult(result.value);
            else if (exec.name === "job_bypass") onBypass(result.value);
          }
          return next();
        },
        { prepend: true },
      ),
    "kagari-watchdog:job.post-execute",
  );

  ctx.effect(
    () =>
      ctx.on("agent/inbox/claimed", ({ agent, message }) => {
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
      }),
    "kagari-watchdog:job.claimed",
  );

  /**
   * Deliver the facts the wake budget left behind, freshly rendered.
   *
   * A queued notice is a snapshot; a step boundary is the moment the model is
   * about to look. Re-deriving here means the model never reads a stale alarm
   * ("quiet for 3 minutes") about a job that has since finished, and it costs
   * no extra turn: the line rides a step that was going to happen anyway.
   */
  ctx.effect(
    () =>
      ctx.on("agent/pre-step", async ({ agent }, next) => {
        const decision = await next();
        if (decision.kind === "reject") return decision;
        const pending = [...policies.values()].filter(
          (policy) => policy.refreshOnStep && policy.target === agent.id,
        );
        if (pending.length === 0) return decision;
        const messages = [...decision.messages];
        for (const policy of pending) {
          policy.refreshOnStep = false;
          let job;
          try {
            job = ctx.jobs.get(policy.jobId, policy.owner);
          } catch {
            continue;
          }
          // Only a live job earns a line; a settled one already has the host's
          // completion notice.
          if (job.status !== "running" && job.status !== "stopping") continue;
          messages.push(buildNotice(policy, job, policy.refreshTrigger ?? "silent"));
          policy.lastAttentionAt = Date.now();
          policy.wakes += 1;
        }
        if (messages.length === decision.messages.length) return decision;
        return { ...decision, messages };
      }),
    "kagari-watchdog:job.pre-step",
  );

  const check = () => {
    const now = Date.now();
    for (const policy of policies.values()) {
      let job;
      try {
        job = ctx.jobs.get(policy.jobId, policy.owner);
      } catch {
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
    ctx.effect(() => () => clearInterval(timer), "kagari-watchdog:job.timer");
  }
  ctx.effect(
    () => () => {
      for (const policy of policies.values()) policy.abort?.abort();
      policies.clear();
    },
    "kagari-watchdog:job.policies",
  );

  return { check };
}
