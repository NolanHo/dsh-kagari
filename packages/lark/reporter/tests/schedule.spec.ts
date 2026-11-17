/**
 * M4-B1 — the calendar arithmetic behind every report.
 *
 * `dueWindows` is pure and takes `now` as a parameter, so every case here names
 * the instant it evaluates and no case sleeps or reads a clock: 09:00 is
 * `local(2026, 9, 16, 9, 0)`, not something to wait for.
 *
 * **The zone under test is the machine's own** — `Intl.DateTimeFormat()
 * .resolvedOptions().timeZone`, read at module load and asserted by the DST
 * cases below (this container resolves to `America/Los_Angeles`, whose clock
 * goes forward on the second Sunday in March and back on the first Sunday in
 * November). The transition days are *found* by scanning that zone's own local
 * calendar for the days whose offset differs from the day before, never
 * hard-coded: a machine whose zone has no transitions at all would leave the
 * two DST cases with nothing to exercise, so this file then points `TZ` at a
 * zone that does have them — and says so through the name in the failure — rather
 * than hard-coding a zone the machine lacks.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dueWindows, nextDueAt } from "../src/index.ts";
import {
  DAY,
  HOUR,
  local,
  localDate,
  localStamp,
  localZone,
  scheduleConfig,
  zoneCalendar,
} from "./harness.ts";
import type { LocalDay, ZoneCalendar } from "./harness.ts";

/** The year the DST cases are written in; the transitions are found inside it. */
const YEAR = 2026;

/** The zone this process runs in, read before any case can change it. */
const MACHINE_ZONE = localZone();

/** The machine's own transitions, or the pinned zone's when the machine has none. */
let dst: ZoneCalendar = zoneCalendar(YEAR, MACHINE_ZONE);

/** `true` when the DST cases had to pin a zone because the machine's own has no transitions. */
let pinnedZone: string | undefined;

/** The one instant a week of downtime still leaves reportable, and the one it does not. */
const SIX_HOURS = 6 * HOUR;

/** The DST day a case needs, or a failure saying this machine cannot exercise it. */
function transition(which: "forward" | "back"): LocalDay {
  const day = which === "forward" ? dst.forward : dst.back;
  if (day === undefined) {
    throw new Error(
      `${dst.zone} has no ${which} transition in ${String(YEAR)}, so this case cannot be exercised here`,
    );
  }
  return day;
}

beforeAll(() => {
  if (dst.forward !== undefined && dst.back !== undefined) return;
  pinnedZone = "America/New_York";
  process.env.TZ = pinnedZone;
  dst = zoneCalendar(YEAR, pinnedZone);
});

afterAll(() => {
  if (pinnedZone !== undefined) delete process.env.TZ;
});

describe("an ordinary local day", () => {
  it("owes exactly the window that ends at dailyAt", () => {
    const now = local(2026, 9, 16, 9, 5);
    const due = dueWindows("daily", now, undefined, scheduleConfig());

    expect(due).toHaveLength(1);
    expect(due[0].kind).toBe("daily");
    expect(due[0].windowEnd).toBe(local(2026, 9, 16, 9, 0));
    expect(due[0].windowStart).toBe(local(2026, 9, 15, 9, 0));
    expect(due[0].lateMs).toBe(5 * 60_000);
    expect(due[0].skipped).toBe(false);
    // The window is the local calendar day, not a fixed rate: 24 h on an
    // ordinary day, and the next case shows what happens when it is not.
    expect(due[0].windowEnd - due[0].windowStart).toBe(DAY);
  });

  it("is not due again for a window that already fired", () => {
    const now = local(2026, 9, 16, 9, 5);
    // `lastFiredAt` is the windowEnd the last pass produced (`markFired`).
    expect(dueWindows("daily", now, local(2026, 9, 16, 9, 0), scheduleConfig())).toEqual([]);
    // And still nothing an hour later, or a minute before the next occurrence.
    expect(
      dueWindows("daily", local(2026, 9, 16, 10, 0), local(2026, 9, 16, 9, 0), scheduleConfig()),
    ).toEqual([]);
    expect(
      dueWindows("daily", local(2026, 9, 17, 8, 59), local(2026, 9, 16, 9, 0), scheduleConfig()),
    ).toEqual([]);
  });

  it("owes the next window once the previous one has fired", () => {
    const due = dueWindows(
      "daily",
      local(2026, 9, 16, 9, 5),
      local(2026, 9, 15, 9, 0),
      scheduleConfig(),
    );

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(local(2026, 9, 16, 9, 0));
    expect(due[0].windowStart).toBe(local(2026, 9, 15, 9, 0));
  });

  it("owes nothing at all when a window is not due yet and none is owed", () => {
    // Same day, same window: already fired and the next occurrence is tomorrow.
    const cfg = scheduleConfig();
    expect(dueWindows("daily", local(2026, 9, 16, 23, 59), local(2026, 9, 16, 9, 0), cfg)).toEqual(
      [],
    );
  });
});

describe("the dailyAt minute", () => {
  it("one minute before it, the previous day is still the window", () => {
    const due = dueWindows("daily", local(2026, 9, 16, 8, 59), undefined, scheduleConfig());

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(local(2026, 9, 15, 9, 0));
    expect(due[0].windowStart).toBe(local(2026, 9, 14, 9, 0));
    expect(due[0].lateMs).toBe(DAY - 60_000);
    expect(due[0].skipped).toBe(false);
  });

  it("at the exact minute it is due, with no lateness", () => {
    const at = local(2026, 9, 16, 9, 0);
    const due = dueWindows("daily", at, undefined, scheduleConfig());

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(at);
    expect(due[0].lateMs).toBe(0);
    expect(due[0].skipped).toBe(false);
  });

  it("one minute after it, the same window is due and 60 s late", () => {
    const due = dueWindows("daily", local(2026, 9, 16, 9, 1), undefined, scheduleConfig());

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(local(2026, 9, 16, 9, 0));
    expect(due[0].windowStart).toBe(local(2026, 9, 15, 9, 0));
    expect(due[0].lateMs).toBe(60_000);
  });

  it("honours a non-default HH:MM", () => {
    const due = dueWindows(
      "daily",
      local(2026, 9, 16, 23, 30),
      undefined,
      scheduleConfig({ dailyAt: "23:45" }),
    );

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(local(2026, 9, 15, 23, 45));
    expect(localStamp(due[0].windowEnd)).toBe("2026-09-15 23:45");
  });
});

describe("catch-up bounds", () => {
  it("fires a window missed by less than catchUpMs", () => {
    const cfg = scheduleConfig({ catchUpMs: SIX_HOURS });
    const due = dueWindows("daily", local(2026, 9, 16, 14, 0), undefined, cfg);

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(local(2026, 9, 16, 9, 0));
    expect(due[0].lateMs).toBe(5 * HOUR);
    expect(due[0].skipped).toBe(false);
  });

  it("still fires a window missed by exactly catchUpMs — the bound is inclusive", () => {
    const cfg = scheduleConfig({ catchUpMs: SIX_HOURS });
    const due = dueWindows("daily", local(2026, 9, 16, 15, 0), undefined, cfg);

    expect(due).toHaveLength(1);
    expect(due[0].lateMs).toBe(SIX_HOURS);
    expect(due[0].skipped).toBe(false);
  });

  it("skips a window missed by more than catchUpMs, and still names the window", () => {
    const cfg = scheduleConfig({ catchUpMs: SIX_HOURS });
    const due = dueWindows("daily", local(2026, 9, 16, 15, 0) + 1, undefined, cfg);

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(local(2026, 9, 16, 9, 0));
    expect(due[0].windowStart).toBe(local(2026, 9, 15, 9, 0));
    expect(due[0].lateMs).toBe(SIX_HOURS + 1);
    expect(due[0].skipped).toBe(true);
  });

  it("holds the default 24 h bound on both sides of the line", () => {
    const cfg = scheduleConfig();
    const windowEnd = local(2026, 9, 16, 9, 0);

    const justInside = dueWindows("daily", windowEnd + DAY - 1, undefined, cfg);
    expect(justInside).toHaveLength(1);
    expect(justInside[0].windowEnd).toBe(windowEnd);
    expect(justInside[0].skipped).toBe(false);

    // One millisecond later the next occurrence has arrived, so the *new*
    // window is the one on the table — on time, not late.
    const atNext = dueWindows("daily", windowEnd + DAY, undefined, cfg);
    expect(atNext).toHaveLength(1);
    expect(atNext[0].windowEnd).toBe(windowEnd + DAY);
    expect(atNext[0].lateMs).toBe(0);
  });
});

describe("month boundaries", () => {
  it("crosses into a new month without skipping or doubling", () => {
    const due = dueWindows("daily", local(2026, 10, 1, 9, 0), undefined, scheduleConfig());

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(local(2026, 10, 1, 9, 0));
    expect(due[0].windowStart).toBe(local(2026, 9, 30, 9, 0));
    expect(localDate(due[0].windowStart)).toBe("2026-09-30");
    expect(localDate(due[0].windowEnd)).toBe("2026-10-01");
  });

  it("answers the last day of the previous month before the first of the new one", () => {
    const due = dueWindows("daily", local(2026, 9, 1, 8, 59), undefined, scheduleConfig());

    expect(due).toHaveLength(1);
    expect(localDate(due[0].windowEnd)).toBe("2026-08-31");
    expect(localDate(due[0].windowStart)).toBe("2026-08-30");
  });
});

describe("the weekly window", () => {
  it("fires on the configured weekday at dailyAt, once for the local week", () => {
    const now = local(2026, 9, 16, 9, 5);
    // 2026-09-16 is a Wednesday: `getDay()` answers 3, and `weeklyOn` uses the
    // same numbering (0 = Sunday, 1 = Monday — the SPEC's default).
    expect(new Date(now).getDay()).toBe(3);
    const due = dueWindows("weekly", now, undefined, scheduleConfig({ weeklyOn: 3 }));

    expect(due).toHaveLength(1);
    expect(due[0].kind).toBe("weekly");
    expect(due[0].windowEnd).toBe(local(2026, 9, 16, 9, 0));
    expect(due[0].windowStart).toBe(local(2026, 9, 9, 9, 0));
    expect(due[0].windowEnd - due[0].windowStart).toBe(7 * DAY);
    expect(due[0].lateMs).toBe(5 * 60_000);
  });

  it("takes the most recent occurrence of a weekday that is not today", () => {
    const now = local(2026, 9, 16, 9, 5);
    const wednesday = new Date(now).getDay();
    // Six days ahead of today: the next occurrence is six days away, so the
    // window on the table is the one from a day ago.
    const sixDaysAhead = (wednesday + 6) % 7;
    expect(sixDaysAhead).toBe(2);
    const due = dueWindows(
      "weekly",
      now,
      undefined,
      scheduleConfig({ weeklyOn: sixDaysAhead, catchUpMs: 7 * DAY }),
    );

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(local(2026, 9, 15, 9, 0));
    expect(due[0].windowStart).toBe(local(2026, 9, 8, 9, 0));
    expect(new Date(due[0].windowEnd).getDay()).toBe(sixDaysAhead);
    expect(due[0].lateMs).toBe(DAY + 5 * 60_000);
  });

  it("is Monday by default, and fires on a Monday", () => {
    const monday = local(2026, 9, 14, 9, 0);
    expect(new Date(monday).getDay()).toBe(1);
    const due = dueWindows("weekly", monday, undefined, scheduleConfig());

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(monday);
    expect(due[0].windowStart).toBe(local(2026, 9, 7, 9, 0));
  });

  it("is not due again for a weekly window that already fired", () => {
    const now = local(2026, 9, 16, 9, 5);
    expect(
      dueWindows("weekly", now, local(2026, 9, 16, 9, 0), scheduleConfig({ weeklyOn: 3 })),
    ).toEqual([]);
  });

  it("owes one window per kind, never two", () => {
    const now = local(2026, 9, 16, 9, 5);
    const cfg = scheduleConfig({ weeklyOn: 3 });
    expect(dueWindows("daily", now, undefined, cfg).length).toBeLessThanOrEqual(1);
    expect(dueWindows("weekly", now, undefined, cfg).length).toBeLessThanOrEqual(1);
  });
});

describe("DST transitions", () => {
  it("fires once on a spring-forward local day, whose window is 23 h long", () => {
    const day = transition("forward");
    const at = local(day.year, day.month, day.day, 9, 0);
    const previous = local(day.year, day.month, day.day - 1, 9, 0);
    // The precondition the case rests on: this zone really does move its clock
    // between these two instants, so a naive `- 24 h` would show up here.
    expect(new Date(at).getHours()).toBe(9);
    expect(new Date(previous).getHours()).toBe(9);
    expect(at - previous).toBe(23 * HOUR);

    const due = dueWindows("daily", at, undefined, scheduleConfig());

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(at);
    expect(due[0].windowStart).toBe(previous);
    expect(due[0].lateMs).toBe(0);
    expect(due[0].skipped).toBe(false);
    expect(localStamp(due[0].windowStart)).toBe(`${localDate(previous)} 09:00`);
  });

  it("neither skips nor doubles a window on the spring-forward day", () => {
    const day = transition("forward");
    const at = local(day.year, day.month, day.day, 9, 0);
    const previous = local(day.year, day.month, day.day - 1, 9, 0);
    const cfg = scheduleConfig();
    const endings = new Set<number>();

    for (let hour = 0; hour < 24; hour += 1) {
      const sample = local(day.year, day.month, day.day, hour, 30);
      const due = dueWindows("daily", sample, undefined, cfg);
      expect(due.length).toBeLessThanOrEqual(1);
      if (due.length === 0) continue;
      // Every sample lands on one of exactly two endings: this local day's
      // 09:00 or the one before it. A window built by adding 86 400 000 ms at a
      // time would slide to 08:00 or 10:00 here and fail this line.
      expect([at, previous]).toContain(due[0].windowEnd);
      expect(due[0].windowEnd).toBeLessThanOrEqual(sample);
      expect(due[0].skipped).toBe(false);
      endings.add(due[0].windowEnd);
    }
    expect([...endings].sort((left, right) => left - right)).toEqual([previous, at]);
  });

  it("fires once on a fall-back local day, whose window is 25 h long", () => {
    const day = transition("back");
    const at = local(day.year, day.month, day.day, 9, 0);
    const previous = local(day.year, day.month, day.day - 1, 9, 0);
    expect(new Date(at).getHours()).toBe(9);
    expect(new Date(previous).getHours()).toBe(9);
    expect(at - previous).toBe(25 * HOUR);

    const due = dueWindows("daily", at, undefined, scheduleConfig());

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(at);
    expect(due[0].windowStart).toBe(previous);
    expect(due[0].skipped).toBe(false);
  });

  it("neither skips nor doubles a window on the fall-back day", () => {
    const day = transition("back");
    const at = local(day.year, day.month, day.day, 9, 0);
    const previous = local(day.year, day.month, day.day - 1, 9, 0);
    const cfg = scheduleConfig();
    const endings = new Set<number>();

    for (let hour = 0; hour < 24; hour += 1) {
      const sample = local(day.year, day.month, day.day, hour, 30);
      const due = dueWindows("daily", sample, undefined, cfg);
      expect(due.length).toBeLessThanOrEqual(1);
      if (due.length === 0) continue;
      // The repeated local hour is the trap on this day: an implementation that
      // walks 24 h at a time can fire the same wall clock twice.
      expect([at, previous]).toContain(due[0].windowEnd);
      endings.add(due[0].windowEnd);
    }
    expect([...endings].sort((left, right) => left - right)).toEqual([previous, at]);
  });
});

describe("the windows a gap left behind", () => {
  it("settles every occurrence after the cursor, oldest first", () => {
    // Sunday 09:00 to Tuesday 10:00: a 49 h gap, so Monday's window came and
    // went while nothing was running.
    const cursor = local(2026, 9, 13, 9, 0);
    const due = dueWindows("daily", local(2026, 9, 15, 10, 0), cursor, scheduleConfig());

    expect(due.map((window) => localDate(window.windowEnd))).toEqual(["2026-09-14", "2026-09-15"]);
    // Monday is past the catch-up bound and inside the horizon: a real miss,
    // named so the pass can record it rather than dropping it silently.
    expect(due[0].windowStart).toBe(cursor);
    expect(due[0].lateMs).toBe(25 * HOUR);
    expect(due[0].skipped).toBe(true);
    // Tuesday is inside the catch-up bound and is the window that gets a report.
    expect(due[1].windowStart).toBe(local(2026, 9, 14, 9, 0));
    expect(due[1].lateMs).toBe(HOUR);
    expect(due[1].skipped).toBe(false);
  });

  it("answers only the horizon s windows when the gap is a month long", () => {
    const cursor = local(2026, 8, 15, 9, 0);
    const due = dueWindows("daily", local(2026, 9, 16, 9, 5), cursor, scheduleConfig());

    // The walk stops at the horizon `max(lookbackMs, catchUpMs)`, not at the
    // cursor: a month of downtime produces a horizon's worth of rows, not thirty.
    expect(due.map((window) => localDate(window.windowEnd))).toEqual(["2026-09-15", "2026-09-16"]);
    expect(due[0].lateMs).toBe(DAY + 5 * 60_000);
    expect(due[0].skipped).toBe(true);
    expect(due[1].skipped).toBe(false);
  });

  it("leaves the occurrence at the cursor alone, and everything before it", () => {
    const cursor = local(2026, 9, 15, 9, 0);
    const due = dueWindows("daily", local(2026, 9, 16, 9, 5), cursor, scheduleConfig());

    expect(due).toHaveLength(1);
    expect(due[0].windowEnd).toBe(local(2026, 9, 16, 9, 0));
    // Nothing older, however far back the cursor is: those windows already ran.
    expect(due.every((window) => window.windowEnd > cursor)).toBe(true);
  });

  it("produces nothing at all for an occurrence beyond the horizon", () => {
    // Friday 09:00 is five days before this Wednesday: older than both the two
    // day lookback and the one day catch-up, so it is a period this deployment
    // never read rather than a window it missed.
    const due = dueWindows(
      "weekly",
      local(2026, 9, 16, 9, 5),
      undefined,
      scheduleConfig({ weeklyOn: 5 }),
    );

    expect(due).toEqual([]);
  });
});

describe("the next occurrence", () => {
  it("answers today at dailyAt when that is still ahead, and tomorrow after it", () => {
    const cfg = scheduleConfig();
    expect(nextDueAt("daily", local(2026, 9, 16, 8, 59), cfg)).toBe(local(2026, 9, 16, 9, 0));
    // Strictly after: at the exact minute, the window on the table is the one
    // due now, so "next" is the following occurrence.
    expect(nextDueAt("daily", local(2026, 9, 16, 9, 0), cfg)).toBe(local(2026, 9, 17, 9, 0));
    expect(nextDueAt("daily", local(2026, 9, 16, 9, 1), cfg)).toBe(local(2026, 9, 17, 9, 0));
  });

  it("crosses a month boundary and keeps its wall clock across a DST day", () => {
    const cfg = scheduleConfig();
    expect(nextDueAt("daily", local(2026, 9, 30, 9, 30), cfg)).toBe(local(2026, 10, 1, 9, 0));

    const day = transition("forward");
    const next = nextDueAt("daily", local(day.year, day.month, day.day, 9, 30), cfg);
    expect(new Date(next).getHours()).toBe(9);
    expect(next).toBe(local(day.year, day.month, day.day + 1, 9, 0));
  });

  it("answers the configured weekday for the weekly kind", () => {
    const wednesday = scheduleConfig({ weeklyOn: 3 });
    expect(nextDueAt("weekly", local(2026, 9, 16, 9, 1), wednesday)).toBe(local(2026, 9, 23, 9, 0));
    expect(nextDueAt("weekly", local(2026, 9, 16, 8, 59), wednesday)).toBe(
      local(2026, 9, 16, 9, 0),
    );

    const friday = scheduleConfig({ weeklyOn: 5 });
    expect(nextDueAt("weekly", local(2026, 9, 16, 9, 1), friday)).toBe(local(2026, 9, 18, 9, 0));
  });

  it("normalizes a dailyAt inside a DST-skipped local hour to the next real time", () => {
    // A wall clock that does not exist that day cannot be a window end; the
    // platform's own Date arithmetic moves it forward, and the schedule must say
    // so rather than silently reporting at a different hour on other days.
    const config = scheduleConfig({ dailyAt: "02:30" });
    const now = local(2026, 3, 8, 12, 0);
    const windows = dueWindows("daily", now, undefined, config);
    const normalized = new Date(2026, 2, 8, 2, 30).getHours() !== 2;
    expect(windows).toHaveLength(1);
    expect(windows[0]?.windowEnd).toBe(
      normalized ? local(2026, 3, 8, 3, 30) : local(2026, 3, 8, 2, 30),
    );
  });
});
