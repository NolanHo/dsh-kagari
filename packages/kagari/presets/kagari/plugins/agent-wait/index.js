/**
 * `kagari-agent-wait` — the scheduler's wait operation.
 *
 * `wait_agent` blocks until one of the caller's direct children reaches a
 * state worth reporting, then reports one status line per child. It never
 * returns the child's text: the closing message belongs to the framework
 * settlement notice, which is the only content channel. Keeping one channel is
 * what removes the duplicate-notice bookkeeping the previous `subagent_read`
 * needed.
 *
 * Two kinds of fact decide "this child is done for the turn I care about": the
 * host lifecycle pair (`subagent/start` → `subagent/end` with a matching
 * `runId`) and the child's own durable log (queued input after the last
 * `turn/end` means a turn is still owed). A child whose log cannot be read
 * reports `unconfirmed` instead of claiming success.
 *
 * Derived from omdsh-dev/dsh-better-dsh `packages/dsh-better-subagent`
 * (`wait_subagent`): status lines, runId pairing, durable-log fold, the
 * `unconfirmed` state. Changed here: the argument is `agent` (name or id), a
 * 5-minute floor instead of 15, a structured result, and the log read through
 * `ctx.sessionPersistence` so the tool can live in a preset. Apache-2.0; see
 * NOTICE.
 */

import { childStatus, directChildren } from "../lib/subagents.js";

export const name = "kagari-agent-wait";

export const inject = ["tools", "subagents", "agents", "sessionPersistence"];

/** Default wait window when the caller omits one. */
export const DEFAULT_TIMEOUT_MS = 300_000;
/** Floor for a caller-supplied window: a shorter wait is raised to this. */
export const MIN_TIMEOUT_MS = 300_000;
/** Ceiling for a caller-supplied window. */
/**
 * Longest blocking window.
 *
 * Ten minutes, not an hour: a longer wait is a turn spent doing nothing, while
 * the settlement notice already starts the parent's next turn on its own. A
 * recorded session burned five consecutive fifteen-minute waits on one child
 * (seventy-five minutes of a blocked turn) before the notice finally arrived.
 */
export const MAX_TIMEOUT_MS = 600_000;

/**
 * Render a wait budget the way a reader says it: `10m`, not `10m 0s`.
 * @param {number} ms - millisecond budget.
 * @returns {string} compact duration.
 */
function shortDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1_000));
  if (total >= 3_600 && total % 3_600 === 0) return `${total / 3_600}h`;
  if (total >= 60 && total % 60 === 0) return `${total / 60}m`;
  return `${total}s`;
}
/** Grace for a just-dispatched child that has not started running yet. */
export const START_GRACE_MS = 30_000;

/** Re-evaluation period while waiting; lifecycle events usually wake it sooner. */
const POLL_MS = 500;

/** Longest reason a status line carries before it is cut; a log line, not a report. */
const DETAIL_CHARS = 240;

/** Status words the tool reports, plus two internal "keep waiting" states. */
const DONE = "done";
const NOT_STARTED = "not_started";
const ENDED_EARLIER = "ended_earlier";
const UNCONFIRMED = "unconfirmed";

/**
 * Raise a caller's window into the accepted range.
 * @param {unknown} requested - `timeout_ms` from the tool call.
 * @returns {number}
 */
export function resolveTimeout(requested) {
  if (typeof requested !== "number" || !Number.isFinite(requested)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.trunc(requested)));
}

/**
 * Normalize the `agent` argument into an ordered, de-duplicated reference
 * list.
 * @param {unknown} raw - a string, or an array of strings.
 * @returns {string[]}
 */
export function normalizeRefs(raw) {
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  const refs = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed !== "" && !refs.includes(trimmed)) refs.push(trimmed);
  }
  return refs;
}

/**
 * Fold a child's durable log into the facts that decide "is a turn still owed".
 *
 * `agent/inbox/spliced` records insertions and removals: a turn claims input by
 * removing it, and a cancellation removes it with an outcome, so folding queue
 * lengths per target clears claimed or canceled input instead of leaving a
 * stale "queued after the last turn end" forever.
 * @param {object} handle - opaque session handle from `sessionPersistence`.
 * @returns {Promise<{pending: boolean, lastTurnEnd: number} | undefined>}
 */
export async function foldTurns(handle) {
  const { events } = await handle.read(0, undefined, {});
  if (!Array.isArray(events)) return undefined;
  const inherited =
    typeof handle.inheritedEventCount === "number" && handle.inheritedEventCount > 0
      ? handle.inheritedEventCount
      : 0;
  const own = events.slice(inherited);
  const queue = { "next-turn": 0, "next-step": 0 };
  let lastTurnEnd = -1;
  let lastReason;
  for (let index = 0; index < own.length; index += 1) {
    const event = own[index];
    const seq = typeof event?.seq === "number" ? event.seq : index;
    if (event?.type === "turn/end") {
      lastTurnEnd = seq;
      lastReason = event.data?.reason;
      continue;
    }
    if (event?.type !== "agent/inbox/spliced") continue;
    const data = event.data ?? {};
    const target = data.target === "next-step" ? "next-step" : "next-turn";
    const inserted = Array.isArray(data.inserted) ? data.inserted.length : 0;
    const removed = Number.isSafeInteger(data.removedCount) ? data.removedCount : 0;
    if (inserted > 0) queue[target] += inserted;
    if (removed > 0) queue[target] = Math.max(0, queue[target] - removed);
  }
  return { pending: queue["next-turn"] + queue["next-step"] > 0, lastTurnEnd, lastReason };
}

/**
 * Say why a child's last turn ended, in one short line.
 *
 * The settlement notice only ever says "failed before it finished": the reason
 * lives in the child's own log. A parent deciding whether to retry, escalate, or
 * fix something needs that reason, so it travels on the status line instead.
 * @param {unknown} reason - the `turn/end` reason object.
 * @returns {string | undefined} one line, or undefined when there is nothing to add.
 */
export function describeReason(reason) {
  if (reason === null || typeof reason !== "object") return undefined;
  const kind = typeof reason.kind === "string" ? reason.kind : undefined;
  if (kind === "error") {
    const message = reason.error?.message;
    if (typeof message !== "string" || message.trim() === "") return "failed with no message";
    return firstLine(message);
  }
  if (kind === "aborted") {
    const why = reason.reason?.kind;
    return typeof why === "string" ? `aborted: ${why}` : "aborted";
  }
  return undefined;
}

/**
 * Collapse a multi-line error into the one line a status row can carry.
 * @param {string} text - the raw message.
 * @returns {string} first non-empty line, capped at {@link DETAIL_CHARS}.
 */
function firstLine(text) {
  const line =
    text
      .split("\n")
      .map((part) => part.trim())
      .find((part) => part !== "") ?? text.trim();
  return line.length > DETAIL_CHARS ? `${line.slice(0, DETAIL_CHARS - 1)}…` : line;
}

/**
 * Read one child's durable turn account.
 * @returns {Promise<object | undefined>} undefined when the log cannot be read.
 */
async function readTurns(ctx, id, signal) {
  let handle;
  try {
    handle = await ctx.sessionPersistence.open(id, "read", { signal });
    return await foldTurns(handle);
  } catch {
    return undefined;
  } finally {
    try {
      handle?.dispose?.();
    } catch {
      // A handle that already closed is not worth surfacing.
    }
  }
}

/**
 * Wait until `decide` reports readiness, the deadline passes, or the caller
 * aborts.
 * @returns {Promise<"ready" | "timeout">}
 */
function waitUntil(decide, wakeups, deadline, signal) {
  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      done = true;
      wakeups.delete(check);
      clearInterval(poll);
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const settle = (value) => {
      if (done) return;
      cleanup();
      resolve(value);
    };
    const onAbort = () => {
      if (done) return;
      cleanup();
      reject(signal.reason ?? new Error("wait_agent aborted"));
    };
    // `check` re-evaluates; it is registered as a wakeup so a lifecycle event
    // can short-circuit the poll interval.
    const check = () => {
      void Promise.resolve(decide()).then(
        (ready) => {
          if (ready) settle("ready");
        },
        () => undefined,
      );
    };
    const poll = setInterval(check, POLL_MS);
    const timer = setTimeout(() => settle("timeout"), Math.max(0, deadline - Date.now()));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
    wakeups.add(check);
    check();
  });
}

export function apply(ctx) {
  /** childId -> { runId } of the most recent activation start observed since mount. */
  const started = new Map();
  /** childId -> { runId, stopReason, local } of the most recent activation end. */
  const settled = new Map();
  /** Live waiters, so a lifecycle event re-evaluates them without waiting for the poll. */
  const wakeups = new Set();

  ctx.effect(() => {
    const offStart = ctx.on("subagent/start", (info) => {
      if (typeof info?.id !== "string") return;
      started.set(info.id, { runId: info.runId });
      for (const wake of [...wakeups]) wake();
    });
    const offEnd = ctx.on("subagent/end", (info) => {
      if (typeof info?.id !== "string") return;
      settled.set(info.id, {
        runId: info.runId,
        stopReason: info.stopReason,
        local: info.local,
      });
      for (const wake of [...wakeups]) wake();
    });
    return () => {
      offStart?.();
      offEnd?.();
    };
  }, "kagari-agent-wait.lifecycle");

  /**
   * Status through the shared child rule.
   *
   * The entry comes from the caller's direct-child list, which is also what
   * `list_agents` and the turn guard read; an id that list does not know (an
   * already-settled child) falls back to the live Agent.
   * @param id - child Session id.
   * @returns "running" or "ready".
   */
  const statusOf = (id, entries) => {
    const entry = entries?.find((candidate) => candidate.id === id);
    if (entry !== undefined) return childStatus(ctx, entry) === "running" ? "running" : "ready";
    const agent = ctx.agents?.get?.(id);
    return agent === undefined ? "ready" : agent.status === "running" ? "running" : "ready";
  };

  /**
   * Decide one child's state from host-provable facts only.
   * @returns {Promise<{state: string, stopReason?: string}>} `running`, `pending`
   *   and `awaiting` mean "keep waiting".
   */
  /**
   * The one-line reason a child's last turn ended, when it did not simply finish.
   * @param {{lastReason?: unknown}} turns - folded turn account.
   * @returns {{detail?: string}} a spreadable fragment so callers stay terse.
   */
  const detailOf = (turns) => {
    const line = describeReason(turns?.lastReason);
    return line === undefined ? {} : { detail: line };
  };

  async function evaluate(id, signal, entries) {
    if (statusOf(id, entries) === "running") return { state: "running" };
    const end = settled.get(id);
    const start = started.get(id);
    const turns = await readTurns(ctx, id, signal);
    if (statusOf(id, entries) === "running") return { state: "running" };
    // No observed start is the same case as a matching one: nothing newer has
    // begun, so this end is the terminal edge of the run being awaited.
    const endMatchesStart = end !== undefined && (start === undefined || end.runId === start.runId);
    if (end !== undefined && endMatchesStart) {
      if (turns !== undefined) {
        return turns.pending
          ? { state: "pending" }
          : {
              state: DONE,
              stopReason: end.stopReason ?? "completed",
              ...detailOf(turns),
            };
      }
      // An external child may have no readable local Session; a native one must.
      return end.local === false
        ? { state: DONE, stopReason: end.stopReason ?? "completed" }
        : { state: UNCONFIRMED };
    }
    if (end !== undefined) return { state: "running" };
    if (turns === undefined) return { state: UNCONFIRMED };
    if (turns.pending) return { state: "pending" };
    if (turns.lastTurnEnd >= 0) return { state: ENDED_EARLIER };
    return { state: "awaiting" };
  }

  ctx.tools.register({
    name: "wait_agent",
    description:
      "Block until one of your direct children finishes its current turn, then report one status line per child. Pass every id or name in `agent` (a string or an array); all are awaited together and the call returns as soon as anything you asked about is ready. This tool never returns the child's text: the closing message arrives as the settlement notice right after. Use it when your next step needs the result; a child that already finished earlier reports `ended_earlier`, and its notice was delivered before. Not for background jobs (use `job_output`).",
    parameters: {
      type: "object",
      properties: {
        agent: {
          anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, minItems: 1 }],
          description:
            "A direct child's name from `list_agents`, or its durable session id. A string or an array of them.",
        },
        timeout_ms: {
          type: "integer",
          description:
            "Shared wait window in milliseconds: 300000 is five minutes and the default, anything below it is raised to five minutes, and the ceiling is 600000 (ten minutes). A child that needs longer does not need a longer wait — end the turn, and its settlement notice opens your next one. Omit for the default.",
        },
      },
      required: ["agent"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["timedOut"],
        properties: {
          timedOut: { type: "boolean" },
          results: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "string" },
                ref: { type: "string" },
                state: { type: "string" },
                stopReason: { type: "string" },
                detail: { type: "string" },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const lines = (value.results ?? []).map((entry) => {
          const status =
            entry.stopReason === undefined
              ? `- ${entry.ref}: ${entry.state}`
              : `- ${entry.ref}: ${entry.state} (${entry.stopReason})`;
          // 中文：失败原因放在状态行里。结算通知只说「failed before it finished」，
          // 原因只存在子会话自己的日志里 —— 父会话要据此决定重试还是升级。
          return entry.detail === undefined ? status : `${status} — ${entry.detail}`;
        });
        const head = value.timedOut
          ? "wait_agent: timed out; these children are still running."
          : "wait_agent: ready.";
        return [{ type: "text", text: [head, ...lines].join("\n") }];
      },
    },
    // 中文：卡片头部与展开体。没有 presentCall 时宿主把参数原样当 JSON 打印
    // （截图里那块「输入 {...}」），有了它宿主改用通用卡片：一行标题 + 待等的引用列表。
    presentCall(args) {
      const refs = normalizeRefs(args?.agent);
      const who =
        refs.length === 0 ? "a child" : refs.length === 1 ? refs[0] : `${refs.length} children`;
      return {
        card: "generic",
        title: `Wait for ${who} (${shortDuration(resolveTimeout(args?.timeout_ms))} cap)`,
        ...(refs.length === 0 ? {} : { content: [{ type: "text", text: refs.join("\n") }] }),
      };
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const caller = exec.agent;
      if (caller === undefined) throw new Error("wait_agent requires a calling agent");
      const refs = normalizeRefs(args.agent);
      if (refs.length === 0) {
        throw new Error('wait_agent: "agent" must be a non-empty string or an array of strings');
      }
      const entries = await directChildren(ctx, caller.id, exec.signal);
      const known = new Set(entries.map((entry) => entry.id));
      const targets = [];
      const unknown = [];
      for (const ref of refs) {
        if (known.has(ref)) {
          targets.push({ ref, id: ref });
          continue;
        }
        let id;
        try {
          id = await ctx.subagents.resolveName(caller, ref, exec.signal);
        } catch {
          id = undefined;
        }
        if (id === undefined || !known.has(id)) {
          unknown.push(ref);
          continue;
        }
        if (!targets.some((target) => target.id === id)) targets.push({ ref, id });
      }
      if (unknown.length > 0) {
        throw new Error(
          `wait_agent: ${unknown.map((ref) => `"${ref}"`).join(", ")} ` +
            "not a direct child of this agent (list_agents shows your children; only depth-1 children can be awaited)",
        );
      }

      const deadline = Date.now() + resolveTimeout(args.timeout_ms);
      const startedAt = Date.now();
      /** Terminal outcomes decided so far, keyed by child id. */
      const outcomes = new Map();

      // One shared window: as soon as anything the caller asked about is ready,
      // the call returns with every target that is ready at that moment; the
      // others keep running and a later wait can pick them up.
      const decide = async () => {
        for (const target of targets) {
          if (outcomes.has(target.id)) continue;
          const fact = await evaluate(target.id, exec.signal, entries);
          if (fact.state === "running" || fact.state === "pending" || fact.state === "awaiting") {
            // A child that never started gets a grace, then reports not_started.
            if (
              fact.state === "awaiting" &&
              Date.now() - startedAt >= START_GRACE_MS &&
              !started.has(target.id) &&
              !settled.has(target.id)
            ) {
              outcomes.set(target.id, { state: NOT_STARTED });
              return true;
            }
            continue;
          }
          outcomes.set(target.id, fact);
          return true;
        }
        return false;
      };

      const build = (timedOut) => ({
        timedOut,
        results: targets
          .filter((target) => outcomes.has(target.id))
          .map((target) => {
            const fact = outcomes.get(target.id);
            return {
              id: target.id,
              ref: target.ref,
              state: fact.state,
              ...(fact.stopReason === undefined ? {} : { stopReason: fact.stopReason }),
              ...(fact.detail === undefined ? {} : { detail: fact.detail }),
            };
          }),
      });

      if (await decide()) return build(false);
      const outcome = await waitUntil(decide, wakeups, deadline, exec.signal);
      return build(outcome === "timeout");
    },
  });
}
