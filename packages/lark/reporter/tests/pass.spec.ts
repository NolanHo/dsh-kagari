/**
 * M4-B3 / M4-B6 — what one pass writes, what it records, and what it does when
 * something goes wrong.
 *
 * Two rooms are seeded in every mounting case, so "one report per room" is
 * asserted over two real reports rather than one: each file is read back line
 * by line and must contain its own room's text and none of the other's.
 *
 * The pass always runs at an injected `now`; the only wall clock in this file is
 * the one case that fires the interval, which computes its own window from the
 * same instant it reads.
 */
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ReportStore, runReportPass } from "../src/index.ts";
import type { ReportLog, ReportPassRun } from "../src/index.ts";
import {
  DAY,
  HOUR,
  REPORTS_COLUMNS,
  cleanupTempDirs,
  exists,
  fakeLarkSend,
  fakeLlm,
  fakeObserve,
  flush,
  holdWriteLock,
  isFile,
  local,
  localDate,
  localStamp,
  modeOf,
  mount,
  observedRow,
  pragmaValue,
  readIndex,
  readText,
  reportPath,
  reporterPaths,
  scheduleConfig,
  seedDatabase,
  sentText,
  tempDir,
} from "./harness.ts";
import type { Mounted } from "./harness.ts";
import type { ReportRow } from "../src/index.ts";

/** The two rooms every mounting case seeds. */
const ROOM = "oc_alpha";
const OTHER = "oc_beta";

/** The instant an ordinary pass runs at: 2026-09-16 09:05 local, five minutes after dailyAt. */
const NOW = local(2026, 9, 16, 9, 5);
/** The window that instant owes: the local day that ended at 09:00. */
const WINDOW_END = local(2026, 9, 16, 9, 0);
const WINDOW_START = local(2026, 9, 15, 9, 0);
/** The weekly window the default cadence owes at {@link NOW}: Monday 2026-09-14 09:00. */
const WEEK_END = local(2026, 9, 14, 9, 0);

/** One room's rows, inside the window and never overlapping the other room's text. */
function rowsFor(chatId: string, token: string): ReportRow[] {
  return [
    observedRow({
      chatId,
      senderName: "Alice",
      content: `${token}-Q can we ship on Friday?`,
      createTime: local(2026, 9, 16, 8, 0),
      addressed: true,
    }),
    observedRow({
      chatId,
      senderName: "Assistant",
      content: `${token}-A yes, Friday works.`,
      createTime: local(2026, 9, 16, 8, 5),
      direction: "out",
    }),
    observedRow({
      chatId,
      senderName: "Bob",
      content: `${token}-B the notes are ready.`,
      createTime: local(2026, 9, 16, 8, 30),
    }),
  ];
}

/** Every seeded room's rows, both rooms at once. */
function bothRooms(): ReportRow[] {
  return [...rowsFor(ROOM, "ALPHA"), ...rowsFor(OTHER, "BETA")];
}

/** A log sink that records what the pass said, level by level. */
function logSink(): { readonly debug: string[]; readonly warn: string[]; readonly log: ReportLog } {
  const debug: string[] = [];
  const warn: string[] = [];
  return {
    debug,
    warn,
    log: {
      debug: (message) => {
        debug.push(message);
      },
      warn: (message) => {
        warn.push(message);
      },
    },
  };
}

/** Force one pass at `at` through the mounted plugin's own in-process service. */
async function forcePass(target: Mounted, at: number): Promise<ReportPassRun> {
  const service = target.service();
  if (service === undefined) {
    throw new Error("larkReporter is not provided — this deployment refused to install");
  }
  return service.runOnce(at);
}

/** One kind's delivery state, as the index file itself holds it. */
interface StoredDelivery {
  readonly kind: string;
  /** Raw `delivered_at`: `null` until a send succeeded. */
  readonly deliveredAt: unknown;
  readonly attempts: number;
  readonly error: string;
}

/** One room's stored delivery state, one entry per window, by kind. */
function storedDelivery(dbPath: string, chatId: string): StoredDelivery[] {
  return readIndex(dbPath)
    .rows.filter((row) => row.chat_id === chatId)
    .map((row) => ({
      kind: String(row.kind),
      deliveredAt: row.delivered_at,
      attempts: Number(row.delivery_attempts),
      error: String(row.delivery_error),
    }))
    .sort((left, right) => left.kind.localeCompare(right.kind));
}

let mounted: Mounted | undefined;

afterEach(async () => {
  await mounted?.dispose();
  mounted = undefined;
  await cleanupTempDirs();
});

describe("what one pass writes", () => {
  it("writes one file per room, records it, and moves that room s cursor", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(bothRooms());
    const sink = logSink();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: NOW,
        log: sink.log,
      });

      expect(run.rooms).toBe(2);
      expect(run.written).toBe(2);
      expect(run.skipped).toBe(0);
      expect(run.failed).toBe(0);
      expect(sink.warn).toEqual([]);

      const own = { [ROOM]: "ALPHA", [OTHER]: "BETA" };
      for (const [room, token] of Object.entries(own)) {
        const foreign = room === ROOM ? "BETA" : "ALPHA";
        const path = reportPath(paths.reportsDir, room, "daily", WINDOW_END);
        // The file is where SPEC §4.1 step 5 says it is, and only this process reads it.
        expect(isFile(path)).toBe(true);
        expect(modeOf(path)).toBe(0o600);
        const text = readText(path);
        expect(text).toContain(token);
        // Isolation, over every line of the file that was actually written.
        for (const line of text.split("\n")) {
          expect(line).not.toContain(foreign);
          expect(line).not.toContain(room === ROOM ? OTHER : ROOM);
        }
        // The cursor moved, so the next pass owes the next window instead.
        expect(store.lastFiredAt(room, "daily")).toBe(WINDOW_END);
      }

      // The index, read through a second connection: the SPEC §4.1 columns.
      const index = readIndex(paths.dbPath);
      expect(index.columns).toEqual(REPORTS_COLUMNS);
      const mine = index.rows.filter((row) => row.chat_id === ROOM);
      expect(mine).toHaveLength(1);
      const row = mine[0];
      expect(row.kind).toBe("daily");
      expect(Number(row.window_start)).toBe(WINDOW_START);
      expect(Number(row.window_end)).toBe(WINDOW_END);
      expect(Number(row.fired_at)).toBe(NOW);
      expect(Number(row.late_ms)).toBe(5 * 60_000);
      expect(Number(row.rows_used)).toBe(3);
      expect(String(row.path)).toBe(reportPath(paths.reportsDir, ROOM, "daily", WINDOW_END));
      expect(Number(row.chars)).toBe(readText(String(row.path)).length);
      expect(row.outcome).toBe("written");
      // The text is the file, never a second copy in the index.
      expect(JSON.stringify(index.rows)).not.toContain("ALPHA-Q");
    } finally {
      store.close();
    }
  });

  it("does not produce a second report for a window that already fired", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(rowsFor(ROOM, "ALPHA"));
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const config = scheduleConfig({ ...paths });
      const first = await runReportPass({ observe, store, config, now: NOW, log: logSink().log });
      const second = await runReportPass({
        observe,
        store,
        config,
        now: NOW + HOUR,
        log: logSink().log,
      });

      expect(first.written).toBe(1);
      expect(second.written).toBe(0);
      expect(second.skipped).toBe(0);
      expect(second.failed).toBe(0);
      expect(readIndex(paths.dbPath).rows).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("records a window older than catchUpMs as skipped, with no file", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(rowsFor(ROOM, "ALPHA"));
    const store = new ReportStore({ path: paths.dbPath });
    const late = 6 * HOUR + 1;
    try {
      const config = scheduleConfig({ ...paths, catchUpMs: 6 * HOUR });
      const now = WINDOW_END + late;
      const sink = logSink();
      const run = await runReportPass({ observe, store, config, now, log: sink.log });

      expect(run.written).toBe(0);
      expect(run.skipped).toBe(1);
      expect(run.failed).toBe(0);
      expect(isFile(reportPath(paths.reportsDir, ROOM, "daily", WINDOW_END))).toBe(false);

      const rows = readIndex(paths.dbPath).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0].outcome).toBe("skipped");
      expect(String(rows[0].path)).toBe("");
      expect(Number(rows[0].rows_used)).toBe(0);
      expect(Number(rows[0].chars)).toBe(0);
      expect(Number(rows[0].late_ms)).toBe(late);
      expect(Number(rows[0].window_end)).toBe(WINDOW_END);
      // A skipped window is never reported later: the cursor moved past it.
      expect(store.lastFiredAt(ROOM, "daily")).toBe(WINDOW_END);

      const again = await runReportPass({ observe, store, config, now, log: logSink().log });
      expect(again.skipped).toBe(0);
      expect(readIndex(paths.dbPath).rows).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("asks for rooms inside the lookback and for one room s rows inside its window", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(rowsFor(ROOM, "ALPHA"));
    const store = new ReportStore({ path: paths.dbPath });
    try {
      await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: NOW,
        log: logSink().log,
      });

      expect(observe.roomsCalls).toHaveLength(1);
      expect(observe.roomsCalls[0]?.options?.sinceMs).toBe(NOW - 172_800_000);
      const call = observe.recentCalls.find((entry) => entry.chatId === ROOM);
      expect(call).toBeDefined();
      // The read is the window's own: bounded by its start, and one row past the
      // cap so the composer — not a quiet truncation — is what drops rows.
      expect(call?.options?.limit).toBe(401);
      expect(call?.options?.sinceMs).toBe(WINDOW_START);
    } finally {
      store.close();
    }
  });

  it("states in the file how many rows the cap dropped", async () => {
    const paths = reporterPaths();
    // Four rows in the window, a cap of three: without the extra row the read
    // would have truncated the window and the file would say nothing about it.
    const observe = fakeObserve([
      ...rowsFor(ROOM, "ALPHA"),
      observedRow({
        chatId: ROOM,
        senderName: "Bob",
        content: "ALPHA-X the newest row of the window",
        createTime: local(2026, 9, 16, 8, 45),
      }),
    ]);
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths, maxRowsPerReport: 3 }),
        now: NOW,
        log: logSink().log,
      });

      expect(run.written).toBe(1);
      expect(observe.recentCalls.find((call) => call.chatId === ROOM)?.options?.limit).toBe(4);

      const text = readText(reportPath(paths.reportsDir, ROOM, "daily", WINDOW_END));
      // The cap, and what it cut: the oldest row is the one that went.
      expect(text).toMatch(/capped at 3 row\(s\): 1 older row\(s\) dropped/);
      expect(text).toContain("ALPHA-X");
      expect(text).not.toContain("ALPHA-Q");
      expect(Number(readIndex(paths.dbPath).rows[0]?.rows_used)).toBe(3);
    } finally {
      store.close();
    }
  });

  it("says in the file how far past the window it read", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve([
      ...rowsFor(ROOM, "ALPHA"),
      observedRow({
        chatId: ROOM,
        senderName: "Bob",
        content: "ALPHA-LATE after the window closed",
        createTime: local(2026, 9, 16, 9, 3),
      }),
    ]);
    const store = new ReportStore({ path: paths.dbPath });
    try {
      await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: NOW,
        log: logSink().log,
      });

      // NOW is five minutes past the window's end and the row that arrived in
      // those minutes is in the file; the file names the instant it read through,
      // so a reader can see where the next window's overlap starts.
      const text = readText(reportPath(paths.reportsDir, ROOM, "daily", WINDOW_END));
      expect(text).toContain(`- Read through: ${localStamp(NOW)}`);
      expect(text).toContain("ALPHA-LATE");
    } finally {
      store.close();
    }
  });

  it("says nothing about reading past a window it fired on", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(rowsFor(ROOM, "ALPHA"));
    const store = new ReportStore({ path: paths.dbPath });
    try {
      // Exactly at the window's own minute the read covers the window and not a
      // millisecond more, so there is no overlap to disclose.
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: WINDOW_END,
        log: logSink().log,
      });

      expect(run.written).toBe(1);
      const text = readText(reportPath(paths.reportsDir, ROOM, "daily", WINDOW_END));
      expect(text).toContain("ALPHA-Q");
      expect(text).not.toContain("Read through");
    } finally {
      store.close();
    }
  });

  it("settles every window a multi-day gap left behind, one row each", async () => {
    const paths = reporterPaths();
    const sunday = local(2026, 9, 13, 9, 0);
    const mondayEnd = local(2026, 9, 14, 9, 0);
    const tuesdayEnd = local(2026, 9, 15, 9, 0);
    const tuesday = local(2026, 9, 15, 10, 0);
    const observe = fakeObserve([
      observedRow({
        chatId: ROOM,
        senderName: "Alice",
        content: "SUNDAY-row",
        createTime: local(2026, 9, 13, 12, 0),
      }),
      observedRow({
        chatId: ROOM,
        senderName: "Alice",
        content: "MONDAY-row",
        createTime: local(2026, 9, 14, 12, 0),
      }),
      observedRow({
        chatId: ROOM,
        senderName: "Alice",
        content: "TUESDAY-row",
        createTime: local(2026, 9, 15, 9, 30),
      }),
    ]);
    const store = new ReportStore({ path: paths.dbPath });
    try {
      // The cursor a process whose last pass ran on Sunday would have left.
      store.markFired(ROOM, "daily", sunday);
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: tuesday,
        log: logSink().log,
      });

      // Monday is a row of its own, not silence: inside the horizon and past the
      // catch-up bound, it is recorded as skipped.
      const daily = run.reports.filter((report) => report.kind === "daily");
      expect(daily.map((report) => [localDate(report.windowEnd), report.outcome])).toEqual([
        ["2026-09-14", "skipped"],
        ["2026-09-15", "written"],
      ]);
      expect(run.written).toBe(1);

      const index = readIndex(paths.dbPath).rows.filter(
        (row) => row.chat_id === ROOM && row.kind === "daily",
      );
      expect(
        index.map((row) => [localDate(Number(row.window_end)), row.outcome, String(row.path)]),
      ).toEqual([
        ["2026-09-14", "skipped", ""],
        ["2026-09-15", "written", reportPath(paths.reportsDir, ROOM, "daily", tuesdayEnd)],
      ]);
      expect(isFile(reportPath(paths.reportsDir, ROOM, "daily", mondayEnd))).toBe(false);

      // The written window is Tuesday's, read late: it starts at Monday 09:00, so
      // it covers Monday's afternoon row and Tuesday's own, and nothing older.
      const text = readText(reportPath(paths.reportsDir, ROOM, "daily", tuesdayEnd));
      expect(text).toContain("TUESDAY-row");
      expect(text).toContain("MONDAY-row");
      expect(text).not.toContain("SUNDAY-row");
      // The cursor ends on the newest window, so neither re-fires.
      expect(store.lastFiredAt(ROOM, "daily")).toBe(tuesdayEnd);
    } finally {
      store.close();
    }
  });
});

describe("the report path", () => {
  /** Room ids no transcript store should hold, each landing outside its own room. */
  const HOSTILE = ["a/../oc_beta", "oc_beta/../oc_beta", "..", "oc/../../x", ""];

  it("refuses a room whose id is not a safe path token, and writes nothing for it", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve([
      ...rowsFor(ROOM, "ALPHA"),
      ...rowsFor(OTHER, "BETA"),
      ...HOSTILE.flatMap((chatId, index) => rowsFor(chatId, `HOSTILE${String(index)}`)),
    ]);
    const sink = logSink();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: NOW,
        log: sink.log,
      });

      // The two real rooms keep their reports; every hostile id is one failure.
      expect(run.written).toBe(2);
      expect(run.failed).toBe(HOSTILE.length);
      expect(sink.warn).toHaveLength(HOSTILE.length);
      for (const chatId of HOSTILE) {
        expect(sink.warn.join("\n")).toContain(`unsafe chat id ${JSON.stringify(chatId)}`);
        // Refused before the read, so not even a row lookup happens for it.
        expect(observe.recentCalls.some((call) => call.chatId === chatId)).toBe(false);
        // And nothing was recorded for it, so no later read can name it.
        expect(readIndex(paths.dbPath).rows.filter((row) => row.chat_id === chatId)).toEqual([]);
      }
      // A warning line never carries what a room said.
      expect(sink.warn.join("\n")).not.toContain("HOSTILE");

      // Nothing landed in the reports root itself, or above it: one directory per
      // real room, and no file beside them.
      expect(readdirSync(paths.reportsDir).sort()).toEqual([ROOM, OTHER].sort());

      // The room `a/../oc_beta` and `oc_beta/../oc_beta` would both have written
      // into is untouched: its report is the one its own rows compose.
      const beta = readText(reportPath(paths.reportsDir, OTHER, "daily", WINDOW_END));
      expect(beta).toContain("BETA-Q");
      expect(beta).not.toContain("HOSTILE");
      const alpha = readText(reportPath(paths.reportsDir, ROOM, "daily", WINDOW_END));
      expect(alpha).toContain("ALPHA-Q");
      expect(alpha).not.toContain("HOSTILE");
    } finally {
      store.close();
    }
  });

  it("refuses a room directory that is a symlink, and leaves its target untouched", async () => {
    const paths = reporterPaths();
    const outside = tempDir();
    mkdirSync(paths.reportsDir, { recursive: true });
    symlinkSync(outside, join(paths.reportsDir, ROOM), "dir");
    const observe = fakeObserve(bothRooms());
    const sink = logSink();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: NOW,
        log: sink.log,
      });

      expect(run.written).toBe(1);
      expect(run.failed).toBe(1);
      expect(sink.warn).toHaveLength(1);
      expect(sink.warn[0]).toContain(ROOM);
      expect(sink.warn[0]).toContain("symlink");
      // Nothing was written through the link...
      expect(readdirSync(outside)).toEqual([]);
      // ...the normal room still got its report in the same pass...
      expect(readText(reportPath(paths.reportsDir, OTHER, "daily", WINDOW_END))).toContain(
        "BETA-Q",
      );
      // ...and the linked room kept its window: nothing recorded, still due.
      expect(readIndex(paths.dbPath).rows.filter((row) => row.chat_id === ROOM)).toEqual([]);
      expect(store.lastFiredAt(ROOM, "daily")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("refuses a report file that is a symlink, and leaves its target alone", async () => {
    const paths = reporterPaths();
    // A planted link where this room's report belongs, pointing at a file
    // outside the reports directory: the write would land on the target.
    const victim = join(tempDir(), "victim.txt");
    writeFileSync(victim, "the bytes that were here first");
    const victimMode = modeOf(victim);
    mkdirSync(join(paths.reportsDir, ROOM), { recursive: true });
    symlinkSync(victim, join(paths.reportsDir, ROOM, `daily-${localDate(WINDOW_END)}.md`), "file");
    const observe = fakeObserve(bothRooms());
    const sink = logSink();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: NOW,
        log: sink.log,
      });

      expect(run.written).toBe(1);
      expect(run.failed).toBe(1);
      expect(sink.warn).toHaveLength(1);
      expect(sink.warn[0]).toContain(ROOM);
      expect(sink.warn[0]).toContain("symlink");
      // The linked file was not written through, and not tightened either.
      expect(readText(victim)).toBe("the bytes that were here first");
      expect(modeOf(victim)).toBe(victimMode);
      // The other room still got its report, and nothing was claimed for this one.
      expect(readText(reportPath(paths.reportsDir, OTHER, "daily", WINDOW_END))).toContain(
        "BETA-Q",
      );
      expect(readIndex(paths.dbPath).rows.filter((row) => row.chat_id === ROOM)).toEqual([]);
      expect(store.lastFiredAt(ROOM, "daily")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("refuses a dangling room symlink by its own check, not by a failed mkdir", async () => {
    const paths = reporterPaths();
    const target = join(tempDir(), "nowhere");
    mkdirSync(paths.reportsDir, { recursive: true });
    symlinkSync(target, join(paths.reportsDir, ROOM), "dir");
    const observe = fakeObserve(rowsFor(ROOM, "ALPHA"));
    const sink = logSink();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: NOW,
        log: sink.log,
      });

      expect(run.written).toBe(0);
      expect(run.failed).toBe(1);
      // The link is refused as a link — before any `mkdir` could follow it and
      // report something about the target rather than about the room.
      expect(sink.warn).toHaveLength(1);
      expect(sink.warn[0]).toContain("symlink");
      expect(exists(target)).toBe(false);
    } finally {
      store.close();
    }
  });
});

/**
 * The index an M4-B process left behind: the eleven columns it wrote, two rooms'
 * rows (one written, one skipped) and the fired cursor — and none of the three
 * delivery columns M4-C adds. A real deployment's file, not a shape invented
 * here: this is what the migration has to open.
 */
const M4B_INDEX = `
CREATE TABLE reports (
  id           INTEGER PRIMARY KEY,
  chat_id      TEXT NOT NULL,
  kind         TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  window_end   INTEGER NOT NULL,
  fired_at     INTEGER NOT NULL,
  late_ms      INTEGER NOT NULL,
  rows_used    INTEGER NOT NULL,
  chars        INTEGER NOT NULL,
  path         TEXT NOT NULL,
  outcome      TEXT NOT NULL
);
CREATE INDEX reports_window ON reports(chat_id, window_end DESC);
CREATE UNIQUE INDEX reports_window_unique ON reports(chat_id, kind, window_end);
CREATE TABLE fired (
  chat_id    TEXT NOT NULL,
  kind       TEXT NOT NULL,
  window_end INTEGER NOT NULL,
  PRIMARY KEY (chat_id, kind)
);
INSERT INTO reports (chat_id, kind, window_start, window_end, fired_at, late_ms, rows_used, chars, path, outcome)
VALUES ('${ROOM}', 'daily', ${WINDOW_START}, ${WINDOW_END}, ${NOW}, ${5 * 60_000}, 3, 1234,
        '/legacy/${ROOM}/daily-2026-09-16.md', 'written');
INSERT INTO reports (chat_id, kind, window_start, window_end, fired_at, late_ms, rows_used, chars, path, outcome)
VALUES ('${ROOM}', 'weekly', ${WEEK_END - 7 * DAY}, ${WEEK_END}, ${NOW}, ${2 * DAY}, 0, 0, '', 'skipped');
INSERT INTO reports (chat_id, kind, window_start, window_end, fired_at, late_ms, rows_used, chars, path, outcome)
VALUES ('${OTHER}', 'daily', ${WINDOW_START}, ${WINDOW_END}, ${NOW}, ${5 * 60_000}, 2, 4321,
        '/legacy/${OTHER}/daily-2026-09-16.md', 'written');
INSERT INTO fired (chat_id, kind, window_end) VALUES ('${ROOM}', 'daily', ${WINDOW_END});
`;

describe("the index", () => {
  it("opens owner-only, in WAL, and waits out a competing writer", async () => {
    const paths = reporterPaths();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      expect(modeOf(paths.dbPath)).toBe(0o600);
      const journal = pragmaValue(paths.dbPath, "PRAGMA journal_mode");
      expect(String(journal?.journal_mode).toLowerCase()).toBe("wal");

      // A busy timeout is a property of the store's own connection and cannot be
      // read back from a second one, so the only honest test is contention.
      const holder = holdWriteLock(paths.dbPath, 300);
      await holder.locked;
      try {
        expect(() =>
          store.record({
            chatId: ROOM,
            kind: "daily",
            windowStart: WINDOW_START,
            windowEnd: WINDOW_END,
            firedAt: NOW,
            lateMs: 0,
            rowsUsed: 1,
            chars: 10,
            path: "/tmp/whatever.md",
            outcome: "written",
          }),
        ).not.toThrow();
      } finally {
        await holder.released;
      }
      expect(store.list(ROOM)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("lists one room s reports, newest first and bounded", () => {
    const paths = reporterPaths();
    const store = new ReportStore({ path: paths.dbPath });
    const entry = (
      chatId: string,
      firedAt: number,
      kind: "daily" | "weekly" = "daily",
      outcome: "written" | "skipped" = "written",
    ) => ({
      chatId,
      kind,
      windowStart: firedAt - DAY,
      windowEnd: firedAt,
      firedAt,
      lateMs: 0,
      rowsUsed: 1,
      chars: 10,
      path: `/tmp/${chatId}-${String(firedAt)}.md`,
      outcome,
    });
    try {
      store.record(entry(ROOM, 1000));
      store.record(entry(ROOM, 2000));
      store.record(entry(ROOM, 3000, "weekly", "skipped"));
      store.record(entry(OTHER, 4000));

      expect(store.list(ROOM).map((row) => row.firedAt)).toEqual([3000, 2000, 1000]);
      expect(store.list(ROOM, 2).map((row) => row.firedAt)).toEqual([3000, 2000]);
      expect(store.list(ROOM).every((row) => row.chatId === ROOM)).toBe(true);
      expect(store.statusFor(ROOM)).toMatchObject({
        rows: 3,
        lastAt: 3000,
        lastOutcome: "skipped",
      });
      expect(store.statusFor(OTHER)).toMatchObject({
        rows: 1,
        lastAt: 4000,
        lastOutcome: "written",
      });
      expect(store.statusFor("oc_nobody")).toEqual({ rows: 0 });
    } finally {
      store.close();
    }
  });

  it("records one row per window, replacing the row a window already has", () => {
    const paths = reporterPaths();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const entry = {
        chatId: ROOM,
        kind: "daily" as const,
        windowStart: WINDOW_START,
        windowEnd: WINDOW_END,
        firedAt: NOW,
        lateMs: 0,
        rowsUsed: 1,
        chars: 10,
        path: "/tmp/first.md",
        outcome: "written" as const,
      };
      const first = store.record(entry);
      const second = store.record({
        ...entry,
        firedAt: NOW + 1000,
        chars: 20,
        path: "/tmp/second.md",
      });

      expect(store.list(ROOM)).toHaveLength(1);
      expect(store.list(ROOM)[0]).toMatchObject({ chars: 20, path: "/tmp/second.md" });
      expect(second.id).toBe(first.id);
      // The window is the key, not the pass that recorded it: another kind or
      // another window is another row.
      store.record({ ...entry, kind: "weekly" });
      store.record({ ...entry, windowEnd: WINDOW_END + DAY });
      expect(store.list(ROOM)).toHaveLength(3);
    } finally {
      store.close();
    }
  });

  it("keeps the fired cursor per room and per kind, and releases the file twice safely", () => {
    const paths = reporterPaths();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      expect(store.lastFiredAt(ROOM, "daily")).toBeUndefined();
      expect(store.lastFiredAt(ROOM, "weekly")).toBeUndefined();

      store.markFired(ROOM, "daily", 1000);
      store.markFired(ROOM, "weekly", 2000);
      store.markFired(OTHER, "daily", 3000);
      expect(store.lastFiredAt(ROOM, "daily")).toBe(1000);
      expect(store.lastFiredAt(ROOM, "weekly")).toBe(2000);
      expect(store.lastFiredAt(OTHER, "daily")).toBe(3000);
      expect(store.lastFiredAt(OTHER, "weekly")).toBeUndefined();

      store.markFired(ROOM, "daily", 4000);
      expect(store.lastFiredAt(ROOM, "daily")).toBe(4000);
      // A cursor is not a report: moving it records no window.
      expect(store.list(ROOM)).toEqual([]);
      expect(store.statusFor(ROOM)).toEqual({ rows: 0 });
    } finally {
      store.close();
      store.close();
    }
  });

  it("keeps one row per window when a lost cursor re-fires it", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(rowsFor(ROOM, "ALPHA"));
    const store = new ReportStore({ path: paths.dbPath });
    const rerun = NOW + 5 * 60_000;
    try {
      const config = scheduleConfig({ ...paths });
      await runReportPass({ observe, store, config, now: NOW, log: logSink().log });
      const first = readIndex(paths.dbPath).rows.filter(
        (row) => row.chat_id === ROOM && row.kind === "daily",
      );
      expect(first).toHaveLength(1);

      // A crash between the index row and the cursor loses only the cursor: the
      // window is due again and the next pass writes it a second time.
      seedDatabase(paths.dbPath, "DELETE FROM fired");
      const again = await runReportPass({ observe, store, config, now: rerun, log: logSink().log });

      expect(again.written).toBe(1);
      const rows = readIndex(paths.dbPath).rows.filter(
        (row) => row.chat_id === ROOM && row.kind === "daily",
      );
      // One row for the window, carrying the second write's numbers...
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].window_end)).toBe(WINDOW_END);
      expect(Number(rows[0].fired_at)).toBe(rerun);
      expect(Number(rows[0].late_ms)).toBe(10 * 60_000);
      // ...replaced rather than re-added, so its identity did not move either.
      expect(rows[0].id).toBe(first[0]?.id);
    } finally {
      store.close();
    }
  });

  it("adds the three delivery columns to an index an M4-B file left behind, keeping every row", () => {
    const paths = reporterPaths();
    seedDatabase(paths.dbPath, M4B_INDEX);
    // The file really is the older shape before the store opens.
    expect(readIndex(paths.dbPath).columns).toEqual(REPORTS_COLUMNS.slice(0, 11));

    const store = new ReportStore({ path: paths.dbPath });
    try {
      // The migration appends the three columns, in the order the SPEC lists
      // them, and adds nothing else.
      const index = readIndex(paths.dbPath);
      expect(index.columns).toEqual(REPORTS_COLUMNS);
      expect(index.columns.slice(11)).toEqual([
        "delivered_at",
        "delivery_attempts",
        "delivery_error",
      ]);

      // Every row the older file held is still there, value for value.
      expect(
        index.rows.map((row) => [
          Number(row.id),
          row.chat_id,
          row.kind,
          Number(row.fired_at),
          row.outcome,
          row.path,
        ]),
      ).toEqual([
        [1, ROOM, "daily", NOW, "written", `/legacy/${ROOM}/daily-2026-09-16.md`],
        [2, ROOM, "weekly", NOW, "skipped", ""],
        [3, OTHER, "daily", NOW, "written", `/legacy/${OTHER}/daily-2026-09-16.md`],
      ]);
      expect(Number(index.rows[0].rows_used)).toBe(3);
      expect(Number(index.rows[0].chars)).toBe(1234);
      expect(Number(index.rows[1].chars)).toBe(0);

      // A row that predates delivery is never delivered, has spent no attempt
      // and carries no error.
      expect(
        index.rows.map((row) => [
          row.delivered_at,
          Number(row.delivery_attempts),
          String(row.delivery_error),
        ]),
      ).toEqual([
        [null, 0, ""],
        [null, 0, ""],
        [null, 0, ""],
      ]);

      // The store's own read exposes the same three facts in camelCase.
      const mine = store.list(ROOM);
      expect(mine.map((row) => row.kind)).toEqual(["daily", "weekly"]);
      expect(mine[0].deliveredAt).toBeUndefined();
      expect(mine[0].deliveryAttempts).toBe(0);
      expect(mine[0].deliveryError).toBe("");
      // And the cursor the migration must not lose is the one that was there.
      expect(store.lastFiredAt(ROOM, "daily")).toBe(WINDOW_END);
    } finally {
      store.close();
    }

    // A second open of the migrated file is a no-op rather than a second
    // `ALTER TABLE`: the guard is what makes the migration repeatable.
    const again = new ReportStore({ path: paths.dbPath });
    try {
      expect(readIndex(paths.dbPath).columns).toEqual(REPORTS_COLUMNS);
      expect(readIndex(paths.dbPath).rows).toHaveLength(3);
    } finally {
      again.close();
    }
  });

  it("records delivery state on a window and reads it back in camelCase", () => {
    const paths = reporterPaths();
    const store = new ReportStore({ path: paths.dbPath });
    const entry = {
      chatId: ROOM,
      kind: "daily" as const,
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      firedAt: NOW,
      lateMs: 0,
      rowsUsed: 1,
      chars: 10,
      path: "/tmp/delivered.md",
      outcome: "written" as const,
    };
    try {
      store.record({
        ...entry,
        deliveredAt: NOW,
        deliveryAttempts: 2,
        deliveryError: "the room is gone",
      });
      expect(store.list(ROOM)[0]).toMatchObject({
        kind: "daily",
        deliveredAt: NOW,
        deliveryAttempts: 2,
        deliveryError: "the room is gone",
      });

      // A window recorded with nothing said about delivery is born undelivered:
      // never sent, no attempt spent, no error.
      store.record({ ...entry, kind: "weekly", windowEnd: WEEK_END, path: "/tmp/undelivered.md" });
      const weekly = store.list(ROOM).find((row) => row.kind === "weekly");
      expect(weekly?.deliveredAt).toBeUndefined();
      expect(weekly?.deliveryAttempts).toBe(0);
      expect(weekly?.deliveryError).toBe("");

      // The same two windows, as a second connection reads the file.
      expect(
        readIndex(paths.dbPath).rows.map((row) => [
          row.kind,
          row.delivered_at,
          Number(row.delivery_attempts),
          String(row.delivery_error),
        ]),
      ).toEqual([
        ["daily", NOW, 2, "the room is gone"],
        ["weekly", null, 0, ""],
      ]);
    } finally {
      store.close();
    }
  });
});

describe("failures are per room and never throw", () => {
  it("does nothing at all when this deployment collects nothing", async () => {
    const paths = reporterPaths();
    const sink = logSink();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const run = await runReportPass({
        observe: undefined,
        store,
        config: scheduleConfig({ ...paths }),
        now: NOW,
        log: sink.log,
      });

      expect(run).toEqual({ rooms: 0, written: 0, skipped: 0, failed: 0, reports: [] });
      expect(sink.warn).toEqual([]);
      expect(sink.debug).toHaveLength(1);
      expect(sink.debug[0]).toContain("dsh-lark-reporter");
      expect(readIndex(paths.dbPath).rows).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("resolves with nothing when the room list itself cannot be read", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(bothRooms());
    observe.failRoomsWith(new Error("the observe store is gone"));
    const sink = logSink();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: NOW,
        log: sink.log,
      });

      // No room could be named, so nothing is attributed to one — and the pass
      // still resolves, because a rejection here would end the interval worker.
      expect(run).toEqual({ rooms: 0, written: 0, skipped: 0, failed: 0, reports: [] });
      expect(sink.warn).toHaveLength(1);
      expect(sink.warn[0]).toContain("the observe store is gone");
    } finally {
      store.close();
    }
  });

  it("keeps its other rooms when one room fails, naming that room and no content", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(bothRooms());
    observe.failRoomWith(ROOM, new Error("the room read failed"));
    const sink = logSink();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: NOW,
        log: sink.log,
      });

      expect(run.written).toBe(1);
      expect(run.failed).toBe(1);
      expect(isFile(reportPath(paths.reportsDir, OTHER, "daily", WINDOW_END))).toBe(true);
      expect(isFile(reportPath(paths.reportsDir, ROOM, "daily", WINDOW_END))).toBe(false);
      expect(sink.warn).toHaveLength(1);
      expect(sink.warn[0]).toContain(ROOM);
      expect(sink.warn[0]).toContain("the room read failed");
      // A warning line is a log line: it never carries what a room said.
      expect(sink.warn.join("\n")).not.toContain("ALPHA");
      expect(sink.warn.join("\n")).not.toContain("BETA");
    } finally {
      store.close();
    }
  });

  it("retries a blocked reports directory once per pass, losing no window", async () => {
    const paths = reporterPaths();
    // A regular file where the reports directory's parent belongs: no room's
    // directory can be created under it.
    const blocked = join(tempDir(), "not-a-directory");
    writeFileSync(blocked, "not a directory");
    const observe = fakeObserve(bothRooms());
    const sink = logSink();
    const store = new ReportStore({ path: paths.dbPath });
    try {
      const config = scheduleConfig({ ...paths, reportsDir: join(blocked, "reports") });
      const run = await runReportPass({ observe, store, config, now: NOW, log: sink.log });

      // Both rooms' windows failed — and the deployment's own failure is one
      // line, not one per room.
      expect(run.written).toBe(0);
      expect(run.failed).toBe(2);
      expect(sink.warn).toHaveLength(1);
      expect(sink.warn[0]).toContain(ROOM);
      expect(sink.warn.join("\n")).not.toContain("ALPHA");

      // Nothing recorded, so both rooms' windows are still due...
      expect(readIndex(paths.dbPath).rows).toEqual([]);
      expect(store.lastFiredAt(ROOM, "daily")).toBeUndefined();

      // ...and the next pass retries them instead of treating them as settled.
      const retry = await runReportPass({
        observe,
        store,
        config,
        now: NOW + HOUR,
        log: logSink().log,
      });
      expect(retry.written).toBe(0);
      expect(retry.failed).toBe(2);
      expect(store.lastFiredAt(ROOM, "daily")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("leaves the window due when the file cannot be written, and claims nothing", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(bothRooms());
    const store = new ReportStore({ path: paths.dbPath });
    try {
      // A regular file where the room's directory belongs: the write for this
      // room cannot succeed, and the other room must be unaffected.
      mkdirSync(paths.reportsDir, { recursive: true });
      writeFileSync(join(paths.reportsDir, ROOM), "not a directory");

      const config = scheduleConfig({ ...paths });
      const sink = logSink();
      const run = await runReportPass({ observe, store, config, now: NOW, log: sink.log });

      expect(run.written).toBe(1);
      expect(run.failed).toBe(1);
      expect(run.skipped).toBe(0);
      expect(isFile(reportPath(paths.reportsDir, OTHER, "daily", WINDOW_END))).toBe(true);
      expect(sink.warn).toHaveLength(1);
      expect(sink.warn[0]).toContain(ROOM);

      // No report lost and no duplicate claimed: nothing recorded for this room,
      // and its window is still the one the next pass owes.
      expect(readIndex(paths.dbPath).rows.filter((row) => row.chat_id === ROOM)).toEqual([]);
      expect(store.lastFiredAt(ROOM, "daily")).toBeUndefined();

      const retry = await runReportPass({
        observe,
        store,
        config,
        now: NOW + HOUR,
        log: logSink().log,
      });
      expect(retry.failed).toBe(1);
      expect(retry.written).toBe(0);
      expect(store.lastFiredAt(ROOM, "daily")).toBeUndefined();
    } finally {
      store.close();
    }
  });
});

/**
 * M4-C3 … M4-C5 — delivering a written report into the room it describes.
 *
 * Every case mounts the real plugin, so the surface the pass reads is the one a
 * deployment actually provides: `ctx.get('larkSend')`, present exactly when a
 * case asked the harness for one. A missing surface is therefore the absence of
 * the service, not a fake that throws. The pass always runs at an injected
 * `now`, and a retry is a second `runOnce` at a later instant — never a sleep.
 */
describe("delivery into the room", () => {
  it("delivers every due window once, with the file s exact text, and records deliveredAt", async () => {
    const send = fakeLarkSend();
    mounted = await mount({
      config: { delivery: "room", catchUpMs: 7 * DAY },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
      send,
    });
    const run = await forcePass(mounted, NOW);

    // Two windows were written — the daily one that ended this morning and the
    // weekly one that ended on Monday — and each is one delivery.
    expect(run.written).toBe(2);
    expect(send.calls).toHaveLength(2);
    for (const call of send.calls) {
      // The report's own room, and the reply path's markdown shape.
      expect(call.chatId).toBe(ROOM);
      expect(Object.keys(call.input)).toEqual(["markdown"]);
    }

    // The delivered string is the file's text verbatim — not a re-render, and
    // not a summary of it.
    const daily = readText(reportPath(mounted.reportsDir, ROOM, "daily", WINDOW_END));
    const weekly = readText(reportPath(mounted.reportsDir, ROOM, "weekly", WEEK_END));
    expect(daily).toContain("ALPHA-Q");
    expect(send.calls.map(sentText).sort()).toEqual([daily, weekly].sort());

    // `delivered_at` is the instant the pass ran at (the pass reads no clock of
    // its own), and no attempt was spent on a send that worked.
    expect(storedDelivery(mounted.dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: NOW, attempts: 0, error: "" },
      { kind: "weekly", deliveredAt: NOW, attempts: 0, error: "" },
    ]);
  });

  it("never sends a delivered window again, not on the next pass and not after a restart", async () => {
    const send = fakeLarkSend();
    mounted = await mount({
      config: { delivery: "room", catchUpMs: 7 * DAY },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
      send,
    });
    await forcePass(mounted, NOW);
    expect(send.calls).toHaveLength(2);

    // Nothing is due on the next pass, and a delivered window is not re-sent
    // even if something were.
    await forcePass(mounted, NOW + HOUR);
    expect(send.calls).toHaveLength(2);

    const dbPath = mounted.dbPath;
    const reportsDir = mounted.reportsDir;
    await mounted.dispose();
    mounted = undefined;

    // A fresh process over the same index and the same files: `delivered_at` is
    // the proof the retry path reads.
    const restarted = fakeLarkSend();
    mounted = await mount({
      config: { dbPath, reportsDir, delivery: "room", catchUpMs: 7 * DAY },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
      send: restarted,
    });
    await forcePass(mounted, NOW + 2 * HOUR);

    expect(restarted.calls).toEqual([]);
    // And nothing was re-reported either: the rows still carry the first pass's
    // facts, so what the restart skipped is the delivery and not the window.
    expect(storedDelivery(dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: NOW, attempts: 0, error: "" },
      { kind: "weekly", deliveredAt: NOW, attempts: 0, error: "" },
    ]);
    expect(readIndex(dbPath).rows.map((row) => Number(row.fired_at))).toEqual([NOW, NOW]);
  });

  it("counts no attempt and warns once per pass when this process provides no larkSend", async () => {
    mounted = await mount({
      config: { delivery: "room" },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
    });
    const run = await forcePass(mounted, NOW);

    // The report is written and recorded — a missing surface is not a failure of
    // the report...
    expect(run.written).toBe(1);
    expect(isFile(reportPath(mounted.reportsDir, ROOM, "daily", WINDOW_END))).toBe(true);
    expect(storedDelivery(mounted.dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: null, attempts: 0, error: "" },
    ]);
    // ...one warning for the pass names the room and the reason, and never what
    // the room said...
    expect(mounted.logs.warn).toHaveLength(1);
    expect(mounted.logs.warn[0]).toContain(ROOM);
    expect(mounted.logs.warn[0]).toContain("larkSend");
    expect(mounted.logs.warn.join("\n")).not.toContain("ALPHA");

    // ...and the window's budget is untouched, so a weekend without the app
    // cannot burn it: the next pass tries again.
    await forcePass(mounted, NOW + HOUR);
    expect(mounted.logs.warn).toHaveLength(2);
    expect(storedDelivery(mounted.dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: null, attempts: 0, error: "" },
    ]);

    const dbPath = mounted.dbPath;
    const reportsDir = mounted.reportsDir;
    await mounted.dispose();
    mounted = undefined;

    // The surface coming up is what the window was waiting for: the first pass
    // that has one delivers the text the file has held all along.
    const send = fakeLarkSend();
    mounted = await mount({
      config: { dbPath, reportsDir, delivery: "room" },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
      send,
    });
    await forcePass(mounted, NOW + 2 * HOUR);

    expect(send.calls).toHaveLength(1);
    expect(send.calls[0].chatId).toBe(ROOM);
    expect(sentText(send.calls[0])).toBe(
      readText(reportPath(reportsDir, ROOM, "daily", WINDOW_END)),
    );
    expect(storedDelivery(dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: NOW + 2 * HOUR, attempts: 0, error: "" },
    ]);
  });

  it("counts a failed send, records the error, and delivers it on a later pass", async () => {
    const send = fakeLarkSend();
    send.failNextWith(new Error("the room is gone"));
    mounted = await mount({
      config: { delivery: "room" },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
      send,
    });
    const run = await forcePass(mounted, NOW);

    // The report is written and stays settled: what failed is the delivery.
    expect(run.written).toBe(1);
    expect(send.calls).toHaveLength(1);
    expect(storedDelivery(mounted.dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: null, attempts: 1, error: "the room is gone" },
    ]);
    expect(mounted.logs.warn).toHaveLength(1);
    expect(mounted.logs.warn[0]).toContain(ROOM);
    expect(mounted.logs.warn[0]).toContain("the room is gone");

    const text = readText(reportPath(mounted.reportsDir, ROOM, "daily", WINDOW_END));

    // A later pass retries the delivery — with the text the file already holds,
    // not with a second report — and the attempt it spent stays spent.
    await forcePass(mounted, NOW + HOUR);
    expect(send.calls).toHaveLength(2);
    expect(sentText(send.calls[1])).toBe(text);
    expect(storedDelivery(mounted.dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: NOW + HOUR, attempts: 1, error: "" },
    ]);
    expect(readText(reportPath(mounted.reportsDir, ROOM, "daily", WINDOW_END))).toBe(text);
    expect(readIndex(mounted.dbPath).rows.map((row) => Number(row.fired_at))).toEqual([NOW]);
  });

  it("stops at maxDeliveryAttempts, records the window stuck with its last error, and never retries it", async () => {
    const send = fakeLarkSend();
    send.failNextWith(new Error("first failure"));
    send.failNextWith(new Error("second failure"));
    mounted = await mount({
      config: { delivery: "room", maxDeliveryAttempts: 2 },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
      send,
    });

    await forcePass(mounted, NOW);
    expect(send.calls).toHaveLength(1);
    expect(storedDelivery(mounted.dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: null, attempts: 1, error: "first failure" },
    ]);

    // The second failure spends the budget, and the row keeps the error it last
    // failed on rather than the first one it saw.
    await forcePass(mounted, NOW + HOUR);
    expect(send.calls).toHaveLength(2);
    expect(storedDelivery(mounted.dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: null, attempts: 2, error: "second failure" },
    ]);

    // The budget is spent: later passes never call the surface again, even
    // though this fake would now answer successfully.
    await forcePass(mounted, NOW + 2 * HOUR);
    expect(send.calls).toHaveLength(2);
    expect(storedDelivery(mounted.dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: null, attempts: 2, error: "second failure" },
    ]);
    // Stuck is a delivery state, never a lost report.
    expect(isFile(reportPath(mounted.reportsDir, ROOM, "daily", WINDOW_END))).toBe(true);

    const dbPath = mounted.dbPath;
    const reportsDir = mounted.reportsDir;
    await mounted.dispose();
    mounted = undefined;

    // And a restart does not revive it: the budget is a property of the window.
    const restarted = fakeLarkSend();
    mounted = await mount({
      config: { dbPath, reportsDir, delivery: "room", maxDeliveryAttempts: 2 },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
      send: restarted,
    });
    await forcePass(mounted, NOW + 3 * HOUR);

    expect(restarted.calls).toEqual([]);
    expect(storedDelivery(dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: null, attempts: 2, error: "second failure" },
    ]);
  });

  it("never calls the send surface when delivery is file", async () => {
    const send = fakeLarkSend();
    mounted = await mount({
      config: { delivery: "file" },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
      send,
    });
    const run = await forcePass(mounted, NOW);

    expect(run.written).toBe(1);
    expect(send.calls).toEqual([]);
    expect(storedDelivery(mounted.dbPath, ROOM)).toEqual([
      { kind: "daily", deliveredAt: null, attempts: 0, error: "" },
    ]);
    expect(mounted.logs.warn).toEqual([]);

    // A second pass is no more of a reason to start than the first was.
    await forcePass(mounted, NOW + HOUR);
    expect(send.calls).toEqual([]);
  });

  it("delivers each window into its own room and never carries the other room s text", async () => {
    const send = fakeLarkSend();
    mounted = await mount({
      config: { delivery: "room", catchUpMs: 7 * DAY },
      observe: fakeObserve(bothRooms()),
      send,
    });
    await forcePass(mounted, NOW);

    // Two rooms, two windows each: one delivery per window, each naming the room
    // its own report describes.
    expect(send.calls).toHaveLength(4);
    expect(send.calls.map(sentText).sort()).toEqual(
      [
        readText(reportPath(mounted.reportsDir, ROOM, "daily", WINDOW_END)),
        readText(reportPath(mounted.reportsDir, ROOM, "weekly", WEEK_END)),
        readText(reportPath(mounted.reportsDir, OTHER, "daily", WINDOW_END)),
        readText(reportPath(mounted.reportsDir, OTHER, "weekly", WEEK_END)),
      ].sort(),
    );

    for (const call of send.calls) {
      const text = sentText(call);
      if (call.chatId === ROOM) {
        expect(text).toContain("ALPHA");
        expect(text).not.toContain("BETA");
      } else {
        expect(call.chatId).toBe(OTHER);
        expect(text).toContain("BETA");
        expect(text).not.toContain("ALPHA");
      }
    }
  });
});

describe("the interval worker", () => {
  it("registers one repeating pass at the configured cadence, and the tick runs it", async () => {
    // The interval path reads the wall clock, so the window is computed from the
    // same instant the case reads: dailyAt is this minute, and the seeded row is
    // one minute old, which is inside the day that ends now.
    const now = Date.now();
    const clock = new Date(now);
    const minute = `${String(clock.getHours()).padStart(2, "0")}:${String(clock.getMinutes()).padStart(2, "0")}`;
    const observe = fakeObserve([
      observedRow({
        chatId: ROOM,
        senderName: "Alice",
        content: "TICK-1 hello",
        createTime: now - 60_000,
      }),
    ]);
    mounted = await mount({
      config: { intervalMs: 60_000, dailyAt: minute, weeklyOn: (clock.getDay() + 1) % 7 },
      observe,
    });

    expect(mounted.timer.calls).toHaveLength(1);
    expect(mounted.timer.call().delayMs).toBe(60_000);
    expect(observe.roomsCalls).toEqual([]);

    await mounted.timer.tick();
    await flush();

    expect(observe.roomsCalls).toHaveLength(1);
    expect(exists(join(mounted.reportsDir, ROOM))).toBe(true);
    const written = readdirSync(join(mounted.reportsDir, ROOM));
    expect(written.filter((name) => name.startsWith("daily-"))).toHaveLength(1);
  });

  it("does not stack a second pass behind one that is still running", async () => {
    const llm = fakeLlm();
    const release = llm.hang();
    // The interval path reads the wall clock: seed a row just before now and put
    // dailyAt on this minute, so the window the pass computes is the one that is
    // due. weeklyOn stays tomorrow, so only the daily pass reaches the model.
    const clock = new Date();
    const minute = `${String(clock.getHours()).padStart(2, "0")}:${String(clock.getMinutes()).padStart(2, "0")}`;
    const observe = fakeObserve([
      observedRow({
        chatId: ROOM,
        senderName: "Alice",
        content: "ALPHA-Q can we ship on Friday?",
        createTime: Date.now() - 60_000,
        addressed: true,
      }),
    ]);
    mounted = await mount({
      config: {
        summarize: true,
        model: { provider: "test-provider", model: "test-model" },
        dailyAt: minute,
        weeklyOn: (clock.getDay() + 1) % 7,
      },
      observe,
      llm,
    });
    const timer = mounted.timer;

    // The pass reaches the model and stays there; the interval fires again while
    // it is in flight.
    timer.fire();
    await flush();
    expect(llm.calls).toHaveLength(1);

    timer.fire();
    await flush();
    expect(llm.calls).toHaveLength(1);
    expect(observe.roomsCalls).toHaveLength(1);

    // And the pass that was running finishes its work rather than being lost.
    release();
    await flush(8);
    expect(observe.roomsCalls).toHaveLength(1);
    expect(observe.recentCalls.filter((call) => call.chatId === ROOM)).toHaveLength(1);
  });

  it("contains a pass that fails, so the interval keeps its next tick", async () => {
    const observe = fakeObserve(bothRooms());
    observe.failRoomsWith(new Error("boom"));
    mounted = await mount({ observe });

    await timerTick(mounted);
    await timerTick(mounted);

    expect(observe.roomsCalls).toHaveLength(2);
    expect(mounted.logs.warn.length).toBeGreaterThanOrEqual(1);
  });

  it("answers a forced pass with the pass already in flight", async () => {
    const llm = fakeLlm();
    const release = llm.hang();
    const observe = fakeObserve(rowsFor(ROOM, "ALPHA"));
    mounted = await mount({
      config: { summarize: true, model: { provider: "test-provider", model: "test-model" } },
      observe,
      llm,
    });
    const service = mounted.service();
    if (service === undefined) throw new Error("larkReporter is not provided");

    // The forced pass reaches the model and stays there; an interval tick and a
    // second forced pass both land behind it.
    const first = service.runOnce(NOW);
    await flush();
    expect(llm.calls).toHaveLength(1);
    await mounted.timer.tick();
    const second = service.runOnce(NOW);
    await flush();

    // Neither started a pass of its own: one room list, one window read.
    expect(observe.roomsCalls).toHaveLength(1);
    expect(observe.recentCalls.filter((call) => call.chatId === ROOM)).toHaveLength(1);

    release();
    // And the caller that arrived late is answered with the run it would have
    // produced, not with an empty one.
    expect(await second).toBe(await first);
    expect((await first).written).toBe(1);
    expect(observe.roomsCalls).toHaveLength(1);
  });

  it("preserves stored delivery state when a lost cursor re-fires a window", async () => {
    const send = fakeLarkSend();
    mounted = await mount({
      config: { delivery: "room", catchUpMs: 7 * DAY },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
      send,
    });
    await forcePass(mounted, NOW);
    expect(send.calls).toHaveLength(2);
    const before = readIndex(mounted.dbPath).rows.find((row) => row.kind === "daily")!;

    // The state a crash between the index row and the cursor leaves behind: the
    // window has no cursor, so the same window is due again. The rewrite must not
    // un-deliver it — the stored delivery state survives a re-record.
    seedDatabase(mounted.dbPath, "DELETE FROM fired");
    await forcePass(mounted, NOW + HOUR);
    const after = readIndex(mounted.dbPath).rows.find((row) => row.kind === "daily")!;
    // The window really did re-fire (the cursor was gone), so what follows is a
    // statement about the re-record and not about a pass that did nothing.
    expect(Number(after.fired_at)).toBe(NOW + HOUR);
    expect(Number(after.window_end)).toBe(Number(before.window_end));
    expect(Number(after.delivered_at)).toBe(NOW);
    expect(send.calls).toHaveLength(2);
  });

  it("never downgrades a written window to skipped when a re-fire is too late to report", async () => {
    const send = fakeLarkSend();
    mounted = await mount({
      // A catch-up bound of ten minutes, so the same window that is written at
      // NOW is past it three hours later — while the lookback horizon (a week)
      // still lets the walk consider it.
      config: { delivery: "room", catchUpMs: 10 * 60_000, lookbackMs: 7 * DAY },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
      send,
    });
    await forcePass(mounted, NOW);
    const before = readIndex(mounted.dbPath).rows.find((row) => row.kind === "daily")!;
    expect(before.outcome).toBe("written");
    expect(Number(before.rows_used)).toBeGreaterThan(0);
    expect(send.calls).toHaveLength(1);

    // The cursor is gone, so the window is walked again — and this time the pass
    // is hours late, which is past `catchUpMs`. The occurrence is skipped, but
    // the window itself already produced a file and a delivery: recording the
    // skip over that row would lose its path and relabel a reported window as
    // one that was never read.
    seedDatabase(mounted.dbPath, "DELETE FROM fired");
    await forcePass(mounted, NOW + 3 * HOUR);
    const after = readIndex(mounted.dbPath).rows.find((row) => row.kind === "daily")!;
    expect(Number(after.window_end)).toBe(Number(before.window_end));
    expect(after.outcome).toBe("written");
    expect(after.path).toBe(before.path);
    expect(String(after.path)).not.toBe("");
    expect(Number(after.rows_used)).toBe(Number(before.rows_used));
    expect(Number(after.chars)).toBe(Number(before.chars));
    expect(Number(after.fired_at)).toBe(NOW);
    expect(Number(after.delivered_at)).toBe(NOW);
    expect(isFile(String(after.path))).toBe(true);
    // And nothing was sent a second time by the re-walk.
    expect(send.calls).toHaveLength(1);
  });
});

/** Fire one tick of the mounted plugin's interval and let it settle. */
async function timerTick(target: Mounted): Promise<void> {
  await target.timer.tick();
  await flush();
}
