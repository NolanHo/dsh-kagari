/**
 * `kagari-watchdog:job` — default job watchdog.
 *
 * Every job owned by this composition gets a policy when it is registered, so
 * the model does not have to opt in: a job it forgets is still observed. The
 * policy carries the expected lifetime (`durationMs`) and longest silence
 * (`quietMs`); both use the deployment defaults. A caller may declare the
 * lifetime on the `bash` call itself, but there is no separate model-facing
 * watchdog override: explicit external pushes belong to the scheduler.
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
 * output, a read, or an extended duration re-arms it. There is no cooldown.
 * After `wakeBudget` notices without a read, delivery degrades to injection.
 *
 * The output threshold counters are advisory: a read through `job_output`
 * clears them and resets the stall timer, even though the host owns the
 * model's consuming cursor.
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
/** First look is never later than this, whatever the declared expectation. */
const INITIAL_DURATION_MAX_MS = WATCHDOG_MAX_GAP_MS;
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

/** Parse `"90s"`, `"5m"`, `"2h"`, or a number of milliseconds. */
function parseDuration(value, field) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(
        `invalid expect.${field}: expected a positive duration, got ${JSON.stringify(value)}`,
      );
    }
    return Math.round(value);
  }
  if (typeof value !== "string") {
    throw new Error(
      `invalid expect.${field}: expected a duration string or milliseconds, got ${JSON.stringify(value)}`,
    );
  }
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/i.exec(value);
  if (match === null) {
    throw new Error(
      `invalid expect.${field}: expected a duration like "90s", "5m", or "10m", got ${JSON.stringify(value)}`,
    );
  }
  const unit = (match[2] ?? "ms").toLowerCase();
  return Math.round(Number(match[1]) * UNIT_MS[unit]);
}

/** Clamp a declared lifetime and apply the 2x change step on extensions. */
function resolveDuration(value, previousMs, initial) {
  const requested = parseDuration(value, "duration");
  let effective = clamp(requested, MIN_DURATION_MS, MAX_DURATION_MS);
  let reason =
    requested > MAX_DURATION_MS
      ? "10m ceiling"
      : requested < MIN_DURATION_MS
        ? "10s floor"
        : undefined;
  if (initial) {
    const capped = Math.min(effective, INITIAL_DURATION_MAX_MS);
    if (capped !== effective) reason = "10min first look";
    effective = capped;
  } else if (previousMs !== undefined && effective > previousMs) {
    const capped = Math.min(effective, previousMs * 2);
    if (capped !== effective) reason = "2x extension step";
    effective = capped;
  }
  return {
    value: effective,
    notes:
      effective === requested
        ? []
        : [
            `duration clamped from ${formatDuration(requested)} to ${formatDuration(effective)}${reason === undefined ? "" : ` (${reason})`}`,
          ],
  };
}

/** Clamp a declared silence tolerance; it may never exceed the lifetime. */
function resolveQuiet(value, durationMs) {
  const requested = parseDuration(value, "quiet");
  let effective = clamp(requested, MIN_QUIET_MS, MAX_QUIET_MS);
  let reason =
    requested > MAX_QUIET_MS ? "10m ceiling" : requested < MIN_QUIET_MS ? "15s floor" : undefined;
  if (durationMs !== undefined && effective > durationMs) {
    effective = durationMs;
    reason = "job duration";
  }
  return {
    value: effective,
    notes:
      effective === requested
        ? []
        : [
            `quiet clamped from ${formatDuration(requested)} to ${formatDuration(effective)}${reason === undefined ? "" : ` (${reason})`}`,
          ],
  };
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

  /** Append an observer-side clamp note to the final tool decision. */
  const appendExpectNote = (decision, result, note) => {
    if (note === undefined || decision.kind !== "accept") return decision;
    // A value decision cannot also carry content; bash results use content.
    if (decision.value !== undefined) return decision;
    const content = decision.content ?? result.content;
    return { ...decision, content: [...content, { type: "text", text: `\n${note}` }] };
  };

  /** Apply the normalized `expect` a bash result carries; return a visible clamp note. */
  const applyExpectResult = (policy, expect) => {
    const previousQuiet = policy.quietMs;
    if (typeof expect.durationMs === "number") {
      policy.durationMs = clamp(expect.durationMs, MIN_DURATION_MS, MAX_DURATION_MS);
      policy.announced.deadline = false;
    }
    let note;
    if (typeof expect.quietMs === "number") {
      const resolved = resolveQuiet(expect.quietMs, policy.durationMs);
      policy.quietMs = resolved.value;
      if (resolved.notes.length > 0) note = `[expect] ${resolved.notes.join("; ")}`;
    }
    if (policy.quietMs > policy.durationMs) {
      policy.quietMs = policy.durationMs;
      note ??= `[expect] quiet clamped from ${formatDuration(previousQuiet)} to ${formatDuration(policy.quietMs)} (job duration)`;
    }
    return note;
  };

  /**
   * A held decision is a successful policy result, not a started job: the
   * tool body never ran, so normalize its `expect` here without arming. The
   * release (`job_bypass`) starts the clock.
   */
  const applyHeldExpect = (jobId, expect) => {
    const policy = policies.get(jobId);
    if (policy === undefined || expect === null || typeof expect !== "object") return undefined;
    const previousQuiet = policy.quietMs;
    let note;
    try {
      if (expect.duration !== undefined) {
        policy.durationMs = resolveDuration(expect.duration, undefined, true).value;
      }
      if (expect.quiet !== undefined) {
        const resolved = resolveQuiet(expect.quiet, policy.durationMs);
        policy.quietMs = resolved.value;
        if (resolved.notes.length > 0) note = `[expect] ${resolved.notes.join("; ")}`;
      }
    } catch {
      // The held result was already answered; an invalid declaration leaves
      // the deployment defaults instead of turning the held result into an error.
      return undefined;
    }
    if (policy.quietMs > policy.durationMs) {
      policy.quietMs = policy.durationMs;
      if (note === undefined) {
        note = `[expect] quiet clamped from ${formatDuration(previousQuiet)} to ${formatDuration(policy.quietMs)} (job duration)`;
      }
    }
    return note;
  };

  /** Arm a policy whose creating call has returned the job id. */

  /**
   * Adopt a job the registry never announced inside this scope.
   *
   * The event subscription is scope-filtered, and in a scheduler preset the agent
   * that owns the job is not always the scope the subscriber landed in: the job
   * then exists in the registry while `policies` stays empty, and every notice
   * this plugin owes is silently never raised. The tool result carries the job id,
   * so the registry — not the event — is the authoritative source here.
   * @param jobId - job identity taken from a tool result.
   * @returns the existing or newly adopted policy, or undefined when unknown.
   */
  const adopt = (jobId) => {
    const known = policies.get(jobId);
    if (known !== undefined) return known;
    let job;
    try {
      job = ctx.jobs.get(jobId, undefined);
    } catch {
      return undefined;
    }
    if (job === undefined || job.owner === undefined) return undefined;
    const policy = createPolicy(job, job.owner, false);
    policies.set(jobId, policy);
    return policy;
  };

  const onBashResult = (value, args) => {
    if (value === null || typeof value !== "object" || typeof value.jobId !== "string")
      return undefined;
    const policy = adopt(value.jobId);
    if (policy === undefined) return undefined;
    if (value.kind === "held") return applyHeldExpect(value.jobId, args?.expect);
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
    if (value.expect !== null && typeof value.expect === "object")
      return applyExpectResult(policy, value.expect);
    return undefined;
  };

  /** A read through `job_output` is attention: reset both clocks. */
  const onRead = (value) => {
    if (value === null || typeof value !== "object") return;
    const job = value.job;
    if (job === null || typeof job !== "object" || typeof job.id !== "string") return;
    const policy = adopt(job.id);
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
  };

  /** A released held job starts its command now, not when it was registered. */
  const onBypass = (value) => {
    if (value === null || typeof value !== "object" || value.accepted !== true) return;
    if (typeof value.jobId !== "string") return;
    const policy = adopt(value.jobId);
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
          // A producer that only narrates progress is still alive and working.
          const policy = policies.get(event.job.id);
          if (policy !== undefined) {
            policy.lastActivityAt = Date.now();
            policy.announced.silent = false;
          }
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
          let note;
          if (result.isError !== true) {
            if (exec.name === "job_output") onRead(result.value);
            else if (exec.name === "bash") note = onBashResult(result.value, exec.arguments);
            else if (exec.name === "job_bypass") onBypass(result.value);
          }
          // Prepending makes this hook the outermost policy: every inner content
          // replacement (notably admission's promoted text) runs first, then the
          // observer-side clamp note is appended to the final decision.
          const decision = await next();
          return appendExpectNote(decision, result, note);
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

  /**
   * Adopt jobs the registry knows about but this plugin never heard of.
   *
   * The registration event is scope-filtered and the tool-result hook is not
   * guaranteed to run for a preset plugin, so `policies` can stay empty while the
   * agent owns live jobs — every notice this plugin owes would then never be
   * raised. The registry is the authoritative source, and `ctx.jobs.list(session)`
   * is the read the host exposes for exactly this.
   *
   * Arming waits for a second sighting: a foreground call whose result has not
   * returned yet is indistinguishable from a background one here, and that result
   * is its own delivery.
   */
  const adoptVisible = () => {
    let agents = [];
    try {
      agents = ctx.agents.list() ?? [];
    } catch {
      return;
    }
    for (const agent of agents) {
      const sessionId = agent?.session?.id;
      if (sessionId === undefined) continue;
      let visible;
      try {
        visible = ctx.jobs.list(sessionId);
      } catch {
        continue;
      }
      if (!Array.isArray(visible)) continue;
      for (const job of visible) {
        if (job?.id === undefined || job.owner === undefined) continue;
        const known = policies.get(job.id);
        if (known === undefined) {
          const policy = createPolicy(job, job.owner, false);
          policy.seenTicks = 0;
          policies.set(job.id, policy);
          continue;
        }
        if (known.armed !== true) {
          known.seenTicks = (known.seenTicks ?? 0) + 1;
          if (known.seenTicks >= 2) known.armed = true;
        }
      }
    }
  };

  const check = () => {
    const now = Date.now();
    try {
      adoptVisible();
    } catch {
      // Adoption is opportunistic; a registry shape change must not stop the
      // policies that are already tracked.
    }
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
