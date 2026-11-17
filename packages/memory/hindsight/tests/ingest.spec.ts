/**
 * The ingest worker against a fake Hindsight HTTP server and a scripted
 * observe store: batching by room, one retain per room into that room's own
 * bank (`docs/m4-transcript-spec.md` §4.7), marking exactly the stored rows,
 * and leaving everything else pending for the next pass.
 *
 * The bank a pass writes to is derived, never chosen: a room's rows go to
 * `room-<chatId>` and nowhere else, and a deployment pinned to
 * `isolation: 'single'` keeps the one bank it always had.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHindsightClient } from "../src/hindsight.ts";
import { runIngestPass } from "../src/ingest.ts";
import type { IngestLog, IngestPassOptions } from "../src/ingest.ts";
import { resolveConfig } from "../src/index.ts";
import type { MemoryConfig } from "../src/index.ts";
import { banksTouched, fakeObserve, mount, observedRow, startFakeHindsight } from "./harness.ts";
import type { FakeHindsight, FakeObserve, Mounted } from "./harness.ts";

let hindsight: FakeHindsight | undefined;
let mounted: Mounted | undefined;

afterEach(async () => {
  await mounted?.dispose();
  mounted = undefined;
  await hindsight?.close();
  hindsight = undefined;
  vi.useRealTimers();
});

/** A log sink that keeps every line, split by level. */
function captureLog(): {
  readonly log: IngestLog;
  readonly debug: string[];
  readonly warn: string[];
} {
  const debug: string[] = [];
  const warn: string[] = [];
  return {
    debug,
    warn,
    log: { debug: (line) => debug.push(line), warn: (line) => warn.push(line) },
  };
}

/**
 * One pass over the fake server, with the clock pinned for a stable batch id.
 * @param observe - the scripted store, or `undefined` for a deployment that collects nothing.
 * @param log - the capturing sink.
 * @param config - overrides on top of the room-isolation defaults.
 */
function passOptions(
  observe: FakeObserve | undefined,
  log: IngestLog,
  config: MemoryConfig = {},
): IngestPassOptions {
  if (hindsight === undefined) throw new Error("fake Hindsight is not running");
  return {
    observe,
    client: createHindsightClient({
      baseUrl: hindsight.url,
      recallBudget: "mid",
      requestTimeoutMs: 2000,
      retainTimeoutMs: 2000,
    }),
    // The pass resolves each row's bank from the same resolution a turn reads.
    config: resolveConfig({ baseUrl: hindsight.url, ...config }),
    batchSize: 50,
    now: () => 1_756_000_000_000,
    log,
  };
}

describe("ingest pass", () => {
  it("retains each room's batch into that room's own bank and marks exactly the stored rows", async () => {
    hindsight = await startFakeHindsight();
    const observe = fakeObserve([
      observedRow("a1", "oc_alpha", "灰度定在周四。"),
      observedRow("a2", "oc_alpha", "老王负责这次上线。"),
      observedRow("b1", "oc_beta", "周报改到周一。"),
    ]);
    const { log, warn } = captureLog();

    const run = await runIngestPass(passOptions(observe, log));

    expect(run).toEqual({ pending: 3, retained: 3, marked: 3, failedGroups: 0 });
    expect(observe.pendingCalls).toEqual([50]);
    // One request per room, each into that room's own bank and carrying that
    // room's own messages.
    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_alpha/memories",
      "/v1/default/banks/room-oc_beta/memories",
    ]);
    expect(banksTouched(hindsight)).toEqual(["room-oc_alpha", "room-oc_beta"]);
    expect(hindsight.requests.map((request) => request.body)).toEqual([
      {
        items: [
          { content: "灰度定在周四。", tags: ["chat:oc_alpha", "ts:2025-08-24T01:46:40.000Z"] },
          { content: "老王负责这次上线。", tags: ["chat:oc_alpha", "ts:2025-08-24T01:46:40.000Z"] },
        ],
      },
      {
        items: [
          { content: "周报改到周一。", tags: ["chat:oc_beta", "ts:2025-08-24T01:46:40.000Z"] },
        ],
      },
    ]);
    // The batch id is the pass's own timestamp, and every stored id reaches the store.
    expect(observe.marks).toEqual([{ ids: ["a1", "a2", "b1"], batchId: "1756000000000" }]);
    expect(observe.waiting).toEqual([]);
    expect(warn).toEqual([]);
  });

  it("writes every room into the one configured bank under single-bank isolation", async () => {
    hindsight = await startFakeHindsight();
    const observe = fakeObserve([
      observedRow("a1", "oc_alpha", "one"),
      observedRow("a2", "oc_alpha", "two"),
      observedRow("b1", "oc_beta", "three"),
    ]);
    const { log, warn } = captureLog();

    const run = await runIngestPass(
      passOptions(observe, log, { isolation: "single", bankId: "work" }),
    );

    expect(run).toEqual({ pending: 3, retained: 3, marked: 3, failedGroups: 0 });
    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/work/memories",
      "/v1/default/banks/work/memories",
    ]);
    expect(warn).toEqual([]);
  });

  it("keeps the configured bank under single-bank isolation when it is the default one", async () => {
    hindsight = await startFakeHindsight();
    const observe = fakeObserve([observedRow("a1", "oc_alpha", "one")]);
    const { log } = captureLog();

    await runIngestPass(passOptions(observe, log, { isolation: "single" }));

    // Today's behaviour, unchanged: one bank named once in the profile.
    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/assistant/memories",
    ]);
  });

  it("leaves every row pending when the retain request fails", async () => {
    hindsight = await startFakeHindsight();
    hindsight.retain(() => ({ status: 500, json: { detail: "extraction unavailable" } }));
    const observe = fakeObserve([
      observedRow("a1", "oc_alpha", "one"),
      observedRow("a2", "oc_alpha", "two"),
      observedRow("b1", "oc_beta", "three"),
    ]);
    const { log, warn, debug } = captureLog();

    const run = await runIngestPass(passOptions(observe, log));

    expect(run).toEqual({ pending: 3, retained: 0, marked: 0, failedGroups: 2 });
    expect(observe.marks).toEqual([]);
    expect(observe.waiting.map((row) => row.messageId)).toEqual(["a1", "a2", "b1"]);
    // One warning for the batch, never one per row.
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain("HTTP 500");
    expect(debug).toEqual([]);
  });

  it("marks only the rooms whose request was stored", async () => {
    hindsight = await startFakeHindsight();
    let calls = 0;
    hindsight.retain(() => {
      calls += 1;
      return calls === 1
        ? { status: 500, json: { detail: "first room failed" } }
        : { json: { success: true } };
    });
    const observe = fakeObserve([
      observedRow("a1", "oc_alpha", "one"),
      observedRow("a2", "oc_alpha", "two"),
      observedRow("b1", "oc_beta", "three"),
    ]);
    const { log, warn } = captureLog();

    const run = await runIngestPass(passOptions(observe, log));

    expect(run).toEqual({ pending: 3, retained: 1, marked: 1, failedGroups: 1 });
    expect(observe.marks).toEqual([{ ids: ["b1"], batchId: "1756000000000" }]);
    expect(observe.waiting.map((row) => row.messageId)).toEqual(["a1", "a2"]);
    expect(warn).toHaveLength(1);
    // Alpha failed, beta was stored, and the failure never rerouted anyone.
    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_alpha/memories",
      "/v1/default/banks/room-oc_beta/memories",
    ]);
  });

  it("leaves a room whose chat id is unsafe pending without addressing any bank", async () => {
    hindsight = await startFakeHindsight();
    const observe = fakeObserve([
      observedRow("a1", "oc_alpha", "one"),
      observedRow("x1", "oc_beta/../owner", "two"),
    ]);
    const { log, warn } = captureLog();

    const run = await runIngestPass(passOptions(observe, log));

    // The unsafe room's rows are not lost; they stay pending and rerun, and no
    // name is invented for them — least of all a bank another room owns.
    expect(run).toEqual({ pending: 2, retained: 1, marked: 1, failedGroups: 1 });
    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_alpha/memories",
    ]);
    expect(observe.waiting.map((row) => row.messageId)).toEqual(["x1"]);
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain("oc_beta/../owner");
  });

  it("names the id the store refused, not the first id submitted", async () => {
    hindsight = await startFakeHindsight();
    const observe = fakeObserve([
      observedRow("a1", "oc_alpha", "one"),
      observedRow("a2", "oc_alpha", "two"),
    ]);
    // The store refuses the second row while still holding it: the shape of a
    // row that was deleted and re-inserted, or of an id the store no longer
    // recognises. `marked` is then short by one and the warning must point at
    // `a2` — `retainedIds[0]` is `a1`, which did take.
    const intact = observe.markProcessed.bind(observe);
    observe.markProcessed = (ids, batchId) =>
      intact(
        ids.filter((id) => id !== "a2"),
        batchId,
      );
    const { log, warn } = captureLog();

    const run = await runIngestPass(passOptions(observe, log));

    expect(run).toEqual({ pending: 2, retained: 2, marked: 1, failedGroups: 0 });
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain('"a2"');
    expect(warn[0]).not.toContain('"a1"');
    expect(observe.waiting.map((row) => row.messageId)).toEqual(["a2"]);
  });

  it("skips silently when no observe service is provided", async () => {
    hindsight = await startFakeHindsight();
    const { log, warn, debug } = captureLog();

    const run = await runIngestPass(passOptions(undefined, log));

    expect(run).toEqual({ pending: 0, retained: 0, marked: 0, failedGroups: 0 });
    expect(hindsight.requests).toEqual([]);
    expect(warn).toEqual([]);
    expect(debug).toHaveLength(1);
    expect(debug[0]).toContain("larkObserve");
  });

  it("does nothing when the store has no pending rows", async () => {
    hindsight = await startFakeHindsight();
    const observe = fakeObserve([]);
    const { log, warn, debug } = captureLog();

    const run = await runIngestPass(passOptions(observe, log));

    expect(run).toEqual({ pending: 0, retained: 0, marked: 0, failedGroups: 0 });
    expect(hindsight.requests).toEqual([]);
    expect(warn).toEqual([]);
    expect(debug).toEqual([]);
  });
});

describe("ingest worker lifetime", () => {
  it("waits one interval before the first pass and stops at disposal", async () => {
    hindsight = await startFakeHindsight();
    vi.useFakeTimers();
    const observe = fakeObserve([]);
    mounted = await mount({ config: { baseUrl: hindsight.url, ingestIntervalMs: 1000 }, observe });

    // Nothing runs at activation: the first pass is one full interval away.
    expect(observe.pendingCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(observe.pendingCalls).toEqual([50]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(observe.pendingCalls).toEqual([50, 50]);

    await mounted.dispose();
    mounted = undefined;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(observe.pendingCalls).toEqual([50, 50]);
  });

  it("ingests the observe store into the room's own bank on the real interval", async () => {
    hindsight = await startFakeHindsight();
    const observe = fakeObserve([observedRow("a1", "oc_alpha", "灰度定在周四。")]);
    mounted = await mount({ config: { baseUrl: hindsight.url, ingestIntervalMs: 25 }, observe });

    const deadline = Date.now() + 3000;
    while (observe.marks.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(observe.marks).toHaveLength(1);
    expect(observe.marks[0]?.ids).toEqual(["a1"]);
    expect(observe.marks[0]?.batchId).toMatch(/^\d+$/);
    expect(observe.waiting).toEqual([]);
    expect(hindsight.requests.map((request) => request.path)).toEqual([
      "/v1/default/banks/room-oc_alpha/memories",
    ]);
  });
});

describe("outbound rows are collected but not extracted by default", () => {
  it("retains only the room's inbound rows, and takes the outbound ones off the queue", async () => {
    hindsight = await startFakeHindsight();
    const observe = fakeObserve([
      observedRow("om_in", "oc_team", "丙说了灰度方案"),
      { ...observedRow("om_out", "oc_team", "丁答了灰度方案"), senderIsBot: true },
    ]);
    const { log } = captureLog();

    const run = await runIngestPass(passOptions(observe, log));

    // One request, carrying the room's words and not the assistant's.
    expect(banksTouched(hindsight)).toEqual(["room-oc_team"]);
    const items = (hindsight.requests[0]?.body as { items?: { content: string }[] }).items ?? [];
    expect(items.map((item) => item.content)).toEqual(["丙说了灰度方案"]);
    // The reply is taken off the queue with a batch id that says why, so it
    // neither clogs the next pass's budget nor looks as if it was extracted.
    // The skip is recorded independently of the retain outcome, so it is
    // written first: a pass that dies before retaining must not leave the reply
    // in the queue for the next one to consider again.
    expect(observe.marks).toEqual([
      { ids: ["om_out"], batchId: "1756000000000:outbound-skipped" },
      { ids: ["om_in"], batchId: "1756000000000" },
    ]);
    expect(run).toEqual({ pending: 2, retained: 1, marked: 2, failedGroups: 0 });
    expect(observe.waiting).toEqual([]);
  });

  it("extracts both directions when the deployment asks for it", async () => {
    hindsight = await startFakeHindsight();
    const observe = fakeObserve([
      observedRow("om_in", "oc_team", "丙说了灰度方案"),
      { ...observedRow("om_out", "oc_team", "丁答了灰度方案"), senderIsBot: true },
    ]);
    const { log } = captureLog();

    const run = await runIngestPass(passOptions(observe, log, { includeOutbound: true }));

    const items = (hindsight.requests[0]?.body as { items?: { content: string }[] }).items ?? [];
    expect(items.map((item) => item.content)).toEqual(["丙说了灰度方案", "丁答了灰度方案"]);
    expect(observe.marks).toEqual([{ ids: ["om_in", "om_out"], batchId: "1756000000000" }]);
    expect(run).toEqual({ pending: 2, retained: 2, marked: 2, failedGroups: 0 });
  });

  it("tags a retained reply as outbound and leaves an inbound row untagged", async () => {
    hindsight = await startFakeHindsight();
    const observe = fakeObserve([
      observedRow("om_in", "oc_team", "丙说了灰度方案"),
      { ...observedRow("om_out", "oc_team", "丁答了灰度方案"), senderIsBot: true },
    ]);
    const { log } = captureLog();

    await runIngestPass(passOptions(observe, log, { includeOutbound: true }));

    // M4 §4.5: a deployment that hands its own words to the extractor gets them
    // tagged as outbound, so a reader of the bank can tell the reply from the
    // message it answers. The inbound row keeps exactly the tags it always had —
    // the transcript's own direction column is not restated as a tag for it.
    const items =
      (hindsight.requests[0]?.body as { items?: { content: string; tags: string[] }[] }).items ??
      [];
    expect(items.map((item) => item.content)).toEqual(["丙说了灰度方案", "丁答了灰度方案"]);
    expect(items[0]?.tags).toEqual(["chat:oc_team", "ts:2025-08-24T01:46:40.000Z"]);
    expect(items[0]?.tags).not.toContain("direction:out");
    expect(items[1]?.tags).toEqual([
      "chat:oc_team",
      "ts:2025-08-24T01:46:40.000Z",
      "direction:out",
    ]);
  });
});
