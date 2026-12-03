/**
 * Reading a child's own session log.
 *
 * The child log is the one observation surface every child shares: kagari's
 * spawn uses parent delivery, which notifies only final states and does not
 * expose a continuable child's later turns, so heartbeat and the wake tick
 * both fold this log. They need the same two primitives: an incremental suffix
 * read and "what settlement does this window leave behind".
 */

/**
 * @typedef {object} TurnEventLike
 * @property {string} [type]
 * @property {number} [time]
 * @property {{ turn?: unknown, reason?: { kind?: unknown } }} [data]
 */

/**
 * @typedef {object} SettlementFacts
 * @property {number} settledAt
 * @property {number} [turn]
 * @property {string} stopReason
 */

/**
 * @typedef {object} ChildLogHandleLike
 * @property {number} [inheritedEventCount]
 * @property {(from: number) => Promise<{ events: readonly TurnEventLike[] }>} read
 * @property {() => Promise<void> | void} close
 */

/**
 * @typedef {object} ChildLogContextLike
 * @property {{
 *   open(id: string, mode: "read"): Promise<ChildLogHandleLike>,
 *   stat?(id: string): Promise<{ eventCount?: unknown } | undefined>,
 * }} sessionPersistence
 */

/**
 * Timestamp of the newest `turn/start` in one window.
 * @param {readonly (TurnEventLike | null | undefined)[]} events - the window, oldest first.
 * @returns {number | undefined}
 */
export function lastTurnStart(events) {
  /** @type {number | undefined} */
  let startedAt;
  for (const event of events) {
    if (event?.type === "turn/start" && typeof event.time === "number") startedAt = event.time;
  }
  return startedAt;
}

/**
 * The settlement an observation window leaves behind.
 *
 * Only the child's last turn edge decides: a `turn/end` is a settlement unless
 * a later `turn/start` shows the child running again. A window may begin
 * mid-turn, so it needs no matching start. Edges at or before `since` belong to
 * an earlier epoch (a previous turn of a resumed child) and are ignored.
 * @param {readonly (TurnEventLike | null | undefined)[]} events - the window, oldest first.
 * @param {number} [since=0] - ignore edges at or before this time; 0 accepts every edge.
 * @returns {SettlementFacts | undefined} the settlement facts, or undefined while the child is running.
 */
export function settleTail(events, since = 0) {
  /** @type {(TurnEventLike & { time: number }) | undefined} */
  let tail;
  for (const event of events) {
    if (event?.type !== "turn/start" && event?.type !== "turn/end") continue;
    if (typeof event.time !== "number" || event.time <= since) continue;
    tail = /** @type {TurnEventLike & { time: number }} */ (event);
  }
  if (tail === undefined || tail.type !== "turn/end") return undefined;
  return {
    settledAt: tail.time,
    ...(typeof tail.data?.turn === "number" ? { turn: tail.data.turn } : {}),
    stopReason: typeof tail.data?.reason?.kind === "string" ? tail.data.reason.kind : "unknown",
  };
}

/**
 * Read the child's own log suffix past `offset`.
 *
 * A forked child inherits its parent's history; only its own suffix can carry
 * its settlement, so the read starts at the end of the inherited prefix.
 * @param {ChildLogContextLike} ctx
 * @param {string} childId
 * @param {number} offset
 * @returns {Promise<{ events: readonly TurnEventLike[], next: number }>} the events and the offset the next read must start from.
 */
export async function readSuffix(ctx, childId, offset) {
  const handle = await ctx.sessionPersistence.open(childId, "read");
  try {
    const inherited =
      typeof handle.inheritedEventCount === "number" ? handle.inheritedEventCount : 0;
    const from = Math.max(offset, inherited);
    const { events } = await handle.read(from);
    return { events, next: from + events.length };
  } finally {
    await handle.close();
  }
}

/**
 * The newest `turn/end` in a window, whatever the child is doing now.
 *
 * This is the epoch baseline for a resumed child: the next settlement must be
 * newer than the turn that already ended, even when the child is mid-turn at
 * the moment a follow-up is delivered.
 * @param {readonly (TurnEventLike | null | undefined)[]} events - the window, oldest first.
 * @returns {SettlementFacts | undefined} the settlement facts, or undefined when no turn has ended.
 */
export function lastTurnEnd(events) {
  /** @type {(TurnEventLike & { time: number }) | undefined} */
  let tail;
  for (const event of events) {
    if (event?.type !== "turn/end" || typeof event.time !== "number") continue;
    tail = /** @type {TurnEventLike & { time: number }} */ (event);
  }
  if (tail === undefined) return undefined;
  return {
    settledAt: tail.time,
    ...(typeof tail.data?.turn === "number" ? { turn: tail.data.turn } : {}),
    stopReason: typeof tail.data?.reason?.kind === "string" ? tail.data.reason.kind : "unknown",
  };
}

/**
 * The newest settlement already in a child's log, used as the baseline for a
 * new observation epoch: a resumed child's next settlement must be newer.
 * @param {ChildLogContextLike} ctx
 * @param {string} childId
 * @returns {Promise<SettlementFacts | undefined>} the settlement facts, or undefined when the child has none.
 */
export async function lastSettlement(ctx, childId) {
  // A long-lived child can hold a large log, and this runs on every delivery;
  // read the tail the snapshot reports instead of the whole history. Without a
  // cheap event count, fall back to the full read.
  const tail = 400;
  try {
    const snapshot =
      typeof ctx.sessionPersistence.stat === "function"
        ? await ctx.sessionPersistence.stat(childId).catch(() => undefined)
        : undefined;
    const count = typeof snapshot?.eventCount === "number" ? snapshot.eventCount : undefined;
    const { events } = await readSuffix(
      ctx,
      childId,
      count === undefined ? 0 : Math.max(0, count - tail),
    );
    return lastTurnEnd(events);
  } catch {
    return undefined;
  }
}
