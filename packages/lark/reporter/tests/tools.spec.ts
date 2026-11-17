/**
 * M4-B7 — the three read-only tools and the service behind them.
 *
 * Every case seeds **two rooms with two routed sessions**, so "the caller's room
 * only" is asserted against a second room that really exists: each tool answer
 * is read back for both sessions and must not carry the other's text, ids or
 * paths. The refusals are thrown errors naming the tool and the reason, exactly
 * as the sibling plugins' tools refuse (`carries no agent`, `no larkRoutes
 * service`, `no route in this process`).
 */
import { rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import {
  DAY,
  HOUR,
  cleanupTempDirs,
  fakeAgent,
  fakeLarkSend,
  fakeObserve,
  fakeRoutes,
  local,
  localDate,
  mount,
  observedRow,
  reportPath,
  route,
  seedDatabase,
  sessionOf,
  tempDir,
  toolExec,
} from "./harness.ts";
import type { FakeLarkSend, Mounted, ReportRow, ReporterConfig } from "./harness.ts";

/** The two rooms, and the session each one's turns run in. */
const ROOM = "oc_alpha";
const OTHER = "oc_beta";
const EMPTY = "oc_empty";
/** A room id that crosses into another room's directory, as the pre-fix index could hold. */
const EVIL = `oc_evil/../${OTHER}`;

const NOW = local(2026, 9, 16, 9, 5);
const WINDOW_END = local(2026, 9, 16, 9, 0);
/** The weekly window the default cadence owes at NOW: Monday 2026-09-14 09:00. */
const WEEK_END = local(2026, 9, 14, 9, 0);

/** One room's rows inside the window. */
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
  ];
}

/** Both rooms' rows, plus a third room with none. */
function seeded(): ReportRow[] {
  return [...rowsFor(ROOM, "ALPHA"), ...rowsFor(OTHER, "BETA")];
}

/** The routes a case binds: both speaking rooms, and one that never spoke. */
function bound() {
  return fakeRoutes({
    [sessionOf(ROOM)]: route(ROOM),
    [sessionOf(OTHER)]: route(OTHER),
    [sessionOf(EMPTY)]: route(EMPTY),
    [sessionOf(EVIL)]: route(EVIL),
  });
}

/** The execution context of one room's turn. */
function caller(chatId: string) {
  return toolExec(fakeAgent(sessionOf(chatId)));
}

/** One registered tool, or a failure naming what is missing. */
function tool(target: Mounted, name: string): ToolDefinition {
  return target.tool(name);
}

let mounted: Mounted | undefined;

afterEach(async () => {
  await mounted?.dispose();
  mounted = undefined;
  await cleanupTempDirs();
});

/**
 * Mount both rooms with a week of catch-up, so the pass really produces a daily
 * report and a weekly one for each room (a 24 h bound would skip the weekly
 * window at `NOW` and leave the cases asserting skipped rows instead).
 */
async function twoRooms(): Promise<Mounted> {
  return mount({
    config: { catchUpMs: 7 * DAY },
    observe: fakeObserve(seeded()),
    routes: bound(),
  });
}

/**
 * Mount both rooms with `delivery: 'room'` and a scripted send surface, so every
 * window the pass writes is also a delivery this deployment owes.
 */
async function deliveringRooms(send: FakeLarkSend, config: ReporterConfig = {}): Promise<Mounted> {
  return mount({
    config: { catchUpMs: 7 * DAY, delivery: "room", ...config },
    observe: fakeObserve(seeded()),
    routes: bound(),
    send,
  });
}

/** One `reporter_list` entry, with the three fields M4-C adds. */
interface ListedEntry {
  readonly kind: string;
  readonly outcome: string;
  readonly path: string;
  readonly deliveredAt?: number;
  readonly deliveryAttempts: number;
  readonly deliveryError: string;
}

/** One `reporter_status` answer, as these cases read it. */
interface StatusAnswer {
  readonly reports: number;
  readonly delivery: {
    readonly delivered: number;
    readonly pending: number;
    readonly stuck: number;
  };
}

describe("the tool surface", () => {
  it("registers reporter_status, reporter_list and reporter_show", async () => {
    mounted = await twoRooms();

    expect([...mounted.tools.keys()].sort()).toEqual([
      "reporter_list",
      "reporter_show",
      "reporter_status",
    ]);
    // None of them takes a room: another room's history is not this call's to read.
    for (const name of ["reporter_status", "reporter_list", "reporter_show"]) {
      const parameters = tool(mounted, name).parameters as { properties?: Record<string, unknown> };
      expect(Object.keys(parameters.properties ?? {})).not.toContain("chatId");
    }
  });

  it("answers reporter_status for the calling room alone", async () => {
    mounted = await twoRooms();
    await mounted.service()?.runOnce(NOW);

    const mine = (await tool(mounted, "reporter_status").execute({}, caller(ROOM))) as {
      reports: number;
      lastAt?: number;
      daily: { lastFiredAt?: number };
      weekly: { lastFiredAt?: number };
      rooms?: number;
    };
    const theirs = (await tool(mounted, "reporter_status").execute({}, caller(OTHER))) as {
      reports: number;
    };

    // Two windows settled for the room: one daily, one weekly.
    expect(mine.reports).toBe(2);
    expect(mine.daily.lastFiredAt).toBe(WINDOW_END);
    expect(mine.weekly.lastFiredAt).toBe(WEEK_END);
    expect(mine.lastAt).toBe(NOW);
    expect(theirs.reports).toBe(2);
    // The operator's cross-room count is not something a room's tool answers.
    expect(mine.rooms).toBeUndefined();
    expect(JSON.stringify(mine)).not.toContain(OTHER);
  });

  it("answers reporter_list with the calling room s own files", async () => {
    mounted = await twoRooms();
    await mounted.service()?.runOnce(NOW);

    const mine = (await tool(mounted, "reporter_list").execute({}, caller(ROOM))) as {
      count: number;
      entries: { kind: string; path: string; rows: number }[];
    };
    const theirs = (await tool(mounted, "reporter_list").execute({}, caller(OTHER))) as {
      count: number;
      entries: { path: string }[];
    };

    expect(mine.count).toBe(2);
    expect(mine.entries.map((entry) => entry.kind).sort()).toEqual(["daily", "weekly"]);
    for (const entry of mine.entries) {
      expect(entry.path).toContain(`/${ROOM}/`);
      expect(entry.path).not.toContain(OTHER);
      expect(entry.rows).toBe(2);
    }
    for (const entry of theirs.entries) {
      expect(entry.path).toContain(`/${OTHER}/`);
      expect(entry.path).not.toContain(ROOM);
    }
  });

  it("answers reporter_show with the calling room s own text", async () => {
    mounted = await twoRooms();
    await mounted.service()?.runOnce(NOW);

    const mine = (await tool(mounted, "reporter_show").execute({}, caller(ROOM))) as {
      kind: string;
      path: string;
      text: string;
    };
    const daily = (await tool(mounted, "reporter_show").execute(
      { kind: "daily" },
      caller(ROOM),
    )) as {
      kind: string;
      text: string;
    };

    expect(mine.text).toContain(ROOM);
    expect(mine.text).toContain("ALPHA-Q");
    for (const line of mine.text.split("\n")) {
      expect(line).not.toContain(OTHER);
      expect(line).not.toContain("BETA");
    }
    expect(daily.kind).toBe("daily");
    expect(daily.text).toContain("ALPHA-Q");
  });

  it("refuses a call that carries no agent, naming the tool and the reason", async () => {
    mounted = await twoRooms();

    for (const name of ["reporter_status", "reporter_list", "reporter_show"]) {
      await expect(tool(mounted, name).execute({}, toolExec())).rejects.toThrow(
        new RegExp(`${name}[\\s\\S]*carries no agent`),
      );
    }
  });

  it("refuses a call in a process with no larkRoutes service", async () => {
    mounted = await mount({ observe: fakeObserve(seeded()) });

    const refusal = await tool(mounted, "reporter_status")
      .execute({}, caller(ROOM))
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(String((refusal as Error).message)).toContain("reporter_status");
    expect(String((refusal as Error).message)).toContain("no larkRoutes service");
  });

  it("refuses a session lark-channel never bound to a room", async () => {
    mounted = await mount({
      observe: fakeObserve(seeded()),
      routes: fakeRoutes({ [sessionOf(ROOM)]: route(ROOM) }),
    });

    const refusal = await tool(mounted, "reporter_list")
      .execute({}, caller(OTHER))
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(String((refusal as Error).message)).toContain("reporter_list");
    expect(String((refusal as Error).message)).toContain("no route in this process");
  });

  it("refuses reporter_show for a room with no written report yet, naming the room", async () => {
    mounted = await twoRooms();
    await mounted.service()?.runOnce(NOW);

    const refusal = await tool(mounted, "reporter_show")
      .execute({}, caller(EMPTY))
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(String((refusal as Error).message)).toContain(EMPTY);
  });

  it("carries the three delivery fields on every reporter_list row of a delivered room", async () => {
    const send = fakeLarkSend();
    mounted = await deliveringRooms(send);
    await mounted.service()?.runOnce(NOW);

    const mine = (await tool(mounted, "reporter_list").execute({}, caller(ROOM))) as {
      entries: ListedEntry[];
    };
    const theirs = (await tool(mounted, "reporter_list").execute({}, caller(OTHER))) as {
      entries: ListedEntry[];
    };

    // Both of this room's windows were delivered by the pass that wrote them.
    expect(mine.entries).toHaveLength(2);
    for (const entry of mine.entries) {
      expect(entry.deliveredAt).toBe(NOW);
      expect(entry.deliveryAttempts).toBe(0);
      expect(entry.deliveryError).toBe("");
      expect(entry.path).toContain(`/${ROOM}/`);
      expect(entry.path).not.toContain(OTHER);
    }
    // The other room's answer is its own rows, with its own delivery state.
    for (const entry of theirs.entries) {
      expect(entry.deliveredAt).toBe(NOW);
      expect(entry.path).toContain(`/${OTHER}/`);
      expect(entry.path).not.toContain(ROOM);
    }
    expect(JSON.stringify(mine)).not.toContain(OTHER);
  });

  it("carries the three delivery fields in file mode too, with nothing delivered", async () => {
    const send = fakeLarkSend();
    mounted = await mount({
      config: { catchUpMs: 7 * DAY },
      observe: fakeObserve(seeded()),
      routes: bound(),
      send,
    });
    await mounted.service()?.runOnce(NOW);

    const mine = (await tool(mounted, "reporter_list").execute({}, caller(ROOM))) as {
      entries: ListedEntry[];
    };

    expect(mine.entries).toHaveLength(2);
    for (const entry of mine.entries) {
      expect(entry.deliveredAt).toBeUndefined();
      expect(entry.deliveryAttempts).toBe(0);
      expect(entry.deliveryError).toBe("");
    }
    // File mode never touches the surface, so the rows stay undelivered.
    expect(send.calls).toEqual([]);
  });

  it("carries the recorded failure on the rows of a room whose sends fail", async () => {
    const send = fakeLarkSend();
    send.failWith(new Error("the room is gone"));
    mounted = await deliveringRooms(send, { maxDeliveryAttempts: 1 });
    await mounted.service()?.runOnce(NOW);

    const mine = (await tool(mounted, "reporter_list").execute({}, caller(ROOM))) as {
      entries: ListedEntry[];
    };
    const theirs = (await tool(mounted, "reporter_list").execute({}, caller(OTHER))) as {
      entries: ListedEntry[];
    };

    for (const entry of mine.entries) {
      expect(entry.deliveredAt).toBeUndefined();
      expect(entry.deliveryAttempts).toBe(1);
      expect(entry.deliveryError).toContain("the room is gone");
    }
    // The failure is this room's own record, not a deployment-wide one smeared
    // across rooms: both rooms show their own attempt and their own error.
    for (const entry of theirs.entries) {
      expect(entry.deliveryAttempts).toBe(1);
      expect(entry.deliveryError).toContain("the room is gone");
      expect(entry.path).not.toContain(ROOM);
    }
  });

  it("answers reporter_status with a per-room delivery summary of exactly three keys", async () => {
    const send = fakeLarkSend();
    mounted = await deliveringRooms(send);
    await mounted.service()?.runOnce(NOW);

    const mine = (await tool(mounted, "reporter_status").execute(
      {},
      caller(ROOM),
    )) as unknown as StatusAnswer;
    const theirs = (await tool(mounted, "reporter_status").execute(
      {},
      caller(OTHER),
    )) as unknown as StatusAnswer;

    expect(Object.keys(mine.delivery).sort()).toEqual(["delivered", "pending", "stuck"]);
    expect(mine.delivery).toEqual({ delivered: 2, pending: 0, stuck: 0 });
    expect(theirs.delivery).toEqual({ delivered: 2, pending: 0, stuck: 0 });
    expect(JSON.stringify(mine)).not.toContain(OTHER);

    // The summary is counted inside the calling room alone: the same rows made
    // stuck for the other room leave this room's counters where they were.
    seedDatabase(
      mounted.dbPath,
      `UPDATE reports SET delivered_at = NULL, delivery_attempts = 3, delivery_error = 'stuck elsewhere'` +
        ` WHERE chat_id = '${OTHER}'`,
    );
    const stillMine = (await tool(mounted, "reporter_status").execute(
      {},
      caller(ROOM),
    )) as unknown as StatusAnswer;
    const nowTheirs = (await tool(mounted, "reporter_status").execute(
      {},
      caller(OTHER),
    )) as unknown as StatusAnswer;

    expect(stillMine.delivery).toEqual({ delivered: 2, pending: 0, stuck: 0 });
    expect(nowTheirs.delivery).toEqual({ delivered: 0, pending: 0, stuck: 2 });
  });

  it("counts a failed window as pending while its budget is not spent", async () => {
    const send = fakeLarkSend();
    send.failWith(new Error("the room is gone"));
    mounted = await deliveringRooms(send, { maxDeliveryAttempts: 3 });
    await mounted.service()?.runOnce(NOW);

    const mine = (await tool(mounted, "reporter_status").execute(
      {},
      caller(ROOM),
    )) as unknown as StatusAnswer;

    // Two windows failed once each, with two attempts still available: both are
    // retryable, so both are pending and neither is stuck.
    expect(send.calls).toHaveLength(4);
    expect(mine.delivery).toEqual({ delivered: 0, pending: 2, stuck: 0 });
  });

  it("counts a failed window as stuck once its budget is spent, and stops trying it", async () => {
    const send = fakeLarkSend();
    send.failWith(new Error("the room is gone"));
    mounted = await deliveringRooms(send, { maxDeliveryAttempts: 1 });
    await mounted.service()?.runOnce(NOW);

    const stuck = (await tool(mounted, "reporter_status").execute(
      {},
      caller(ROOM),
    )) as unknown as StatusAnswer;
    expect(stuck.delivery).toEqual({ delivered: 0, pending: 0, stuck: 2 });

    // A later pass does not call the surface for a window whose budget is spent.
    await mounted.service()?.runOnce(NOW + HOUR);
    expect(send.calls).toHaveLength(4);
    const still = (await tool(mounted, "reporter_status").execute(
      {},
      caller(ROOM),
    )) as unknown as StatusAnswer;
    expect(still.delivery).toEqual({ delivered: 0, pending: 0, stuck: 2 });
  });

  it("counts a window with no file and no delivery attempt in none of the three counters", async () => {
    // Decided and pinned here: `pending` is a **written** window that is not
    // delivered and whose budget is not spent. A skipped window has no file and
    // no text, so no send is ever owed for it, now or later — it is counted as
    // neither delivered, pending nor stuck, and it spends no attempt.
    const send = fakeLarkSend();
    mounted = await mount({
      config: { delivery: "room", lookbackMs: 14 * DAY, catchUpMs: HOUR },
      observe: fakeObserve(rowsFor(ROOM, "ALPHA")),
      routes: bound(),
      send,
    });
    await mounted.service()?.runOnce(NOW);

    // The daily window that ended five minutes ago is written and delivered; the
    // weekly one that ended on Monday is past the catch-up bound and skipped.
    const status = (await tool(mounted, "reporter_status").execute(
      {},
      caller(ROOM),
    )) as unknown as StatusAnswer;
    expect(status.reports).toBe(2);
    expect(status.delivery).toEqual({ delivered: 1, pending: 0, stuck: 0 });
    expect(send.calls).toHaveLength(1);

    const listed = (await tool(mounted, "reporter_list").execute({}, caller(ROOM))) as {
      entries: ListedEntry[];
    };
    const skipped = listed.entries.find((entry) => entry.outcome === "skipped");
    expect(skipped?.path).toBe("");
    expect(skipped?.deliveredAt).toBeUndefined();
    expect(skipped?.deliveryAttempts).toBe(0);
    expect(skipped?.deliveryError).toBe("");
  });
});

describe("the in-process service", () => {
  it("forces a pass with runOnce, without waiting for the interval", async () => {
    const observe = fakeObserve(seeded());
    mounted = await mount({ config: { catchUpMs: 7 * DAY }, observe, routes: bound() });

    // The interval is registered but has not fired: the pass waits one interval.
    expect(mounted.timer.calls).toHaveLength(1);
    expect(observe.roomsCalls).toEqual([]);

    const run = await mounted.service()?.runOnce(NOW);

    expect(run?.rooms).toBe(2);
    expect(run?.written).toBe(4);
    expect(run?.failed).toBe(0);
    expect(observe.roomsCalls).toHaveLength(1);
    expect(mounted.service()?.list().count).toBe(4);
  });

  it("answers unscoped: the deployment, every room, and one named room", async () => {
    mounted = await twoRooms();
    await mounted.service()?.runOnce(NOW);
    const service = mounted.service();
    if (service === undefined) throw new Error("larkReporter is not provided");

    const status = service.status();
    expect(status.enabled).toBe(true);
    expect(status.dbPath).toBe(mounted.dbPath);
    expect(status.reportsDir).toBe(mounted.reportsDir);
    expect(status.intervalMs).toBe(300_000);
    expect(status.dailyAt).toBe("09:00");
    expect(status.weeklyOn).toBe(1);
    expect(status.rooms).toBe(2);
    expect(status.reports).toBe(4);

    const every = service.list();
    expect(every.count).toBe(4);
    expect(new Set(every.entries.map((entry) => entry.path.split("/").slice(-2)[0]))).toEqual(
      new Set([ROOM, OTHER]),
    );

    const mine = service.show(ROOM);
    expect(mine?.text).toContain("ALPHA-Q");
    for (const line of (mine?.text ?? "").split("\n")) expect(line).not.toContain("BETA");
    expect(service.show(ROOM, "daily")?.kind).toBe("daily");
    expect(service.show(ROOM, "weekly")?.kind).toBe("weekly");
    expect(service.show("oc_nobody")).toBeUndefined();

    expect(service.list(1).count).toBe(1);
  });

  it("never answers with a stored path that is not the named room s own file", async () => {
    mounted = await twoRooms();
    await mounted.service()?.runOnce(NOW);
    const service = mounted.service();
    if (service === undefined) throw new Error("larkReporter is not provided");

    // A row the current write path cannot produce but an older index can hold:
    // the room id crosses into the other room's directory and the path it names
    // is that room's report, so answering with it would be cross-room content.
    seedDatabase(
      mounted.dbPath,
      "INSERT INTO reports (chat_id, kind, window_start, window_end, fired_at, late_ms, rows_used, chars, path, outcome)" +
        ` VALUES ('${EVIL}', 'daily', 0, ${WINDOW_END}, ${NOW}, 0, 1, 1, ` +
        `'${reportPath(mounted.reportsDir, OTHER, "daily", WINDOW_END)}', 'written')`,
    );

    expect(service.show(EVIL)).toBeUndefined();
    await expect(tool(mounted, "reporter_show").execute({}, caller(EVIL))).rejects.toThrow(
      /no written/,
    );
    // The file is still the other room's own, and still readable as that room.
    expect(service.show(OTHER)?.text).toContain("BETA-Q");
  });

  it("never answers with a report file that has been linked to another room s", async () => {
    mounted = await twoRooms();
    await mounted.service()?.runOnce(NOW);
    const service = mounted.service();
    if (service === undefined) throw new Error("larkReporter is not provided");

    // The report this room's index row names, replaced by a link to the other
    // room's file after the pass wrote it.
    const mine = reportPath(mounted.reportsDir, ROOM, "daily", WINDOW_END);
    unlinkSync(mine);
    symlinkSync(reportPath(mounted.reportsDir, OTHER, "daily", WINDOW_END), mine, "file");

    expect(service.show(ROOM, "daily")).toBeUndefined();
    // Nothing this room is answered with carries the other room's text...
    expect(service.show(ROOM)?.text ?? "").not.toContain("BETA");
    // ...the pointed-at room is still read as itself...
    expect(service.show(OTHER)?.text).toContain("BETA-Q");
    // ...and the model-facing tool refuses rather than reading through the link.
    await expect(
      tool(mounted, "reporter_show").execute({ kind: "daily" }, caller(ROOM)),
    ).rejects.toThrow(/no written/);
  });

  it("never answers from a room directory that resolves outside the reports root", async () => {
    mounted = await twoRooms();
    await mounted.service()?.runOnce(NOW);
    const service = mounted.service();
    if (service === undefined) throw new Error("larkReporter is not provided");

    // The room's own directory replaced by a link out of the root, with a file
    // at the stored path: resolving the file alone would read outside the root.
    const outside = tempDir();
    const name = `daily-${localDate(WINDOW_END)}.md`;
    writeFileSync(join(outside, name), "OUTSIDE-the-reports-root");
    rmSync(join(mounted.reportsDir, ROOM), { recursive: true, force: true });
    symlinkSync(outside, join(mounted.reportsDir, ROOM), "dir");

    expect(service.show(ROOM, "daily")).toBeUndefined();
    await expect(
      tool(mounted, "reporter_show").execute({ kind: "daily" }, caller(ROOM)),
    ).rejects.toThrow(/no written/);
    // The room that was not moved is still read as itself.
    expect(service.show(OTHER)?.text).toContain("BETA-Q");
  });

  it("never answers through a room directory that links to a sibling room", async () => {
    mounted = await twoRooms();
    await mounted.service()?.runOnce(NOW);
    const service = mounted.service();
    if (service === undefined) throw new Error("larkReporter is not provided");

    // The shape a pre-fix write through a room-directory link left behind: a
    // safe room id, the joined path in the index, and the directory since
    // replaced by a link to the sibling room — which stays inside the root.
    rmSync(join(mounted.reportsDir, ROOM), { recursive: true, force: true });
    symlinkSync(join(mounted.reportsDir, OTHER), join(mounted.reportsDir, ROOM), "dir");

    expect(service.show(ROOM, "daily")).toBeUndefined();
    await expect(
      tool(mounted, "reporter_show").execute({ kind: "daily" }, caller(ROOM)),
    ).rejects.toThrow(/no written/);
    expect(service.show(OTHER)?.text).toContain("BETA-Q");
  });
});
