/**
 * `kagari-watchdog:stalled` — the preset-side ceiling for a turn that never ends.
 *
 * The host owns no turn deadline and no way to force a loop phase to reset:
 * `Agent.cancel()` raises a cooperative abort signal only, so a turn whose
 * awaited step never observes it stays `running` forever. The strongest thing a
 * kagari override can do is therefore: detect the silence, make the same cancel
 * attempt the `interrupt` tool makes, append a durable record on the child's own
 * log, and tell the parent the truth once.
 *
 * What this policy can do:
 * - watch the open turns of the live child agents this process hosts — including
 *   the ones already `running` when it mounts — and notice that one stopped
 *   appending session records for `stallMs`;
 * - attempt `cancel({ kind: 'user' }, { keepInbox: true })` once per turn and, if
 *   the turn is still open `escalateMs` later, report the failed attempt once;
 * - leave two durable `plugin:kagari/turn-watchdog` records behind so the stall
 *   survives this process, and notify the parent in the watchdog notice idiom.
 *
 * What it cannot do, and does not pretend to:
 * - it cannot end a turn. The cancel lands only if the host loop observes it; a
 *   turn that ignores it stays `running` until the host itself unwinds.
 * - it never appends `turn/end` or any other host-owned terminal record. The
 *   host loop appends its own when (if) it unwinds, so an external one would
 *   duplicate the terminal fact instead of creating it.
 * - it never touches `agent.status`, never calls `runMaintenance`, and owns no
 *   timer when the watchdog core mounts it (`managedTimer: false`); mounted
 *   standalone it installs the same `tickMs` interval its siblings use.
 * - it does not watch a parentless agent. A root turn has no parent to notify,
 *   so cancelling the user's own turn would be a silent, destructive misfire.
 *   The same narrowness covers an external (AgentPort) child, which has no live
 *   Agent in this process; the heartbeat policy reads that child's log instead.
 *
 * Tracking:
 * - `agent/status` → `running` arms a turn that is not tracked yet; any other
 *   status forgets it. A repeat `running` edge does not refresh the deadline,
 *   because it is not a new turn. The only refresh paths are an appended session
 *   record and a genuine re-arm: a turn that leaves `running` and comes back
 *   starts a fresh window, and the missed deadline of the old window is gone.
 * - seeding at mount starts a window at mount time, so a child that was already
 *   `running` (including one that stalled before the preset loaded) is watched
 *   from now on: its first deadline is at most one `stallMs` away, not one
 *   `stallMs` after its real start.
 * - `session/event` refreshes every tracked entry whose session it is; an entry
 *   whose agent has moved to another session id is re-synced instead of being
 *   left on the old id.
 * - a `ctx.agents.get()` miss means "unknown", not "gone": the entry keeps its
 *   state and only the status edge (or a long absence, below) discards it, so one
 *   miss cannot throw away a live stall. To bound the map without a new timer an
 *   entry is dropped after `MISS_LIMIT` consecutive misses.
 *
 * Both windows come from config: `stallMs` (default 15 min) and `escalateMs`
 * (default 1 min). `stallMs` is also the tolerance for a long blocking step: a
 * child that appends one `tool/call` and then waits on a twenty-minute command
 * is silent by this measure, so a profile whose children routinely run long
 * blocking calls must raise it. `stallMs: 0` is the off switch — the policy then
 * registers nothing, so it can neither cancel nor notify.
 *
 * Escalation asks "is the turn still open", not "has it gone silent again": past
 * `escalateMs` with the agent still `running`, a child that kept logging through
 * a cancel that never landed is still reported as `cancel-ineffective` — once,
 * because the turn did not close either way. The notice wording branches: when
 * records resumed after the request it says so and says this watchdog will not
 * intercede again, without calling a working child lost. Neither notice repeats
 * for the same turn, however often the core ticks.
 */

export const name = "kagari-watchdog:stalled";

export const inject = ["agents"];

/** Durable record type written to the child's own session log. */
const RECORD_TYPE = "plugin:kagari/turn-watchdog";

/** Notice source kind; the `plugin:` prefix marks a preset-originated message. */
const SOURCE_KIND = `plugin:${name}`;

/** Consecutive registry misses after which an entry is treated as gone. */
const MISS_LIMIT = 20;

const DEFAULTS = {
  stallMs: 900_000,
  escalateMs: 60_000,
  /** Only used when the policy is mounted standalone (`managedTimer` unset). */
  tickMs: 15_000,
};

/** Whole seconds, as the notices state durations. */
function seconds(ms) {
  return Math.floor(ms / 1000);
}

/**
 * @param ctx - preset context with the `agents` service.
 * @param {{ stallMs?: number, escalateMs?: number, tickMs?: number,
 *   managedTimer?: boolean }} [config] - silent window inside one open turn, the
 *   post-cancel window for the turn to close, and the standalone tick; the core
 *   mount passes `managedTimer: false` because it drives `check()` itself.
 * @returns {{ check: () => Promise<void> }} the tick the watchdog core drives.
 */
export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config };

  /** Open turns by agent id; each entry is re-armed by the next `running` edge. */
  const turns = new Map();

  /**
   * One durable record on the child's own log. A session that closed under the
   * tick must not reject the tick, so the append is best-effort.
   * @param agent - the live child Agent.
   * @param data - record payload describing what was attempted.
   */
  const appendRecord = (agent, data) => {
    try {
      agent.session.append(RECORD_TYPE, data);
    } catch {
      // The host may close the session between the observation and the append;
      // the attempt is what the parent was told about, not the record.
    }
  };

  /**
   * Deliver one notice to the parent: `followup` when it is idle, `inject` when
   * it is working. A parent that cannot be reached is not a policy failure.
   * @param agent - the child whose parent receives the notice.
   * @param text - notice body.
   * @param summary - one-line summary for the host inbox.
   */
  const notifyParent = (agent, text, summary) => {
    const parentId = agent.session?.header?.parentSession;
    if (typeof parentId !== "string") return;
    const parent = ctx.agents.get(parentId);
    if (parent === undefined) return;
    const message = {
      role: "user",
      id: crypto.randomUUID(),
      content: [{ type: "text", text }],
      source: { kind: SOURCE_KIND, form: "notice", summary },
    };
    try {
      if (parent.status === "idle") parent.followup(message);
      else parent.inject(message);
    } catch {
      // A parent that rejects delivery already has the durable record.
    }
  };

  /** A turn carries a parent, so only a child's session can be watched. */
  const watched = (agent) =>
    agent !== undefined &&
    agent.status === "running" &&
    typeof agent.session?.header?.parentSession === "string";

  const arm = (agent, at = Date.now()) => {
    turns.set(agent.id, {
      sessionId: agent.session?.id ?? agent.id,
      lastEventAt: at,
      stalledMs: 0,
      misses: 0,
      cancelRequestedAt: undefined,
      escalatedAt: undefined,
    });
  };

  // `stallMs: 0` (or anything not positive) is the off switch: no subscription,
  // no seed, no timer, so no tick can ever cancel or notify.
  if (!(settings.stallMs > 0)) return { check: async () => {} };

  // Seed from the live registry: a child that was already stalled before this
  // preset mounted publishes no `running` edge, and that is exactly the case
  // the policy exists for. Its window starts here, so its first deadline is at
  // most one `stallMs` away.
  const seededAt = Date.now();
  for (const agent of ctx.agents.list?.() ?? []) {
    if (watched(agent) && !turns.has(agent.id)) arm(agent, seededAt);
  }

  ctx.effect(
    () =>
      ctx.on("agent/status", ({ agent, status }) => {
        if (agent === undefined || typeof agent.id !== "string") return;
        if (status !== "running") {
          turns.delete(agent.id);
          return;
        }
        // The parentless check is the policy's scope, not the child's state: a
        // root turn has no one to notify.
        if (!watched(agent)) return;
        // A repeat `running` edge is not a new turn, so it must not refresh the
        // window; only a turn that left `running` and came back re-arms.
        if (!turns.has(agent.id)) arm(agent);
      }),
    "kagari-watchdog:stalled.status",
  );

  ctx.effect(
    () =>
      ctx.on("session/event", (session, event) => {
        if (session === undefined || typeof session.id !== "string") return;
        // No record means nothing was appended, so nothing refreshed.
        if (event === undefined) return;
        const now = Date.now();
        // Every matching entry, not just the first: two entries may share a
        // session id, and starving one of them would cancel a logging child.
        for (const [agentId, turn] of turns) {
          const liveSessionId = ctx.agents.get(agentId)?.session?.id;
          if (typeof liveSessionId === "string" && liveSessionId !== turn.sessionId)
            turn.sessionId = liveSessionId;
          if (turn.sessionId !== session.id && agentId !== session.id) continue;
          // Every appended record is progress: assistant output, tool
          // call/result, and step boundaries all refresh the deadline. A child
          // inside one long blocking step appends nothing until it returns, so
          // it is indistinguishable from a stalled one at this granularity —
          // `stallMs` is the tolerance for that too.
          turn.lastEventAt = now;
        }
      }),
    "kagari-watchdog:stalled.event",
  );

  const check = async () => {
    const now = Date.now();
    for (const [agentId, turn] of turns) {
      const agent = ctx.agents.get(agentId);
      if (agent === undefined) {
        // A miss is not proof that the turn is over: the status edge is the
        // authoritative disarm, and a registry that lost the agent for one tick
        // must not silently throw away a live stall.
        turn.misses += 1;
        if (turn.misses >= MISS_LIMIT) turns.delete(agentId);
        continue;
      }
      turn.misses = 0;
      if (agent.status !== "running") {
        turns.delete(agentId);
        continue;
      }
      const liveSessionId = agent.session?.id;
      if (typeof liveSessionId === "string" && liveSessionId !== turn.sessionId)
        turn.sessionId = liveSessionId;
      if (turn.cancelRequestedAt === undefined) {
        const silentMs = now - turn.lastEventAt;
        if (silentMs < settings.stallMs) continue;
        turn.cancelRequestedAt = now;
        turn.stalledMs = silentMs;
        // The sanctioned attempt, and the whole of what the preset can do about
        // a stuck loop phase. A host that refuses it is not a policy failure.
        try {
          agent.cancel({ kind: "user" }, { keepInbox: true });
        } catch {
          // Deliberately ignored: the record and the notice still report the
          // attempt, which is the true state.
        }
        appendRecord(agent, { action: "cancel-requested", stalledMs: silentMs });
        notifyParent(
          agent,
          [
            `kagari watchdog: child ${agentId} has been silent for ${seconds(silentMs)}s inside one open turn (stall window ${seconds(settings.stallMs)}s); a cancel was requested with the inbox preserved, and the turn is still open.`,
            "",
            `The preset cannot force a turn to end and cannot append its own turn/end, so a child that does not settle must be treated as lost. No further action is available from the preset; do not block on it again.`,
          ].join("\n"),
          `kagari watchdog: ${agentId} silent ${seconds(silentMs)}s, cancel requested`,
        );
        continue;
      }
      if (turn.escalatedAt !== undefined) continue;
      if (now - turn.cancelRequestedAt < settings.escalateMs) continue;
      turn.escalatedAt = now;
      const waitedMs = now - turn.cancelRequestedAt;
      const resumedMs = turn.lastEventAt - turn.cancelRequestedAt;
      appendRecord(agent, {
        action: "cancel-ineffective",
        stalledMs: turn.stalledMs,
        waitedMs,
      });
      if (resumedMs > 0) {
        // The child logged through the request: the cancel did not land, but the
        // turn is evidently alive, so the parent is not told it is lost.
        notifyParent(
          agent,
          [
            `kagari watchdog: child ${agentId} is still running ${seconds(waitedMs)}s after the cancel request; session records resumed ${seconds(resumedMs)}s after it, so the turn is alive but stayed open.`,
            "",
            `This watchdog does not intercede again for this turn, and no further action is available from the preset; do not block on it again.`,
          ].join("\n"),
          `kagari watchdog: ${agentId} resumed after cancel, turn still open`,
        );
      } else {
        notifyParent(
          agent,
          [
            `kagari watchdog: child ${agentId} is still running ${seconds(waitedMs)}s after the cancel request (stall window ${seconds(settings.stallMs)}s); the cancel did not close the turn and the preset has no way to force it.`,
            "",
            `Treat the child as lost. No further action is available from the preset; do not block on it again.`,
          ].join("\n"),
          `kagari watchdog: ${agentId} still running after cancel`,
        );
      }
    }
  };

  if (settings.managedTimer !== false) {
    const timer = setInterval(() => void check(), settings.tickMs);
    timer.unref?.();
    ctx.effect(() => () => clearInterval(timer), "kagari-watchdog:stalled.timer");
  }
  return { check };
}
