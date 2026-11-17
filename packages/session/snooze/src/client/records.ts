/**
 * The deferral rules: what a record holds, when it stops governing its
 * session, and how a deadline reads.
 *
 * Pure functions only — no DOM, no storage, no clock. `now` always arrives as
 * a parameter, records are read as immutable, and every call returns fresh
 * containers, so the menu may derive its leaves during a render.
 */

/** One session's deferral bookkeeping. */
export interface SnoozeRecord {
  /** Deadline (epoch ms) of the deferral. */
  snoozedUntil: number;
  /** The session's `updatedAt` observed when this record was written. */
  activityAt: number;
}

/** Every session's bookkeeping, keyed by session id. */
export type SnoozeRecords = Readonly<Record<string, SnoozeRecord>>;

/** The offered deferral lengths, in hours. */
export const SNOOZE_HOURS: readonly number[] = [1, 8, 24, 72];

/**
 * How a deferral length reads: whole days when it fills them, hours otherwise.
 * @param hours - one of the offered deferral lengths.
 * @returns the unit and the count to render.
 */
export function lengthParts(hours: number): { unit: "d" | "h"; n: number } {
  return hours >= 24 && hours % 24 === 0 ? { unit: "d", n: hours / 24 } : { unit: "h", n: hours };
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/**
 * Deadline for a deferral started at `now`.
 * @param now - the deferral's start (epoch ms).
 * @param hours - the deferral length, in hours.
 * @returns the deadline (epoch ms).
 */
export function snoozeDeadline(now: number, hours: number): number {
  return now + hours * HOUR_MS;
}

/**
 * Whether a record still governs the session: the session has not seen new
 * human input since the record was written.
 * @param record - the session's record, if it has one.
 * @param updatedAt - the session's current `updatedAt`.
 * @returns whether the record still applies.
 */
export function isRecordActive(record: SnoozeRecord | undefined, updatedAt: number): boolean {
  return record !== undefined && updatedAt <= record.activityAt;
}

/**
 * Time remaining until a deadline.
 * @param until - the deadline (epoch ms).
 * @param now - the current time (epoch ms).
 * @returns whole days left, or whole hours once under a day; zero hours past due.
 */
export function remaining(until: number, now: number): { unit: "d" | "h"; n: number } {
  if (until <= now) return { unit: "h", n: 0 };
  const left = until - now;
  if (left >= DAY_MS) return { unit: "d", n: Math.ceil(left / DAY_MS) };
  return { unit: "h", n: Math.max(1, Math.ceil(left / HOUR_MS)) };
}
