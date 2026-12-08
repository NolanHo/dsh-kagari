import { describe, expect, it } from "vitest";
import {
  SNOOZE_HOURS,
  isRecordActive,
  lengthParts,
  remaining,
  snoozeDeadline,
  type SnoozeRecord,
} from "../src/client/records.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const NOW = 1_700_000_000_000;

const record = (over: Partial<SnoozeRecord> = {}): SnoozeRecord => ({
  snoozedUntil: NOW + DAY,
  activityAt: NOW - MINUTE,
  ...over,
});

describe("SNOOZE_HOURS", () => {
  it("offers the 1/8/24/72-hour deferrals", () => {
    expect(SNOOZE_HOURS).toEqual([1, 8, 24, 72]);
  });
});

describe("lengthParts", () => {
  it("reads a length in whole days only when it fills them", () => {
    expect(lengthParts(1)).toEqual({ unit: "h", n: 1 });
    expect(lengthParts(8)).toEqual({ unit: "h", n: 8 });
    expect(lengthParts(24)).toEqual({ unit: "d", n: 1 });
    expect(lengthParts(72)).toEqual({ unit: "d", n: 3 });
  });

  it("keeps every offered length readable and stays in hours off the day grid", () => {
    for (const hours of SNOOZE_HOURS) {
      const parts = lengthParts(hours);
      expect(Number.isInteger(parts.n)).toBe(true);
      expect(parts.n).toBeGreaterThan(0);
    }
    expect(lengthParts(25)).toEqual({ unit: "h", n: 25 });
    expect(lengthParts(48)).toEqual({ unit: "d", n: 2 });
  });
});

describe("snoozeDeadline", () => {
  it("adds the requested whole hours to now", () => {
    expect(snoozeDeadline(NOW, 1)).toBe(NOW + HOUR);
    expect(snoozeDeadline(NOW, 8)).toBe(NOW + 8 * HOUR);
    expect(snoozeDeadline(NOW, 24)).toBe(NOW + DAY);
    expect(snoozeDeadline(NOW, 72)).toBe(NOW + 3 * DAY);
  });

  it("holds the hours arithmetic for every offered length and for a custom one", () => {
    for (const hours of SNOOZE_HOURS) {
      expect(snoozeDeadline(NOW, hours)).toBe(NOW + hours * HOUR);
    }
    expect(snoozeDeadline(NOW, 48)).toBe(NOW + 2 * DAY);
  });
});

describe("isRecordActive", () => {
  it("reports an absent record as inactive", () => {
    expect(isRecordActive(undefined, NOW)).toBe(false);
  });

  it("stays active while the session carries no input newer than the record", () => {
    expect(isRecordActive(record({ activityAt: NOW }), NOW)).toBe(true);
    expect(isRecordActive(record({ activityAt: NOW }), NOW - 1)).toBe(true);
  });

  it("goes stale once the session is updated past the recorded activity", () => {
    expect(isRecordActive(record({ activityAt: NOW }), NOW + 1)).toBe(false);
  });

  it("judges a passed deadline by the same activity rule, so a due record stays active", () => {
    expect(isRecordActive(record({ snoozedUntil: NOW - DAY, activityAt: NOW }), NOW)).toBe(true);
    expect(isRecordActive(record({ snoozedUntil: NOW - DAY, activityAt: NOW }), NOW + 1)).toBe(
      false,
    );
  });

  it("does not mutate the record it judges", () => {
    const frozen = Object.freeze(record({ snoozedUntil: NOW - DAY, activityAt: NOW }));

    expect(() => isRecordActive(frozen, NOW)).not.toThrow();
    expect(isRecordActive(frozen, NOW)).toBe(true);
  });
});

describe("remaining", () => {
  it("reports zero hours for a deadline that has already passed", () => {
    expect(remaining(NOW, NOW)).toEqual({ unit: "h", n: 0 });
    expect(remaining(NOW - DAY, NOW)).toEqual({ unit: "h", n: 0 });
  });

  it("counts days, rounded up, once at least a day is left", () => {
    expect(remaining(NOW + DAY, NOW)).toEqual({ unit: "d", n: 1 });
    expect(remaining(NOW + 25 * HOUR, NOW)).toEqual({ unit: "d", n: 2 });
  });

  it("counts hours, rounded up, while under a day is left", () => {
    expect(remaining(NOW + 90 * MINUTE, NOW)).toEqual({ unit: "h", n: 2 });
    expect(remaining(NOW + MINUTE, NOW)).toEqual({ unit: "h", n: 1 });
  });

  it("reads every offered length back as the length that was offered", () => {
    for (const hours of SNOOZE_HOURS) {
      expect(remaining(snoozeDeadline(NOW, hours), NOW)).toEqual(lengthParts(hours));
    }
  });
});
