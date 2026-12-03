/**
 * Lightweight session-log peek shared by the list projection.
 *
 * `list_agents` shows a one-line activity/usage brief per child. The fold keeps only
 * facts: last event time, context peak from assistant usage, output tokens, and
 * the newest AgentPort turn-activity kind (the only mid-turn liveness record).
 */

/**
 * @typedef {{ readonly aborted?: boolean }} SignalLike
 * @typedef {{ form?: unknown, kind?: unknown }} EventSourceLike
 * @typedef {{ cacheReadTokens?: number, inputTokens?: number, outputTokens?: unknown }} UsageLike
 * @typedef {{
 *   source?: EventSourceLike | null,
 *   content?: unknown,
 *   message?: { content?: unknown },
 *   usage?: UsageLike | null,
 *   kind?: unknown,
 *   at?: unknown,
 * }} ActivityEventDataLike
 * @typedef {{
 *   type?: string,
 *   time?: number,
 *   data?: ActivityEventDataLike,
 * }} ActivityEventLike
 * @typedef {{
 *   lastActivityAt?: number,
 *   contextPeak?: number,
 *   outputTokens: number,
 *   firstUserText?: string,
 *   lastActivityKind?: string,
 * }} ActivityFacts
 * @typedef {{
 *   inheritedEventCount?: unknown,
 *   session?: { inheritedEventCount?: unknown },
 *   read(from?: number, limit?: number, options?: { signal?: SignalLike }): Promise<{ events: readonly ActivityEventLike[] }>,
 *   close(): Promise<void> | void,
 * }} ActivityLogHandleLike
 * @typedef {{
 *   sessionPersistence: {
 *     open(id: string, mode: "read", options?: { signal?: SignalLike }): Promise<ActivityLogHandleLike>,
 *   },
 * }} ActivityContextLike
 */

/**
 * @param {ActivityEventLike | null | undefined} event
 * @returns {boolean}
 */
function isNotice(event) {
  const source = event?.data?.source;
  if (source === undefined || source === null) return false;
  return (
    source.form === "notice" || (typeof source.kind === "string" && source.kind.startsWith("plugin:"))
  );
}

/**
 * @param {unknown} blocks
 * @returns {string}
 */
function textOf(blocks) {
  if (!Array.isArray(blocks)) return "";
  let text = "";
  for (const block of blocks) {
    if (
      block !== null &&
      typeof block === "object" &&
      /** @type {{ type?: unknown, text?: unknown }} */ (block).type === "text" &&
      typeof /** @type {{ text?: unknown }} */ (block).text === "string"
    ) {
      text += /** @type {{ text: string }} */ (block).text;
    }
  }
  return text;
}

/** Durable liveness record AgentPort appends at most every 10 s inside a turn. */
const AGENTPORT_ACTIVITY_EVENT = "plugin:agentport/activity";

/**
 * Newest AgentPort turn-activity record in one event window.
 *
 * Selection: records are appended in order, so the last matching record wins;
 * an earlier one is preferred only when both carry a numeric `at` and that
 * winner is newer, which keeps an out-of-order window from reporting a stale
 * kind. `at` is the record's own `data.at` when it is a number and the event
 * time otherwise, and `data.at` always outranks `event.time`.
 * @param {readonly ActivityEventLike[]} events - the child's session events, oldest first.
 * @param {number} [inherited=0] - leading events inherited from the fork prefix.
 * @returns {{ at: number | undefined, kind: string } | undefined} `{ at, kind }` of the newest own record, or undefined when none.
 */
export function newestAgentPortActivity(events, inherited = 0) {
  /** @type {{ at: number | undefined, kind: string } | undefined} */
  let newest;
  let index = -1;
  for (const event of events) {
    index += 1;
    if (index < inherited) continue;
    if (event.type !== AGENTPORT_ACTIVITY_EVENT) continue;
    const kind = event.data?.kind;
    if (typeof kind !== "string") continue;
    const at = typeof event.data?.at === "number" ? event.data.at : event.time;
    if (
      newest !== undefined &&
      typeof at === "number" &&
      typeof newest.at === "number" &&
      at < newest.at
    ) {
      continue;
    }
    newest = { at, kind };
  }
  return newest;
}

/**
 * Fold a child's session events into list-facing facts.
 * @param {readonly ActivityEventLike[]} events
 * @param {number} [inherited=0]
 * @returns {ActivityFacts}
 */
export function foldActivity(events, inherited = 0) {
  /** @type {number | undefined} */
  let lastActivityAt;
  /** @type {string | undefined} */
  let firstUserText;
  let sawAssistant = false;
  let contextPeak = 0;
  let outputTokens = 0;
  let index = -1;
  for (const event of events) {
    index += 1;
    if (event.type === "assistant/message" && index >= inherited) sawAssistant = true;
    if (
      index >= inherited &&
      firstUserText === undefined &&
      !sawAssistant &&
      typeof event.type === "string" &&
      event.type.startsWith("user/") &&
      !isNotice(event)
    ) {
      const text = textOf(event.data?.content ?? event.data?.message?.content);
      if (text !== "") firstUserText = text;
    }
    if (
      typeof event.time === "number" &&
      (lastActivityAt === undefined || event.time > lastActivityAt)
    ) {
      lastActivityAt = event.time;
    }
    if (event.type !== "assistant/message") continue;
    const usage = event.data?.usage;
    if (usage === undefined || usage === null || typeof usage !== "object") continue;
    const context = (usage.cacheReadTokens ?? 0) + (usage.inputTokens ?? 0);
    if (context > contextPeak) contextPeak = context;
    if (typeof usage.outputTokens === "number") outputTokens += usage.outputTokens;
  }
  const activity = newestAgentPortActivity(events, inherited);
  return {
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
    ...(contextPeak === 0 ? {} : { contextPeak }),
    outputTokens,
    ...(firstUserText === undefined ? {} : { firstUserText }),
    ...(activity === undefined ? {} : { lastActivityKind: activity.kind }),
  };
}

/**
 * Read and fold one child's log; never throws (list must stay available).
 * @param {ActivityContextLike} ctx
 * @param {string} id
 * @param {SignalLike} [signal]
 * @returns {Promise<ActivityFacts | undefined>}
 */
export async function peekActivity(ctx, id, signal) {
  try {
    const handle = await ctx.sessionPersistence.open(id, "read", { signal });
    try {
      const { events } = await handle.read(0, undefined, { signal });
      const inherited =
        typeof handle.inheritedEventCount === "number"
          ? handle.inheritedEventCount
          : typeof handle.session?.inheritedEventCount === "number"
            ? handle.session.inheritedEventCount
            : 0;
      return foldActivity(events, inherited);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * One-line brief for list output.
 * @param {Partial<ActivityFacts> | undefined} facts
 * @returns {string | undefined}
 */
export function usageBrief(facts) {
  if (facts === undefined) return undefined;
  /** @type {string[]} */
  const parts = [];
  if (typeof facts.contextPeak === "number" && facts.contextPeak > 0) {
    parts.push(`ctx${Math.round(facts.contextPeak / 1000)}k`);
  }
  if (typeof facts.outputTokens === "number" && facts.outputTokens > 0) {
    parts.push(`out${Math.round(facts.outputTokens / 1000)}k`);
  }
  return parts.length === 0 ? undefined : parts.join(" ");
}

/**
 * Live activity facts a catalog row carries, if any.
 *
 * AgentPort adds these to a child's row because it flushes the child session log
 * only at settlement, so the durable fold cannot see a running turn. The pair
 * crosses a package boundary as untyped row fields, so each one is type-narrowed
 * here: the readers compare them against the log fold without re-deriving the
 * validation discipline. A row carrying neither yields empty facts, and the
 * caller's log fold then stands.
 * @param {{ lastActivityAt?: unknown, lastActivityKind?: unknown } | null | undefined} entry - one catalog row from the host's child listing.
 * @returns {{ lastActivityAt?: number, lastActivityKind?: string }} `{ lastActivityAt?, lastActivityKind? }`; empty when the row has none.
 */
export function rowActivity(entry) {
  const at = entry?.lastActivityAt;
  const kind = entry?.lastActivityKind;
  return {
    ...(typeof at === "number" ? { lastActivityAt: at } : {}),
    ...(typeof kind === "string" ? { lastActivityKind: kind } : {}),
  };
}
