/**
 * M4-B5 — the optional digest above the structured report.
 *
 * Two levels are pinned here. The pass takes its digest call as a parameter, so
 * the success and failure paths are exercised without a model at all; and the
 * plugin path is exercised through a fake `llm` service, which is the only place
 * this package can reach a network — so the cases assert what it sends (which
 * provider, which model, whose rows) and that a provider failure costs the
 * digest and never the report.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ReportStore, runReportPass } from "../src/index.ts";
import type { ReportLog, SummarizeRequest } from "../src/index.ts";
import {
  DIGEST,
  HOUR,
  cleanupTempDirs,
  fakeLlm,
  fakeObserve,
  local,
  mount,
  observedRow,
  readIndex,
  readText,
  reportPath,
  reporterPaths,
  scheduleConfig,
} from "./harness.ts";
import type { Mounted, ReportRow } from "./harness.ts";

/** The two rooms every case seeds: a digest request may never mix them. */
const ROOM = "oc_alpha";
const OTHER = "oc_beta";

const NOW = local(2026, 9, 16, 9, 5);
const WINDOW_END = local(2026, 9, 16, 9, 0);
const WINDOW_START = local(2026, 9, 15, 9, 0);

/** The digest a case scripts; deliberately a sentence, not a token. */
const SUMMARY = "The room settled the rollout plan and nobody objected.";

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

/** A log sink that records what the pass said, level by level. */
function logSink(): { readonly warn: string[]; readonly log: ReportLog } {
  const warn: string[] = [];
  return {
    warn,
    log: {
      debug: () => undefined,
      warn: (message) => {
        warn.push(message);
      },
    },
  };
}

let mounted: Mounted | undefined;

afterEach(async () => {
  await mounted?.dispose();
  mounted = undefined;
  await cleanupTempDirs();
});

describe("the digest call the pass is given", () => {
  it("puts the digest above the structured report, over that room s own rows", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(rowsFor(ROOM, "ALPHA"));
    const store = new ReportStore({ path: paths.dbPath });
    const requests: SummarizeRequest[] = [];
    try {
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths, summarize: true, model: { provider: "p", model: "m" } }),
        now: NOW,
        log: logSink().log,
        async summarize(request) {
          requests.push(request);
          return SUMMARY;
        },
      });

      expect(run.written).toBe(1);
      expect(run.failed).toBe(0);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.chatId).toBe(ROOM);
      expect(requests[0]?.kind).toBe("daily");
      expect(requests[0]?.windowStart).toBe(WINDOW_START);
      expect(requests[0]?.windowEnd).toBe(WINDOW_END);
      expect(requests[0]?.rows.map((row) => row.content)).toEqual([
        "ALPHA-Q can we ship on Friday?",
        "ALPHA-A yes, Friday works.",
      ]);

      const text = readText(reportPath(paths.reportsDir, ROOM, "daily", WINDOW_END));
      // Above the structured part, which is still intact underneath it.
      expect(text.trimStart().startsWith(SUMMARY)).toBe(true);
      expect(text.indexOf(SUMMARY)).toBeLessThan(text.indexOf(ROOM));
      expect(text).toContain("ALPHA-Q");
      expect(text).toContain("ALPHA-A");
      expect(text).toMatch(/inbound[^\n]*1/);
      expect(text).toMatch(/outbound[^\n]*1/);
      // The structured report is what the index accounts for.
      const row = readIndex(paths.dbPath).rows[0];
      expect(Number(row.rows_used)).toBe(2);
      expect(Number(row.chars)).toBe(text.length);
    } finally {
      store.close();
    }
  });

  it("never asks one room s digest about another room s rows", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve([...rowsFor(ROOM, "ALPHA"), ...rowsFor(OTHER, "BETA")]);
    const store = new ReportStore({ path: paths.dbPath });
    const requests: SummarizeRequest[] = [];
    try {
      await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths, summarize: true, model: { provider: "p", model: "m" } }),
        now: NOW,
        log: logSink().log,
        async summarize(request) {
          requests.push(request);
          return SUMMARY;
        },
      });

      expect(requests.map((request) => request.chatId).sort()).toEqual([ROOM, OTHER].sort());
      for (const request of requests) {
        const contents = request.rows.map((row) => row.content).join("\n");
        expect(request.rows.every((row) => row.chatId === request.chatId)).toBe(true);
        expect(contents).not.toContain(request.chatId === ROOM ? "BETA" : "ALPHA");
      }
    } finally {
      store.close();
    }
  });

  it("writes the structured report and one warning when the digest call fails", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(rowsFor(ROOM, "ALPHA"));
    const store = new ReportStore({ path: paths.dbPath });
    const sink = logSink();
    try {
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths, summarize: true, model: { provider: "p", model: "m" } }),
        now: NOW,
        log: sink.log,
        summarize: () => Promise.reject(new Error("the provider answered 500")),
      });

      // The report is never lost to a provider.
      expect(run.written).toBe(1);
      expect(run.failed).toBe(0);
      const path = reportPath(paths.reportsDir, ROOM, "daily", WINDOW_END);
      const text = readText(path);
      expect(text).toContain(ROOM);
      expect(text).toContain("ALPHA-Q");
      expect(text).toContain("ALPHA-A");
      expect(text).not.toContain(SUMMARY);

      expect(sink.warn).toHaveLength(1);
      expect(sink.warn[0]).toContain(ROOM);
      expect(sink.warn[0]).toContain("the provider answered 500");
      expect(sink.warn.join("\n")).not.toContain("ALPHA");

      // And the window is recorded as written: the report exists, so re-firing
      // it would be a duplicate.
      const row = readIndex(paths.dbPath).rows[0];
      expect(row.outcome).toBe("written");
      expect(Number(row.chars)).toBe(text.length);
      expect(store.lastFiredAt(ROOM, "daily")).toBe(WINDOW_END);
    } finally {
      store.close();
    }
  });

  it("hands the digest exactly the rows the file covers, a late read included", async () => {
    const paths = reporterPaths();
    const now = WINDOW_END + 2 * HOUR;
    const observe = fakeObserve([
      ...rowsFor(ROOM, "ALPHA"),
      observedRow({
        chatId: ROOM,
        senderName: "Bob",
        content: "ALPHA-LATE after the window closed",
        createTime: WINDOW_END + 30 * 60_000,
      }),
      observedRow({
        chatId: ROOM,
        senderName: "Bob",
        content: "ALPHA-AFTER the pass had already run",
        createTime: now + HOUR,
      }),
    ]);
    const store = new ReportStore({ path: paths.dbPath });
    const requests: SummarizeRequest[] = [];
    try {
      const run = await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths, summarize: true, model: { provider: "p", model: "m" } }),
        now,
        log: logSink().log,
        async summarize(request) {
          requests.push(request);
          return SUMMARY;
        },
      });

      expect(run.written).toBe(1);
      expect(requests).toHaveLength(1);
      // The rows the structured part used, late rows and all: the file below the
      // digest shows them, so a digest scoped to the named window alone would
      // describe a conversation the text does not.
      expect(requests[0]?.rows.map((row) => row.content)).toEqual([
        "ALPHA-Q can we ship on Friday?",
        "ALPHA-A yes, Friday works.",
        "ALPHA-LATE after the window closed",
      ]);

      const text = readText(reportPath(paths.reportsDir, ROOM, "daily", WINDOW_END));
      // Never a row the file does not: every row the digest saw is in the text,
      // and the row the pass ran past is in neither.
      for (const row of requests[0]?.rows ?? []) expect(text).toContain(row.content);
      expect(text).toContain("ALPHA-LATE");
      expect(text).not.toContain("ALPHA-AFTER");
      expect(Number(readIndex(paths.dbPath).rows[0]?.rows_used)).toBe(3);
    } finally {
      store.close();
    }
  });

  it("makes no digest call at all when summarize is off", async () => {
    const paths = reporterPaths();
    const observe = fakeObserve(rowsFor(ROOM, "ALPHA"));
    const store = new ReportStore({ path: paths.dbPath });
    let asked = 0;
    try {
      await runReportPass({
        observe,
        store,
        config: scheduleConfig({ ...paths }),
        now: NOW,
        log: logSink().log,
        async summarize() {
          asked += 1;
          return SUMMARY;
        },
      });

      expect(asked).toBe(0);
      const text = readText(reportPath(paths.reportsDir, ROOM, "daily", WINDOW_END));
      expect(text).not.toContain(SUMMARY);
    } finally {
      store.close();
    }
  });
});

describe("the digest the plugin asks the configured model for", () => {
  it("streams one digest per room through ctx.llm, naming the configured model", async () => {
    const observe = fakeObserve([...rowsFor(ROOM, "ALPHA"), ...rowsFor(OTHER, "BETA")]);
    const llm = fakeLlm();
    llm.answer(DIGEST);
    mounted = await mount({
      config: { summarize: true, model: { provider: "test-provider", model: "test-model" } },
      observe,
      llm,
    });

    const service = mounted.service();
    expect(service).toBeDefined();
    const run = await service?.runOnce(NOW);

    expect(run?.written).toBe(2);
    expect(llm.calls).toHaveLength(2);
    for (const call of llm.calls) {
      expect(call.provider).toBe("test-provider");
      expect(call.model).toBe("test-model");
      expect(call.messages.length).toBeGreaterThan(0);
    }
    // One digest request per room, and neither carries the other's rows.
    const asked = llm.calls.map((call) => JSON.stringify(call.messages));
    expect(asked.filter((text) => text.includes("ALPHA"))).toHaveLength(1);
    expect(asked.filter((text) => text.includes("BETA"))).toHaveLength(1);
    for (const text of asked) expect(text.includes("ALPHA") && text.includes("BETA")).toBe(false);

    const text = readText(reportPath(mounted.reportsDir, ROOM, "daily", WINDOW_END));
    expect(text.trimStart().startsWith(DIGEST)).toBe(true);
    expect(text).toContain("ALPHA-Q");
  });

  it("keeps the structured report when the model stream fails", async () => {
    const observe = fakeObserve(rowsFor(ROOM, "ALPHA"));
    const llm = fakeLlm();
    llm.failWith(new Error("provider unreachable"));
    mounted = await mount({
      config: { summarize: true, model: { provider: "test-provider", model: "test-model" } },
      observe,
      llm,
    });

    const run = await mounted.service()?.runOnce(NOW);

    expect(run?.written).toBe(1);
    expect(run?.failed).toBe(0);
    const text = readText(reportPath(mounted.reportsDir, ROOM, "daily", WINDOW_END));
    expect(text).toContain("ALPHA-Q");
    expect(text).not.toContain(DIGEST);
    expect(mounted.logs.warn.length).toBeGreaterThanOrEqual(1);
    expect(mounted.logs.warn.join("\n")).toContain(ROOM);
  });
});
