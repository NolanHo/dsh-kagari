// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import {
  CANCEL_ROW_ID,
  CANCEL_ROW_ORDER,
  FIRST_ROW_ORDER,
  MAX_CUSTOM_DAYS,
  MAX_CUSTOM_HOURS,
  ROW_ORDER_STEP,
  SNOOZE_MENU_ROWS,
  cancelApplies,
  cancelLabel,
  customHours,
  customLabel,
  presetLabel,
} from "../src/client/menu.ts";
import { attachLocale } from "../src/client/i18n.ts";
import type { SnoozeRecord } from "../src/client/records.ts";
import type { LocaleServiceLike } from "../src/client/services.ts";

const HOUR = 3_600_000;
const NOW = 1_700_000_000_000;

/** A locale service stub: the active language is all these tests read from it. */
const localeStub = (active: string): LocaleServiceLike => ({
  getSnapshot: () => ({ active }),
  register: () => () => {},
});

/** Pin the dictionary so labels are asserted instead of following the host. */
beforeEach(() => {
  attachLocale(localeStub("en"));
});

const record = (over: Partial<SnoozeRecord> = {}): SnoozeRecord => ({
  snoozedUntil: NOW + 8 * HOUR,
  activityAt: NOW,
  ...over,
});

describe("SNOOZE_MENU_ROWS", () => {
  it("offers the four preset lengths and the custom row, after the shipped rows", () => {
    expect(SNOOZE_MENU_ROWS).toEqual([
      { kind: "preset", id: "session-snooze:1h", order: 500, separatorBefore: true, hours: 1 },
      { kind: "preset", id: "session-snooze:8h", order: 510, separatorBefore: false, hours: 8 },
      { kind: "preset", id: "session-snooze:24h", order: 520, separatorBefore: false, hours: 24 },
      { kind: "preset", id: "session-snooze:72h", order: 530, separatorBefore: false, hours: 72 },
      { kind: "custom", id: "session-snooze:custom", order: 540, separatorBefore: false },
    ]);
  });

  it("opens the group hairline on the first row only", () => {
    expect(SNOOZE_MENU_ROWS.filter((row) => row.separatorBefore)).toHaveLength(1);
    expect(SNOOZE_MENU_ROWS[0].order).toBe(FIRST_ROW_ORDER);
  });

  it("steps the orders in ascending sequence, so a later row can land between two", () => {
    const orders = SNOOZE_MENU_ROWS.map((row) => row.order);
    expect(orders).toEqual([...orders].sort((left, right) => left - right));
    for (const [index, order] of orders.entries()) {
      if (index === 0) continue;
      expect(order - orders[index - 1]).toBe(ROW_ORDER_STEP);
    }
  });

  it("lands the cancel row past every always-offered row", () => {
    expect(CANCEL_ROW_ORDER).toBeGreaterThan(Math.max(...SNOOZE_MENU_ROWS.map((row) => row.order)));
    expect(CANCEL_ROW_ID).toBe("session-snooze:cancel");
  });

  it("keeps every row id unique and package-prefixed", () => {
    const ids = [...SNOOZE_MENU_ROWS.map((row) => row.id), CANCEL_ROW_ID];
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id.startsWith("session-snooze:")).toBe(true);
  });
});

describe("row labels", () => {
  it("names the action and the length on a preset row", () => {
    expect(presetLabel(1)).toBe("Snooze 1h");
    expect(presetLabel(8)).toBe("Snooze 8h");
  });

  it("reads a preset length in days once it fills whole days", () => {
    expect(presetLabel(24)).toBe("Snooze 1d");
    expect(presetLabel(72)).toBe("Snooze 3d");
  });

  it("names the custom row as the same action with no length", () => {
    expect(customLabel()).toBe("Snooze custom…");
  });

  it("reads the remaining deferral, in days once under a day is left", () => {
    expect(cancelLabel(record({ snoozedUntil: NOW + 3 * HOUR }), NOW)).toBe(
      "Cancel snooze (3h left)",
    );
    expect(cancelLabel(record({ snoozedUntil: NOW + 2 * 24 * HOUR }), NOW)).toBe(
      "Cancel snooze (2d left)",
    );
  });

  it("reports a due record as due rather than as zero time left", () => {
    expect(cancelLabel(record({ snoozedUntil: NOW }), NOW)).toBe("Cancel snooze (due now)");
    expect(cancelLabel(record({ snoozedUntil: NOW - HOUR }), NOW)).toBe("Cancel snooze (due now)");
  });

  it("follows the locale attached at activation", () => {
    attachLocale(localeStub("zh-CN"));
    expect(presetLabel(1)).toBe("延后 1 小时");
    expect(presetLabel(24)).toBe("延后 1 天");
    expect(customLabel()).toBe("延后自定义…");
    expect(cancelLabel(record({ snoozedUntil: NOW + 3 * HOUR }), NOW)).toBe(
      "取消延后（剩余 3 小时）",
    );
  });
});

describe("cancelApplies", () => {
  it("holds while the record governs a listed session", () => {
    expect(cancelApplies(record(), NOW)).toBe(true);
  });

  it("drops once the session saw input after the record was written", () => {
    expect(cancelApplies(record({ activityAt: NOW }), NOW + 1)).toBe(false);
  });

  it("drops while the list carries no row for the session", () => {
    expect(cancelApplies(record(), undefined)).toBe(false);
  });

  it("drops without a record", () => {
    expect(cancelApplies(undefined, NOW)).toBe(false);
  });
});

describe("customHours", () => {
  it("reads a positive whole amount in the chosen unit", () => {
    expect(customHours("3", "h")).toBe(3);
    expect(customHours("2", "d")).toBe(48);
    expect(customHours("90", "h")).toBe(90);
  });

  it("rejects anything that is not a positive whole number", () => {
    for (const amount of ["0", "-1", "1.5", "abc", "", " ", "1e3x"]) {
      expect(customHours(amount, "h"), amount).toBeUndefined();
    }
  });

  it("rejects signs, whitespace, decimals, exponents and empty input outright", () => {
    for (const amount of ["", " 2 ", "2.0", "+2", "-2", "0", "1e3", "abc"]) {
      expect(customHours(amount, "h"), amount).toBeUndefined();
    }
  });

  it("spells the ceiling as a century of hours and its whole-day count", () => {
    expect(MAX_CUSTOM_HOURS).toBe(876_000);
    expect(MAX_CUSTOM_DAYS).toBe(36_500);
  });

  it("accepts the amount at the ceiling and rejects one step past it", () => {
    expect(customHours("876000", "h")).toBe(876_000);
    expect(customHours("876001", "h")).toBeUndefined();
    expect(customHours("36500", "d")).toBe(876_000);
    expect(customHours("36501", "d")).toBeUndefined();
  });
});
