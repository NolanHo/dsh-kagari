/**
 * The rows this plugin contributes to the session row's `⋯` menu, and the copy
 * they carry.
 *
 * Pure functions only — no DOM, no storage, no clock. The stored record and the
 * current time arrive as parameters, so a row's label is built during a render
 * and the tests pin the offered set and the copy without a browser.
 */
import { SNOOZE_HOURS, isRecordActive, lengthParts, remaining } from "./records.ts";
import type { SnoozeRecord } from "./records.ts";
import { t } from "./i18n.ts";

/**
 * Entry-id prefix for every row this plugin registers.
 *
 * A list slot keys its cells by `id`, so the prefix keeps this plugin's rows
 * distinct from another contributor's.
 */
export const ROW_ID_PREFIX = "session-snooze:";

/**
 * Menu order of this plugin's first row.
 *
 * The browser registers its own row-menu entries at 100 (pin), 200 (rename),
 * 300 (fork) and 400 (archive), so the plugin's rows land after every shipped
 * one.
 */
export const FIRST_ROW_ORDER = 500;

/** Menu-order step between the plugin's rows, leaving room for a later row to land between two. */
export const ROW_ORDER_STEP = 10;

/**
 * One row the plugin registers into the menu.
 *
 * A preset row carries the length it defers the session by; the custom row
 * opens the dialog that collects one.
 */
export type SnoozeMenuRow =
  | {
      readonly kind: "preset";
      readonly id: string;
      readonly order: number;
      /** Open a new group above this row (a hairline). */
      readonly separatorBefore: boolean;
      readonly hours: number;
    }
  | {
      readonly kind: "custom";
      readonly id: string;
      readonly order: number;
      /** Open a new group above this row (a hairline). */
      readonly separatorBefore: boolean;
    };

/**
 * Every row the plugin registers, in menu order: the four preset lengths then
 * the custom entry. The group hairline opens on the first row, so the plugin's
 * rows read as one block after the shipped actions.
 */
export const SNOOZE_MENU_ROWS: readonly SnoozeMenuRow[] = [
  ...SNOOZE_HOURS.map((hours, index): SnoozeMenuRow => ({
    kind: "preset",
    id: `${ROW_ID_PREFIX}${String(hours)}h`,
    order: FIRST_ROW_ORDER + index * ROW_ORDER_STEP,
    separatorBefore: index === 0,
    hours,
  })),
  {
    kind: "custom",
    id: `${ROW_ID_PREFIX}custom`,
    order: FIRST_ROW_ORDER + SNOOZE_HOURS.length * ROW_ORDER_STEP,
    separatorBefore: false,
  },
];

/** Entry id of the cancel row: registered after every always-offered row. */
export const CANCEL_ROW_ID = `${ROW_ID_PREFIX}cancel`;

/** Menu order of the cancel row. */
export const CANCEL_ROW_ORDER = FIRST_ROW_ORDER + (SNOOZE_HOURS.length + 1) * ROW_ORDER_STEP;

/** The dialog's duration units: hours or days. */
export type SnoozeUnit = "h" | "d";

/**
 * The largest custom deferral the dialog accepts, in hours: a century.
 *
 * Far past any real deferral, and low enough that the deadline the length
 * feeds stays a safe integer.
 */
export const MAX_CUSTOM_HOURS = 24 * 365 * 100;

/** {@link MAX_CUSTOM_HOURS} expressed in days: the ceiling for a day amount. */
export const MAX_CUSTOM_DAYS = MAX_CUSTOM_HOURS / 24;

/**
 * The deferral length a dialog amount and unit stand for.
 *
 * The amount must be the raw digits of a positive whole number — no sign,
 * decimal point, exponent, or surrounding whitespace — and the length it
 * yields must not exceed {@link MAX_CUSTOM_HOURS}, so the deadline that length
 * feeds stays a safe integer.
 * @param amount - the raw number input value.
 * @param unit - the selected unit.
 * @returns the length in hours, or undefined when the amount is not a positive
 *   whole number or the length exceeds {@link MAX_CUSTOM_HOURS}.
 */
export function customHours(amount: string, unit: SnoozeUnit): number | undefined {
  if (!/^\d+$/.test(amount)) return undefined;
  const n = Number(amount);
  if (!Number.isSafeInteger(n) || n <= 0) return undefined;
  const hours = unit === "d" ? n * 24 : n;
  return Number.isSafeInteger(hours) && hours <= MAX_CUSTOM_HOURS ? hours : undefined;
}

/**
 * How one deferral length reads: whole days when it fills them, hours otherwise.
 * @param hours - the deferral length in hours.
 * @returns the localized label.
 */
function lengthLabel(hours: number): string {
  const parts = lengthParts(hours);
  return parts.unit === "d" ? t("days", { n: parts.n }) : t("hours", { n: parts.n });
}

/**
 * One preset row's label. The row stands on its own in the menu, so the label
 * names the action as well as the length.
 * @param hours - the deferral length in hours.
 * @returns the localized label.
 */
export function presetLabel(hours: number): string {
  return t("menu.snoozeFor", { n: lengthLabel(hours) });
}

/**
 * The custom row's label.
 * @returns the localized label.
 */
export function customLabel(): string {
  return t("menu.snoozeCustom");
}

/**
 * The cancel row's label: how much of the deferral is left, or that it is due.
 * @param record - the session's active record.
 * @param now - the current time (epoch ms).
 * @returns the localized label.
 */
export function cancelLabel(record: SnoozeRecord, now: number): string {
  if (record.snoozedUntil <= now) return t("cancelDue");
  const left = remaining(record.snoozedUntil, now);
  return t("cancelRemaining", {
    n: left.unit === "d" ? t("days", { n: left.n }) : t("hours", { n: left.n }),
  });
}

/**
 * Whether the cancel row applies to one session.
 *
 * The row appears only when the session has a record, the list still carries
 * its row (`updatedAt` known), and that record still governs it — a session
 * that saw new human input after the record was written offers no cancel row,
 * because the deferral no longer holds.
 * @param record - the session's stored record, if it has one.
 * @param updatedAt - the session's current `updatedAt`, absent when the list
 *   has no row for it.
 * @returns whether the cancel row renders; the predicate narrows `record`, so
 *   a caller that renders on it holds the active record.
 */
export function cancelApplies(
  record: SnoozeRecord | undefined,
  updatedAt: number | undefined,
): record is SnoozeRecord {
  return updatedAt !== undefined && isRecordActive(record, updatedAt);
}
