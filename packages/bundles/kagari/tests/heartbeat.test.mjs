import assert from "node:assert/strict";
import test from "node:test";
import {
  apply,
  buildHeartbeat,
  foldHeartbeat,
  heartbeatDue,
  mergeFacts,
  settlementOf,
} from "../presets/kagari/plugins/heartbeat/index.js";
import {
  ChildWatchStore,
  __setSharedWatches,
  sharedWatches,
} from "../presets/kagari/plugins/lib/watch.js";
import { tempPath } from "./tmp-path.mjs";

__setSharedWatches(new ChildWatchStore(tempPath("kagari-watches-heartbeat.json")));

const config = {
  firstIntervalMs: 600_000,
  intervalMs: 1_800_000,
  quietMs: 600_000,
  wakeBudget: 5,
};

test("folds the facts used by a heartbeat notice", () => {
  const folded = foldHeartbeat([
    { type: "turn/start", time: 1000, data: { turn: 1 } },
    { type: "tool/call", time: 2000, data: { name: "bash" } },
    {
      type: "assistant/message",
      time: 3000,
      data: {
        message: { content: [{ type: "text", text: "working on it" }] },
        usage: { inputTokens: 10, outputTokens: 4 },
      },
    },
    { type: "tool/call", time: 4000, data: { name: "read" } },
  ]);
  assert.equal(folded.lastTime, 4000);
  assert.equal(folded.lastTool, "read");
  assert.equal(folded.lastAssistant, "working on it");
  assert.deepEqual(folded.usage, { inputTokens: 10, outputTokens: 4 });
});

test("folds AgentPort activity records into the activity clock", () => {
  const folded = foldHeartbeat([
    { type: "turn/start", time: 1000, data: { turn: 1 } },
    { type: "tool/call", time: 2000, data: { name: "bash" } },
    // Emitted while Codex reasons or streams; it must move the activity clock.
    { type: "plugin:agentport/activity", time: 9000, data: { at: 9000, kind: "thinking" } },
  ]);
  assert.equal(folded.lastTime, 9000);
});

test("folds the abort cause of a child turn into the notice", () => {
  const folded = foldHeartbeat([
    {
      type: "turn/end",
      time: 10,
      data: { turn: 1, reason: { kind: "aborted", reason: { kind: "parent" } } },
    },
  ]);
  assert.equal(folded.abortCause, "parent");
  const notice = buildHeartbeat({ childId: "child-1", startedAt: 0 }, folded, 60_000, "notice-1");
  assert.match(notice.content[0].text, /last abort cause: parent/);

  const hook = foldHeartbeat([
    {
      type: "turn/end",
      time: 10,
      data: { turn: 1, reason: { kind: "aborted", reason: { kind: "hook", reason: "budget" } } },
    },
  ]);
  assert.equal(hook.abortCause, "hook: budget");

  assert.equal(mergeFacts({ abortCause: "user" }, {}).abortCause, "user");
  assert.equal(mergeFacts({}, { abortCause: "disposed" }).abortCause, "disposed");
  assert.equal(
    mergeFacts({ abortCause: "user" }, { lastEndKind: "completed" }).abortCause,
    undefined,
    "a later completed turn clears the stale abort cause",
  );
  assert.equal(
    mergeFacts({ abortCause: "user" }, { lastEndKind: "aborted", abortCause: "parent" }).abortCause,
    "parent",
  );
});

test("heartbeat due follows interval, previous beat, and quiet window", () => {
  const record = { startedAt: 0, lastBeatAt: 0 };
  assert.equal(heartbeatDue(record, config.firstIntervalMs, config, undefined), true);
  assert.equal(heartbeatDue(record, config.firstIntervalMs - 1, config, undefined), false);
  assert.equal(
    heartbeatDue(
      { startedAt: 0, lastBeatAt: config.intervalMs - 1 },
      config.intervalMs,
      config,
      undefined,
    ),
    false,
  );
  assert.equal(
    heartbeatDue(
      record,
      config.firstIntervalMs,
      config,
      config.firstIntervalMs - config.quietMs + 1,
    ),
    false,
  );
  assert.equal(
    heartbeatDue(
      record,
      config.firstIntervalMs,
      config,
      config.firstIntervalMs - config.quietMs - 1,
    ),
    true,
  );
});

test("builds a facts-only notice with elapsed time and usage", () => {
  const notice = buildHeartbeat(
    { childId: "child-1", startedAt: 0 },
    {
      lastTime: 3_500_000,
      lastTool: "bash",
      lastAssistant: "still running",
      usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 },
    },
    3_600_000,
    "notice-1",
  );
  assert.equal(notice.role, "user");
  assert.equal(notice.id, "notice-1");
  assert.equal(notice.source.kind, "plugin:kagari-watchdog:progress");
  const text = notice.content[0].text;
  assert.match(text, /running for 60m/);
  assert.match(text, /last tool: bash/);
  assert.match(text, /still running/);
  assert.match(text, /input=7 output=2 total=9/);
});

let storeSeq = 0;

function harness({ events = [], hasParent = true, parentStatus = "idle" } = {}) {
  // Each harness owns an empty watch registry so one test cannot beat for a
  // child another test opened.
  storeSeq += 1;
  __setSharedWatches(new ChildWatchStore(tempPath(`kagari-watches-heartbeat-${storeSeq}.json`)));
  const delivered = [];
  const parent = {
    id: "parent-1",
    status: parentStatus,
    followup: (message) => delivered.push(["followup", message]),
    steer: (message) => delivered.push(["steer", message]),
    inject: (message) => delivered.push(["inject", message]),
  };
  const ctx = {
    on() {
      return () => {};
    },
    effect(run) {
      run();
      return () => {};
    },
    agents: { get: (id) => (hasParent && id === "parent-1" ? parent : undefined) },
    sessionPersistence: {
      open: async () => ({
        inheritedEventCount: 0,
        read: async (offset = 0) => ({ events: events.slice(offset) }),
        close: async () => {},
      }),
    },
  };
  const api = apply(ctx, {
    firstIntervalMs: 0,
    intervalMs: 0,
    quietMs: 0,
    checkMs: 1e9,
    wakeBudget: 5,
  });
  return { api, delivered };
}

test("merges observation windows into accumulated facts", () => {
  const merged = mergeFacts(
    { lastTime: 10, lastTool: "read", lastAssistant: "first", usage: { inputTokens: 3 } },
    {
      lastTime: 20,
      lastTool: "bash",
      lastAssistant: "",
      usage: { inputTokens: 4, outputTokens: 1 },
    },
  );
  assert.equal(merged.lastTime, 20);
  assert.equal(merged.lastTool, "bash");
  assert.equal(merged.lastAssistant, "first", "an empty window keeps the previous line");
  assert.deepEqual(merged.usage, { inputTokens: 7, outputTokens: 1 });
});

test("detects only settlements inside the observation window", () => {
  const events = [
    { type: "turn/end", time: 10, data: { turn: 1 } },
    { type: "turn/end", time: 30, data: { turn: 2 } },
  ];
  assert.deepEqual(settlementOf(events, 20), { settledAt: 30, turn: 2, stopReason: "unknown" });
  assert.equal(settlementOf(events, 40), undefined);
});

test("beats for a watched AgentPort child without an in-process agent", async () => {
  const now = Date.now();
  const events = [
    { type: "turn/start", time: now - 60_000, data: { turn: 1 } },
    { type: "tool/call", time: now - 1_000, data: { name: "bash" } },
  ];
  const h = harness({ events });
  const watches = sharedWatches();
  watches.open({
    parentId: "parent-1",
    childId: "hb-external-1",
    startedAt: now - 70_000,
    provider: "agentport:omp",
  });

  await h.api.check();

  assert.equal(h.delivered.length, 1);
  const [kind, message] = h.delivered[0];
  assert.equal(kind, "followup", "an idle parent is woken");
  assert.match(message.content[0].text, /kagari heartbeat: session hb-external-1/);
  assert.equal(message.source.kind, "plugin:kagari-watchdog:progress");
  const record = watches.get("hb-external-1");
  assert.equal(record.beats, 1);
  assert.equal(record.beatOffset, 2);
});

test("stops beating once the child log carries a settlement", async () => {
  const now = Date.now();
  const events = [
    { type: "turn/start", time: now - 60_000, data: { turn: 1 } },
    { type: "turn/end", time: now - 30_000, data: { turn: 1, reason: { kind: "completed" } } },
  ];
  const h = harness({ events });
  const watches = sharedWatches();
  watches.open({ parentId: "parent-1", childId: "hb-settled-1", startedAt: now - 70_000 });

  await h.api.check();

  assert.deepEqual(h.delivered, []);
  const record = watches.get("hb-settled-1");
  assert.equal(record.settledAt, now - 30_000);
});

test("keeps the beat for a parent that is not materialized", async () => {
  const now = Date.now();
  const h = harness({
    hasParent: false,
    events: [{ type: "tool/call", time: now - 1000, data: { name: "bash" } }],
  });
  const watches = sharedWatches();
  watches.open({ parentId: "parent-1", childId: "hb-no-parent", startedAt: now - 70_000 });

  await h.api.check();

  assert.deepEqual(h.delivered, []);
  const record = watches.get("hb-no-parent");
  assert.equal(record.beats, 0, "an undelivered beat is retried on the next tick");
  assert.ok(record.facts.lastTool === "bash");
});
