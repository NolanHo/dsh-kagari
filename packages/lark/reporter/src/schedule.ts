/**
 * The calendar half of the plugin: when a room's daily and weekly windows come
 * due, as pure arithmetic over local calendar dates.
 *
 * Nothing here reads a clock, a store or a service: `now` is a parameter, the
 * answer is a function of `(kind, now, lastFiredAt, config)` alone, and the same
 * inputs always answer the same windows. That is what makes the pass testable
 * without waiting for 09:00, and what keeps a restart from firing a window that
 * already ran or skipping one that did not.
 *
 * Time is **local wall-clock**, not a fixed rate. A daily window is the local
 * day that ends at `dailyAt`; a weekly window is the local week that ends at
 * `dailyAt` on `weeklyOn`. Both endpoints are built from local calendar
 * components, so a DST transition changes how many milliseconds a window is
 * (23 h or 25 h, never 24 h on those days) without moving either endpoint off
 * its wall clock, and a month boundary is ordinary arithmetic rather than a
 * special case.
 * @module dsh-lark-reporter/schedule
 */

import type { ResolvedConfig } from "./config.ts";

/** The two report cadences. One window per kind per local day/week, at most. */
export type ReportKind = "daily" | "weekly";

/**
 * One window a pass must produce, or one it must record as skipped.
 *
 * The window is half-open — `[windowStart, windowEnd)` — and `windowEnd` is the
 * scheduled occurrence itself, never the moment the report happened to run:
 * rows that arrived after a late fire belong to the next window, so a report's
 * content does not depend on when the pass woke up.
 */
export interface DueWindow {
  readonly kind: ReportKind;
  /** Epoch ms of the previous occurrence: the start of the period this report covers. */
  readonly windowStart: number;
  /** Epoch ms of the occurrence this report belongs to: the end of the period it covers. */
  readonly windowEnd: number;
  /**
   * How late this window is, `now - windowEnd`, never negative; `0` at the
   * exact `dailyAt` minute. It is what the index records as `late_ms`.
   */
  readonly lateMs: number;
  /**
   * `true` when the window is older than `catchUpMs` and must be recorded as
   * skipped rather than reported: a week of downtime must not produce seven
   * reports on the next pass.
   */
  readonly skipped: boolean;
}

/** The wall clock a window ends at, as the two fields local `Date` building needs. */
interface WallClock {
  readonly hour: number;
  readonly minute: number;
}

/** One local calendar day, as `Date` names it (month is 1-based). */
interface LocalDay {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** The wall clock a configuration's `dailyAt` names. */
function clockOf(config: ResolvedConfig): WallClock {
  // `resolveConfig` has already refused anything that is not `HH:MM`, so the
  // digits are there to read; this parse is arithmetic, not validation.
  return {
    hour: Number(config.dailyAt.slice(0, 2)),
    minute: Number(config.dailyAt.slice(3, 5)),
  };
}

/** The local calendar day one instant falls on. */
function localDayOf(at: number): LocalDay {
  const date = new Date(at);
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
}

/**
 * The instant one local calendar day's wall clock names.
 *
 * Built from local components on purpose: `new Date(y, m - 1, d, h, min)` asks
 * the zone what that wall clock was worth *that* day, which is why a DST day
 * answers 23 h or 25 h after the day before instead of a fixed 86 400 000 ms.
 * @param day - the local day; out-of-range values roll over, as `Date` does.
 * @param clock - the wall clock on that day.
 * @returns the instant, in epoch ms.
 */
function occurrenceOf(day: LocalDay, clock: WallClock): number {
  return new Date(day.year, day.month - 1, day.day, clock.hour, clock.minute, 0, 0).getTime();
}

/**
 * The most recent occurrence of a cadence at or before `now`.
 *
 * `daily` asks for today's wall clock and steps back one local day when it is
 * still ahead; `weekly` steps back local days until it lands on `weeklyOn`. Both
 * step in *calendar* days, never in fixed milliseconds, so the answer stays on
 * `dailyAt` across a DST transition.
 * @param kind - which cadence to place.
 * @param now - the instant to place it at or before.
 * @param config - resolved configuration (`dailyAt`, `weeklyOn`).
 * @returns epoch ms of that occurrence.
 */
function mostRecentOccurrence(kind: ReportKind, now: number, config: ResolvedConfig): number {
  const clock = clockOf(config);
  const today = localDayOf(now);
  const todayAt = occurrenceOf(today, clock);
  if (kind === "daily") {
    return todayAt <= now ? todayAt : occurrenceOf({ ...today, day: today.day - 1 }, clock);
  }
  if (todayAt <= now && new Date(todayAt).getDay() === config.weeklyOn) return todayAt;
  // Seven days are enough to contain `weeklyOn` whichever way the week runs.
  for (let back = 1; back <= 7; back += 1) {
    const candidate = occurrenceOf({ ...today, day: today.day - back }, clock);
    if (candidate <= now && new Date(candidate).getDay() === config.weeklyOn) return candidate;
  }
  // Unreachable: `weeklyOn` is 0-6, so one of the seven days above always matches.
  return todayAt;
}

/**
 * The occurrence one period before `occurrence`: the window's other end.
 *
 * One local calendar day for `daily`, seven for `weekly`, at the same wall clock
 * — so the period a report covers is the local day/week it names, not a fixed
 * span of milliseconds.
 * @param kind - which cadence's period to take.
 * @param occurrence - the window's end.
 * @param config - resolved configuration (`dailyAt`).
 * @returns epoch ms of the window's start.
 */
function previousOccurrence(kind: ReportKind, occurrence: number, config: ResolvedConfig): number {
  const day = localDayOf(occurrence);
  const back = kind === "weekly" ? 7 : 1;
  return occurrenceOf({ ...day, day: day.day - back }, clockOf(config));
}

/**
 * The windows one kind owes at `now`.
 *
 * **Every occurrence after the cursor and inside the horizon**, oldest first: a
 * gap of several days leaves several windows behind, and dropping all but the
 * newest would lose the periods in between — no report written and no row saying
 * one was missed. Each window is written when it is at most `catchUpMs` late and
 * recorded as `skipped` when it is later; the boundary itself is still due,
 * because "within `catchUpMs`" is inclusive.
 *
 * Two ends bound the walk. Occurrences **at or before `lastFiredAt`** already
 * ran — the cursor is the `windowEnd` the last report covered — and occurrences
 * **older than the horizon** `max(lookbackMs, catchUpMs)` are periods this
 * deployment never read: recording one as `skipped` would claim we looked at a
 * window we never had data for, and the horizon is what keeps a month of
 * downtime to a horizon's worth of windows rather than a month of them.
 *
 * Without a cursor only the most recent occurrence is on the table: nothing ever
 * fired, so no earlier window was ever missed, and a fresh install must not claim
 * a month of windows that predate it. The horizon still applies to that one.
 * @param kind - which cadence to evaluate.
 * @param now - epoch ms to evaluate the schedule at; injected, never read.
 * @param lastFiredAt - the `windowEnd` this room/kind last produced, or
 *   `undefined` when it never has.
 * @param config - resolved configuration (`dailyAt`, `weeklyOn`, `lookbackMs`,
 *   `catchUpMs`).
 * @returns the windows still owed, oldest first; empty when none is.
 */
export function dueWindows(
  kind: ReportKind,
  now: number,
  lastFiredAt: number | undefined,
  config: ResolvedConfig,
): DueWindow[] {
  const horizon = Math.max(config.lookbackMs, config.catchUpMs);
  const newest = mostRecentOccurrence(kind, now, config);
  // A window that already ran is never due again, however late the next pass is.
  if (lastFiredAt !== undefined && newest <= lastFiredAt) return [];
  const endings: number[] = [];
  if (lastFiredAt === undefined) {
    if (now - newest <= horizon) endings.push(newest);
  } else {
    // Stepped in local calendar days, never in fixed milliseconds, so the walk
    // stays on `dailyAt` across a DST transition on the way back.
    const step = kind === "weekly" ? 7 : 1;
    let end = newest;
    while (end > lastFiredAt && now - end <= horizon) {
      endings.push(end);
      const day = localDayOf(end);
      end = occurrenceOf({ ...day, day: day.day - step }, clockOf(config));
    }
  }
  return endings.reverse().map((windowEnd) => {
    const lateMs = Math.max(0, now - windowEnd);
    return {
      kind,
      windowStart: previousOccurrence(kind, windowEnd, config),
      windowEnd,
      lateMs,
      skipped: lateMs > config.catchUpMs,
    };
  });
}

/**
 * The next scheduled occurrence strictly after `now`, for the operator's
 * "when does this room report next" answer.
 *
 * Strictly after: at the exact `dailyAt` minute the answer is the following
 * occurrence, because the one due at that instant is the window being produced,
 * not a future one. The lateness rules of {@link dueWindows} do not apply here:
 * this is a schedule display, so an overdue window that has not fired yet still
 * answers the *next* scheduled instant.
 * @param kind - which cadence to evaluate.
 * @param now - epoch ms to look forward from; injected, never read.
 * @param config - resolved configuration (`dailyAt`, `weeklyOn`).
 * @returns epoch ms of the next occurrence.
 */
export function nextDueAt(kind: ReportKind, now: number, config: ResolvedConfig): number {
  const clock = clockOf(config);
  const today = localDayOf(now);
  const todayAt = occurrenceOf(today, clock);
  if (kind === "daily") {
    return todayAt > now ? todayAt : occurrenceOf({ ...today, day: today.day + 1 }, clock);
  }
  // Seven days are enough to contain `weeklyOn` whichever way the week runs.
  for (let ahead = 0; ahead <= 7; ahead += 1) {
    const candidate = occurrenceOf({ ...today, day: today.day + ahead }, clock);
    if (candidate > now && new Date(candidate).getDay() === config.weeklyOn) return candidate;
  }
  // Unreachable: `weeklyOn` is 0-6, so one of the eight days above always matches.
  return todayAt;
}
