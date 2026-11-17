/**
 * M4-B6 — configuration and lifetime.
 *
 * The SPEC §4.1 defaults are written out once, so a drift fails here; every
 * value the runtime cannot use is refused with a message naming its field; and
 * every deployment this plugin must not serve — no index, no reports directory,
 * an index that will not open, another deployment's role — ends the same way:
 * one `error` line, one operator notice, and nothing installed behind them. A
 * refusal that left a timer or a tool behind would let a misconfigured
 * deployment look exactly like a working one. `delivery: 'room'` is not one of
 * them any more: it installs, and a process with no send surface is a per-pass
 * warning rather than a refusal to install.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Config, PLUGIN_NAME, resolveConfig } from "../src/index.ts";
import type { ReporterConfig } from "../src/index.ts";
import {
  SPEC_DEFAULTS,
  cleanupTempDirs,
  exists,
  fakeObserve,
  modeOf,
  mount,
  observedRow,
  reporterPaths,
  tempDir,
} from "./harness.ts";
import type { Mounted } from "./harness.ts";

/** A sentinel no log line, notice or index row may ever carry. */
const SENTINEL = "SENTINEL-the-room-said-something";

let mounted: Mounted | undefined;

afterEach(async () => {
  await mounted?.dispose();
  mounted = undefined;
  await cleanupTempDirs();
});

/** The SPEC §4.1 block, written out with the two paths the table leaves empty. */
const DEFAULTS = { ...SPEC_DEFAULTS, dbPath: "", reportsDir: "", model: undefined };

/** Anything without a path where a path is required. */
function noPath(overrides: ReporterConfig = {}): ReporterConfig {
  const paths = reporterPaths();
  return { ...paths, ...overrides };
}

/** A seeded deployment: both paths set, and one room with one row in it. */
function seeded(overrides: ReporterConfig = {}): ReporterConfig {
  return noPath(overrides);
}

/** The lines a refusal is read from: the error log and the operator console. */
function refusalText(target: Mounted): string {
  return [...target.logs.error, ...target.notices].join("\n");
}

describe("configuration", () => {
  it("resolves the SPEC §4.1 defaults", () => {
    expect(Config({})).toEqual(DEFAULTS);
    expect(resolveConfig({})).toEqual(DEFAULTS);
  });

  it("keeps what a deployment configured and defaults the rest", () => {
    const configured: ReporterConfig = {
      dbPath: "/tmp/index.db",
      reportsDir: "/tmp/reports",
      requireRole: "assistant",
      intervalMs: 60_000,
      dailyAt: "07:30",
      weeklyOn: 5,
      lookbackMs: 3_600_000,
      catchUpMs: 1_800_000,
      maxRowsPerReport: 5,
      summarize: true,
      model: { provider: "test-provider", model: "test-model" },
      delivery: "file",
    };

    expect(resolveConfig(configured)).toEqual({ ...DEFAULTS, ...configured });
  });

  it("accepts the two ends of the HH:MM clock and both delivery modes", () => {
    expect(resolveConfig({ dailyAt: "00:00" }).dailyAt).toBe("00:00");
    expect(resolveConfig({ dailyAt: "23:59" }).dailyAt).toBe("23:59");
    expect(resolveConfig({ weeklyOn: 0 }).weeklyOn).toBe(0);
    expect(resolveConfig({ weeklyOn: 6 }).weeklyOn).toBe(6);
    // `room` is a delivery this version can make: the value is valid here and
    // installs (see the install case below), so it is not a configuration error.
    expect(resolveConfig({ delivery: "room" }).delivery).toBe("room");
  });

  const BAD_COUNTS: (keyof ReporterConfig)[] = [
    "intervalMs",
    "lookbackMs",
    "catchUpMs",
    "maxRowsPerReport",
    "maxDeliveryAttempts",
  ];
  for (const field of BAD_COUNTS) {
    it(`rejects ${field} below 1, naming the field`, () => {
      const bad = { [field]: 0 } as ReporterConfig;
      expect(() => resolveConfig(bad)).toThrow(new RegExp(field));
      expect(() => resolveConfig(bad)).toThrow(new RegExp(PLUGIN_NAME));
      expect(() => Config(bad)).toThrow();
    });
  }

  it("rejects a malformed dailyAt, naming the field", () => {
    for (const dailyAt of ["9:00", "09:60", "0900", "24:00", "", "09:00:00", "noon"]) {
      expect(() => resolveConfig({ dailyAt })).toThrow(/dailyAt/);
      expect(() => resolveConfig({ dailyAt })).toThrow(new RegExp(PLUGIN_NAME));
    }
  });

  it("rejects a weeklyOn outside 0–6, naming the field", () => {
    for (const weeklyOn of [7, -1, 1.5]) {
      expect(() => resolveConfig({ weeklyOn })).toThrow(/weeklyOn/);
      expect(() => resolveConfig({ weeklyOn })).toThrow(new RegExp(PLUGIN_NAME));
    }
    expect(() => Config({ weeklyOn: 7 })).toThrow();
  });

  it("rejects an unknown delivery, naming the field", () => {
    const unknown = { delivery: "chat" } as unknown as ReporterConfig;
    expect(() => resolveConfig(unknown)).toThrow(/delivery/);
    expect(() => Config(unknown)).toThrow();
  });

  it("defaults the delivery budget to three and takes a configured one", () => {
    // M4-C §3.2: a window may accumulate this many failed sends before it is
    // recorded stuck. Three is the documented default...
    expect(resolveConfig({}).maxDeliveryAttempts).toBe(3);
    expect(Config({}).maxDeliveryAttempts).toBe(3);
    // ...and a deployment that names its own budget gets it.
    expect(resolveConfig({ maxDeliveryAttempts: 5 }).maxDeliveryAttempts).toBe(5);
    expect(Config({ maxDeliveryAttempts: 5 }).maxDeliveryAttempts).toBe(5);
    // A budget that is not a whole positive number cannot drive a retry loop.
    expect(() => resolveConfig({ maxDeliveryAttempts: 1.5 })).toThrow(/maxDeliveryAttempts/);
    expect(() => Config({ maxDeliveryAttempts: 1.5 })).toThrow();
  });

  it("requires a model when summarize is on, naming the field", () => {
    expect(() => resolveConfig({ summarize: true })).toThrow(/model/);
    expect(() => resolveConfig({ summarize: true })).toThrow(new RegExp(PLUGIN_NAME));
    expect(() => resolveConfig({ summarize: true, model: { provider: "p" } as never })).toThrow(
      /model/,
    );
    // And a complete pair is taken as it stands.
    expect(resolveConfig({ summarize: true, model: { provider: "p", model: "m" } }).model).toEqual({
      provider: "p",
      model: "m",
    });
  });
});

describe("refusals to install", () => {
  it("refuses a deployment with no dbPath", async () => {
    const paths = reporterPaths();
    // The harness's own defaults fill every path, so "no dbPath" has to be said
    // explicitly — otherwise the case proves nothing about the refusal.
    mounted = await mount({ config: { dbPath: "", reportsDir: paths.reportsDir } });

    expect(mounted.service()).toBeUndefined();
    expect(mounted.tools.size).toBe(0);
    expect(mounted.timer.calls).toEqual([]);
    expect(mounted.logs.error).toHaveLength(1);
    expect(mounted.logs.error[0]).toContain("dbPath");
    expect(mounted.notices).toHaveLength(1);
    expect(refusalText(mounted)).toContain(PLUGIN_NAME);
  });

  it("refuses a deployment with no reportsDir", async () => {
    const paths = reporterPaths();
    mounted = await mount({ config: { dbPath: paths.dbPath, reportsDir: "" } });

    expect(mounted.service()).toBeUndefined();
    expect(mounted.tools.size).toBe(0);
    expect(mounted.timer.calls).toEqual([]);
    expect(mounted.logs.error).toHaveLength(1);
    expect(mounted.logs.error[0]).toContain("reportsDir");
    expect(mounted.notices).toHaveLength(1);
  });

  it("refuses an index that will not open, naming the path", async () => {
    const paths = reporterPaths();
    const dbPath = `${tempDir()}/no-such-directory/index.db`;
    mounted = await mount({ config: { dbPath, reportsDir: paths.reportsDir } });

    expect(mounted.service()).toBeUndefined();
    expect(mounted.tools.size).toBe(0);
    expect(mounted.timer.calls).toEqual([]);
    expect(mounted.logs.error).toHaveLength(1);
    expect(refusalText(mounted)).toContain("no-such-directory");
    expect(mounted.notices).toHaveLength(1);
  });

  it("installs a delivery into the room, with no send surface in this process", async () => {
    // M4-C3: `room` is a delivery this version makes, so the install refuses
    // nothing. A process that provides no `larkSend` still installs — the
    // missing surface is a warning the pass logs, never a refusal to install.
    mounted = await mount({ config: seeded({ delivery: "room" }), observe: fakeObserve([]) });

    expect(mounted.service()).toBeDefined();
    expect(mounted.tools.size).toBe(3);
    expect(mounted.timer.calls).toHaveLength(1);
    expect(mounted.logs.error).toEqual([]);
    expect(mounted.notices).toHaveLength(1);
  });

  it("refuses to serve a deployment role this process does not hold", async () => {
    const previous = process.env.DSH_ROLE;
    try {
      process.env.DSH_ROLE = "dev";
      mounted = await mount({ config: seeded({ requireRole: "assistant" }) });

      expect(mounted.service()).toBeUndefined();
      expect(mounted.tools.size).toBe(0);
      expect(mounted.timer.calls).toEqual([]);
      // Both sides of the mismatch: a message naming one of them cannot say
      // which deployment and which process disagreed.
      expect(mounted.logs.error).toHaveLength(1);
      expect(mounted.logs.error[0]).toContain("assistant");
      expect(mounted.logs.error[0]).toContain("dev");
      expect(mounted.notices).toHaveLength(1);
      await mounted.dispose();
      mounted = undefined;

      // And the matching role is served: an interlock that refuses everything is
      // not an interlock.
      process.env.DSH_ROLE = "assistant";
      mounted = await mount({ config: seeded({ requireRole: "assistant" }) });
      expect(mounted.service()).toBeDefined();
      expect(mounted.timer.calls).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.DSH_ROLE;
      else process.env.DSH_ROLE = previous;
    }
  });
});

describe("lifetime", () => {
  it("installs nothing at all when it is disabled, and says nothing about it", async () => {
    // Off is off: no service, no tool, no timer — and no opinion about the paths
    // it was not given, because a disabled deployment must not fail on keys it
    // never uses.
    mounted = await mount({ config: { enabled: false } });

    expect(mounted.service()).toBeUndefined();
    expect(mounted.tools.size).toBe(0);
    expect(mounted.timer.calls).toEqual([]);
    expect(mounted.logs.error).toEqual([]);
    expect(mounted.notices).toEqual([]);
  });

  it("logs one boot line naming the index, the reports directory and the cadence — and no content", async () => {
    const paths = reporterPaths();
    mounted = await mount({
      config: { ...paths, intervalMs: 60_000 },
      observe: fakeObserve([
        observedRow({ chatId: "oc_alpha", content: SENTINEL, createTime: Date.now() - 60_000 }),
      ]),
    });

    const boot = [...mounted.notices, ...mounted.logs.lines.map((line) => line.text)];
    expect(boot).toHaveLength(1);
    const line = boot[0] ?? "";
    expect(line).toContain(PLUGIN_NAME);
    expect(line).toContain(paths.dbPath);
    expect(line).toContain(paths.reportsDir);
    // The cadence, both halves of it: how often the pass wakes, and when a
    // window ends.
    expect(line).toContain("60000");
    expect(line).toContain("09:00");
    expect(line).not.toContain(SENTINEL);
    // Nothing at any level carries what a room said.
    expect(JSON.stringify(mounted.logs.lines)).not.toContain(SENTINEL);
    expect(JSON.stringify(mounted.notices)).not.toContain(SENTINEL);
  });

  it("creates the reports directory owner-only on install", async () => {
    // No path overrides: the harness's own temp paths are the ones the plugin
    // was configured with, so this is the directory it was told to write into.
    mounted = await mount({ observe: fakeObserve([]) });

    // The directory the boot line names exists from the moment the reporter
    // does, and 0700 for the reason the files are 0600: its entries are the rooms
    // this deployment reports on.
    expect(exists(mounted.reportsDir)).toBe(true);
    expect(modeOf(mounted.reportsDir)).toBe(0o700);
    // And it is created without an extra log line: the boot line stays the only
    // one an installed deployment writes.
    expect(mounted.logs.warn).toEqual([]);
    expect([...mounted.notices, ...mounted.logs.lines.map((line) => line.text)]).toHaveLength(1);
  });

  it("releases the interval with the fiber", async () => {
    mounted = await mount({ config: seeded(), observe: fakeObserve([]) });

    expect(mounted.timer.calls).toHaveLength(1);
    expect(mounted.timer.live()).toBe(1);
    expect(mounted.timer.call().disposed).toBe(false);

    const target = mounted;
    await mounted.dispose();
    mounted = undefined;

    expect(target.timer.call().disposed).toBe(true);
    expect(target.timer.live()).toBe(0);
  });
});
