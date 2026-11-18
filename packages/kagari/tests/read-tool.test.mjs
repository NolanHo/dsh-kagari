import assert from "node:assert/strict";
import test from "node:test";
import { apply, factOfEnd, textOf } from "../presets/kagari/plugins/read/index.js";
import { forgetRead, lastReadAt } from "../presets/kagari/plugins/lib/state.js";
import { WakeLedger, __setSharedLedger } from "../presets/kagari/plugins/lib/wake-ledger.js";
import { tempPath } from "./tmp-path.mjs";

// The read path touches the shared settlement ledger; keep the deployment's
// $DSH_HOME ledger out of the test run.
__setSharedLedger(new WakeLedger(tempPath("read-default.json")));

const exec = () => ({ agent: { id: "parent" }, signal: new AbortController().signal });

function harness(overrides = {}) {
  let tool;
  let listener;
  const ctx = {
    tools: {
      register(definition) {
        tool = definition;
      },
    },
    on(_name, handler) {
      listener = handler;
      return () => {
        if (listener === handler) listener = undefined;
      };
    },
    effect(run) {
      run();
      return () => {};
    },
    agents: { get: () => undefined },
    subagents: { listChildren: async () => [{ id: "child" }] },
    sessionPersistence: {
      open: async () => ({
        read: async () => ({ events: [] }),
        close: async () => {},
      }),
    },
    ...overrides,
  };
  apply(ctx);
  return { tool: () => tool, fire: (info) => listener?.(info) };
}

test("formats text blocks and terminal facts", () => {
  assert.equal(
    textOf([
      { type: "text", text: "a" },
      { type: "tool-call", name: "x" },
      { type: "text", text: "b" },
    ]),
    "ab",
  );
  assert.deepEqual(
    factOfEnd({
      id: "child",
      stopReason: "completed",
      lastAssistantMessage: [{ type: "text", text: "closed" }],
    }),
    {
      sessionId: "child",
      outcome: "success",
      stopReason: "completed",
      output: "closed",
    },
  );
  assert.equal(factOfEnd({ id: "child", stopReason: "error" }).outcome, "failure");
  assert.equal(factOfEnd({ id: "child", stopReason: "completed" }).outcome, "failure");
  assert.equal(
    factOfEnd({
      id: "child",
      stopReason: "completed",
      lastAssistantMessage: [{ type: "text", text: "done" }],
    }).outcome,
    "success",
  );
});

test("returns a settled child from its persisted terminal turn", async () => {
  const h = harness({
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "first" }] } },
            },
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "done" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" } } },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.deepEqual(out, {
    results: [
      {
        sessionId: "child",
        outcome: "success",
        stopReason: "completed",
        output: "done",
        toolCallsSinceLastRead: 0,
        settled: true,
      },
    ],
    running: [],
    pending: [],
    stalled: false,
    timedOut: false,
  });
  assert.match(h.tool().output.render({}, out)[0].text, /child: success \(completed\)/);
});

test("returns the durable child name and a result card", async () => {
  const h = harness({
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            { type: "session/title", data: { title: "worker-a" } },
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "done" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" } } },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.equal(out.results[0].name, "worker-a");
  assert.match(h.tool().output.render({}, out)[0].text, /child \(worker-a\): success/);

  const call = h.tool().presentCall({ subagent_ids: ["child"] });
  assert.equal(call.card, "generic");
  assert.equal(call.title, "Read 1 subagent(s)");
  const card = h.tool().presentResult(
    {},
    {
      content: [{ type: "text", text: "done" }],
      isError: false,
    },
  );
  assert.equal(card.card, "generic");
  assert.equal(card.title, "Subagent results");
});

test("reports failure diagnostics from a settled log", async () => {
  const h = harness({
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "partial" }] } },
            },
            {
              type: "turn/end",
              data: { reason: { kind: "error", error: { message: "gateway down", code: "X" } } },
            },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.equal(out.results[0].outcome, "failure");
  assert.equal(out.results[0].stopReason, "error");
  assert.equal(out.results[0].output, "partial");
  assert.deepEqual(out.results[0].failure, { message: "gateway down", code: "X" });
});

test("extracts turn, usage, and wall clock from the terminal epoch", async () => {
  const h = harness({
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            { type: "turn/start", time: 1000, data: { turn: 3 } },
            {
              type: "assistant/message",
              time: 1100,
              data: {
                message: { content: [{ type: "text", text: "ok" }] },
                usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              },
            },
            {
              type: "assistant/message",
              time: 1200,
              data: {
                message: { content: [{ type: "text", text: "final" }] },
                usage: { inputTokens: 2, outputTokens: 1 },
              },
            },
            { type: "turn/end", time: 1500, data: { turn: 3, reason: { kind: "completed" } } },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.equal(out.results[0].turn, 3);
  assert.deepEqual(out.results[0].usage, {
    inputTokens: 12,
    outputTokens: 6,
    totalTokens: 15,
    contextPeak: 10,
    contextMean: 6,
    toolCalls: 0,
    wallMs: 500,
  });
  assert.equal(out.results[0].wallClockMs, 500);
  assert.equal(out.results[0].output, "final");
});

test("waits for a live child and returns the first settlement", async () => {
  const h = harness({ agents: { get: () => ({ status: "running" }) } });
  const pending = h.tool().execute({ subagent_ids: ["child"] }, exec());
  await new Promise((resolve) => setImmediate(resolve));
  h.fire({
    id: "child",
    stopReason: "completed",
    lastAssistantMessage: [{ type: "text", text: "live output" }],
  });
  const out = await pending;
  const { waitMs, ...rest } = out;
  assert.equal(typeof waitMs, "number");
  assert.deepEqual(rest, {
    results: [
      {
        sessionId: "child",
        outcome: "success",
        stopReason: "completed",
        output: "live output",
        settled: true,
      },
    ],
    running: [],
    pending: [],
    stalled: false,
    timedOut: false,
  });
});

test("peek returns at once with what a running child is doing", async () => {
  const events = [
    { type: "turn/start", seq: 1, time: 1_000, data: { turn: 1 } },
    {
      type: "tool/call",
      seq: 2,
      time: 2_000,
      data: { turn: 1, step: 1, name: "bash", arguments: '{"command":"pnpm test"}' },
    },
    {
      type: "assistant/message",
      seq: 3,
      time: 3_000,
      data: {
        message: { role: "assistant", content: [{ type: "text", text: "running the suite" }] },
      },
    },
  ];
  const h = harness({
    agents: { get: () => ({ status: "running" }) },
    sessionPersistence: {
      open: async () => ({ read: async () => ({ events }), close: async () => {} }),
    },
  });
  const started = Date.now();
  const out = await h.tool().execute({ subagent_ids: ["child"], peek: true }, exec());
  // No settlement is coming: a peek must not block on one.
  assert.ok(Date.now() - started < 2_000);
  assert.deepEqual(out.running, ["child"]);
  assert.equal(out.results.length, 0);
  assert.equal(out.timedOut, false);
  const recent = out.pending[0].recentActivity;
  assert.equal(recent.at(-1).kind, "assistant");
  assert.equal(recent.find((entry) => entry.kind === "tool").name, "bash");
  assert.match(recent.find((entry) => entry.kind === "tool").text, /pnpm test/);
});

test("peek reports the AgentPort activity kind of a running child", async () => {
  const now = Date.now();
  const activityAt = now - 4_000;
  const h = harness({
    agents: { get: () => ({ status: "running" }) },
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            { type: "turn/start", time: now - 60_000, data: { turn: 1 } },
            // Mid-turn the child log holds the activity record only; the
            // transcript lands at turn end.
            {
              type: "plugin:agentport/activity",
              time: activityAt,
              data: { at: activityAt, kind: "thinking" },
            },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const started = Date.now();
  const out = await h.tool().execute({ subagent_ids: ["child"], peek: true }, exec());
  assert.ok(Date.now() - started < 2_000, "a peek must not wait for a settlement");
  assert.equal(out.pending.length, 1);
  assert.equal(
    out.pending[0].lastActivityKind,
    "thinking",
    "peek must report the AgentPort activity kind of a running child",
  );
  // The rendered seconds are a wall-clock difference, so only its shape is
  // stable; the exact instant is asserted on the JSON.
  assert.equal(out.pending[0].lastActivityAt, activityAt);
  assert.ok(
    out.pending[0].idleMs < 60_000,
    "the activity record, not the turn start, is the idle baseline",
  );
  const text = h.tool().output.render({}, out)[0].text;
  assert.match(text, /^ {2}running: child idle \d+s \(thinking\); tool calls since last read: 0$/m);
});

test("peek uses the catalog row's live activity when the log holds no events", async (t) => {
  t.mock.timers.enable({ apies: ["Date"], now: 1_000_000 });
  // The child log is flushed only at settlement, so mid-turn it holds nothing;
  // the catalog row is the only live statement about this external child.
  const rowAt = 996_000;
  const h = harness({
    agents: { get: () => ({ status: "running" }) },
    subagents: {
      listChildren: async () => [
        {
          id: "ext-live-row",
          source: "external",
          mode: "external",
          label: "ext-live-row",
          activity: "running",
          lastActivityAt: rowAt,
          lastActivityKind: "tool",
        },
      ],
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["ext-live-row"], peek: true }, exec());
  assert.equal(out.pending.length, 1);
  assert.equal(
    out.pending[0].lastActivityKind,
    "tool",
    "the row's kind must reach the pending item when the log is empty",
  );
  assert.equal(out.pending[0].lastActivityAt, rowAt);
  assert.equal(
    out.pending[0].idleMs,
    4_000,
    "idle is derived from the row timestamp, not from an empty log",
  );
  assert.equal(out.pending[0].toolCallsSinceLastRead, 0);
  assert.equal(
    h.tool().output.render({}, out)[0].text,
    "  running: ext-live-row idle 4s (tool); tool calls since last read: 0",
  );
});

test("peek on a native child without row facts keeps the rendered line byte for byte", async (t) => {
  t.mock.timers.enable({ apies: ["Date"], now: 1_000_000 });
  const at = 995_000;
  const h = harness({
    agents: { get: () => ({ status: "running" }) },
    subagents: { listChildren: async () => [{ id: "child-native-line" }] },
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            {
              type: "tool/call",
              time: at,
              data: { name: "bash", arguments: '{"command":"pnpm test"}' },
            },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child-native-line"], peek: true }, exec());
  assert.equal(out.pending.length, 1);
  assert.equal(
    "lastActivityKind" in out.pending[0],
    false,
    "a native row carries no catalog activity kind",
  );
  assert.equal(out.pending[0].lastActivityAt, at);
  assert.equal(out.pending[0].idleMs, 5_000);
  assert.equal(out.pending[0].toolCallsSinceLastRead, 1);
  assert.equal(
    h.tool().output.render({}, out)[0].text,
    "  running: child-native-line idle 5s; tool calls since last read: 1",
    "the log-derived idle line keeps today's bytes when the row says nothing",
  );
});

test("peek leaves the idle line byte-identical when no fresh kind is known", async () => {
  const now = Date.now();
  const inheritedAt = now - 4_000;
  const h = harness({
    agents: { get: () => ({ status: "running" }) },
    sessionPersistence: {
      open: async () => ({
        inheritedEventCount: 1,
        read: async () => ({
          events: [
            // Inherited from the forked-from turn: not this child's liveness.
            {
              type: "plugin:agentport/activity",
              time: inheritedAt,
              data: { at: inheritedAt, kind: "thinking" },
            },
            { type: "turn/start", time: now - 3_000, data: { turn: 1 } },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"], peek: true }, exec());
  assert.equal(out.pending[0].lastActivityKind, undefined);
  const text = h.tool().output.render({}, out)[0].text;
  assert.match(text, /^ {2}running: child idle \d+s; tool calls since last read: 0$/m);
  assert.doesNotMatch(text, /\(thinking\)/);
});

test("the pending item schema carries the activity kind", () => {
  const schema = harness().tool().output.schema;
  assert.equal(
    schema.properties.pending.items.properties.lastActivityKind?.type,
    "string",
    "the pending item schema must accept an activity kind",
  );
});

test("marks the requested child collected when the fact reports a remote id", async () => {
  // An AgentPort terminal fact carries the remote transcript path as its
  // sessionId; the wake ledger is keyed by the child session the caller named.
  const ledger = new WakeLedger(tempPath("read-collect.json"));
  __setSharedLedger(ledger);
  ledger.recordPending({ parentId: "parent", childId: "ext-1", settledAt: Date.now(), turn: 1 });

  const h = harness({
    subagents: {
      listChildren: async () => [
        {
          id: "ext-1",
          terminal: {
            sessionId: "/remote/omp/sessions/x.jsonl",
            outcome: "success",
            stopReason: "completed",
            output: "done",
            turn: 1,
          },
        },
      ],
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["ext-1"] }, exec());
  assert.equal(out.results.length, 1);
  assert.equal(
    out.results[0].sessionId,
    "/remote/omp/sessions/x.jsonl",
    "the fact keeps its remote id",
  );
  assert.equal(ledger.pendingCount("parent"), 0, "the requested child id is what gets collected");
});

test("times out with the running ids intact", async () => {
  const h = harness({ agents: { get: () => ({ status: "running" }) } });
  const out = await h.tool().execute({ subagent_ids: ["child"], timeout_ms: 10 }, exec());
  assert.equal(out.timedOut, true);
  assert.deepEqual(out.running, ["child"]);
});

test("does not return a previous settlement while the child runs another turn", async () => {
  const h = harness({ agents: { get: () => ({ status: "running" }) } });
  h.fire({
    id: "child",
    stopReason: "completed",
    lastAssistantMessage: [{ type: "text", text: "old output" }],
  });
  const out = await h.tool().execute({ subagent_ids: ["child"], timeout_ms: 20 }, exec());
  assert.deepEqual(out.results, []);
  assert.deepEqual(out.running, ["child"]);
  assert.equal(out.timedOut, true);
});

test("waits for a non-running child that has no terminal turn", async () => {
  const h = harness();
  const out = await h.tool().execute({ subagent_ids: ["child"], timeout_ms: 20 }, exec());
  assert.equal(out.timedOut, true);
  assert.deepEqual(out.results, []);
  assert.deepEqual(out.running, ["child"]);
});

test("records the read heartbeat for returned and pending results", async () => {
  forgetRead("child-f8");
  const h = harness({
    subagents: { listChildren: async () => [{ id: "child-f8" }] },
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "done" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" } } },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child-f8"] }, exec());
  assert.equal(out.results[0].outcome, "success");
  assert.equal(typeof lastReadAt("child-f8"), "number");
  forgetRead("child-f8");

  forgetRead("child-f8-running");
  const running = harness({
    agents: { get: () => ({ status: "running" }) },
    subagents: { listChildren: async () => [{ id: "child-f8-running" }] },
  });
  const pending = await running
    .tool()
    .execute({ subagent_ids: ["child-f8-running"], timeout_ms: 20 }, exec());
  assert.equal(pending.timedOut, true);
  assert.equal(typeof lastReadAt("child-f8-running"), "number");
});

test("surfaces an unreadable session log instead of a missing turn", async () => {
  const h = harness({
    sessionPersistence: {
      open: async () => {
        throw new Error("disk gone");
      },
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.equal(out.results[0].outcome, "failure");
  assert.match(out.results[0].failure.message, /session log unreadable: disk gone/);
  assert.equal(Object.getOwnPropertySymbols(out.results[0]).length, 0);
});

test("reads an external child from the catalog terminal fact", async () => {
  const h = harness({
    subagents: {
      listChildren: async () => [
        {
          id: "ext-read",
          source: "external",
          mode: "external",
          label: "ext-name",
          status: "inactive",
          terminal: {
            childId: "ext-read",
            sessionId: "ext-read",
            outcome: "success",
            stopReason: "completed",
            output: "ext out",
          },
        },
      ],
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["ext-read"] }, exec());
  assert.equal(out.results[0].output, "ext out");
  assert.equal(out.results[0].name, "ext-name");
});

test("rejects ids that are not direct children", async () => {
  const h = harness({ subagents: { listChildren: async () => [] } });
  await assert.rejects(h.tool().execute({ subagent_ids: ["child"] }, exec()), /not a direct child/);
});

test("returns early with stalled=true when every running child stays idle", async () => {
  const stale = Date.now() - 60_000;
  const h = harness({
    agents: { get: () => ({ status: "running" }) },
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [{ type: "tool/call", time: stale, data: { name: "bash" } }],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h
    .tool()
    .execute({ subagent_ids: ["child"], stall_after_ms: 1_000, timeout_ms: 5_000 }, exec());
  assert.equal(out.stalled, true);
  assert.equal(out.timedOut, false);
  assert.equal(out.pending.length, 1);
  assert.equal(out.pending[0].sessionId, "child");
  assert.ok(out.pending[0].idleMs >= 1_000);
});

test("derives the brief audit from the durable first user message", async () => {
  const brief = [
    "GLOBAL GOAL: fix it",
    "ACCEPTANCE: npm test",
    "CONSTRAINTS: none",
    "SCOPE: src/",
    "INTERACTION: ask",
  ].join("\n");
  const h = harness({
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            { type: "user/message", data: { content: [{ type: "text", text: brief }] } },
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "done" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" } } },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.deepEqual(out.results[0].briefComplete, {
    goal: true,
    acceptance: true,
    constraints: true,
    scope: true,
    interaction: true,
  });
});

test("keeps the spawn brief when a follow-up message arrives", async () => {
  const brief = "GLOBAL GOAL: x\nACCEPTANCE: y\nCONSTRAINTS: z\nSCOPE: s\nINTERACTION: i";
  const h = harness({
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            { type: "turn/start", data: { turn: 1 } },
            { type: "user/message", data: { content: [{ type: "text", text: brief }] } },
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "ok" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" } } },
            { type: "turn/start", data: { turn: 2 } },
            { type: "user/message", data: { content: [{ type: "text", text: "follow up" }] } },
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "done" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" } } },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.deepEqual(out.results[0].briefComplete, {
    goal: true,
    acceptance: true,
    constraints: true,
    scope: true,
    interaction: true,
  });
});

test("skips inherited prefix and injected notices when auditing the brief", async () => {
  const brief = [
    "GLOBAL GOAL: child task",
    "ACCEPTANCE: npm test",
    "CONSTRAINTS: none",
    "SCOPE: src/",
    "INTERACTION: ask",
  ].join("\n");
  const h = harness({
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            // inherited ancestor turn
            { type: "turn/start", data: { turn: 0 } },
            {
              type: "user/message",
              data: { content: [{ type: "text", text: "ancestor request" }] },
            },
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "ok" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" } } },
            // child turn: notice first, then the real brief
            { type: "turn/start", data: { turn: 1 } },
            {
              type: "user/message",
              data: {
                source: { kind: "plugin:kagari-watchdog:progress", form: "notice" },
                content: [{ type: "text", text: "heartbeat" }],
              },
            },
            { type: "user/message", data: { content: [{ type: "text", text: brief }] } },
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "done" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" } } },
          ],
        }),
        close: async () => {},
        inheritedEventCount: 4,
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.deepEqual(out.results[0].briefComplete, {
    goal: true,
    acceptance: true,
    constraints: true,
    scope: true,
    interaction: true,
  });
});

test("keeps the spawn brief when a follow-up message arrives", async () => {
  const brief = "GLOBAL GOAL: x\nACCEPTANCE: y\nCONSTRAINTS: z\nSCOPE: s\nINTERACTION: i";
  const h = harness({
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            { type: "turn/start", data: { turn: 1 } },
            { type: "user/message", data: { content: [{ type: "text", text: brief }] } },
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "ok" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" } } },
            { type: "turn/start", data: { turn: 2 } },
            { type: "user/message", data: { content: [{ type: "text", text: "follow up" }] } },
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "done" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" } } },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.deepEqual(out.results[0].briefComplete, {
    goal: true,
    acceptance: true,
    constraints: true,
    scope: true,
    interaction: true,
  });
});

test("a successful read marks the pending settlement collected", async () => {
  const ledger = new WakeLedger(tempPath(`read-wake.json`));
  __setSharedLedger(ledger);
  ledger.recordPending({ parentId: "parent", childId: "child", settledAt: 42 });
  const h = harness({
    sessionPersistence: {
      open: async () => ({
        read: async () => ({
          events: [
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "done" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" } } },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.equal(out.results[0].outcome, "success");
  assert.equal(ledger.pendingCount("parent"), 0);
});

test("an unreadable log does not confirm collection", async () => {
  const ledger = new WakeLedger(tempPath(`read-unreadable.json`));
  __setSharedLedger(ledger);
  ledger.recordPending({ parentId: "parent", childId: "child", settledAt: 42 });
  const h = harness({
    sessionPersistence: {
      open: async () => {
        throw new Error("disk gone");
      },
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.equal(out.results[0].outcome, "failure");
  assert.equal(ledger.pendingCount("parent"), 1, "synthetic failure keeps the settlement pending");
});

test("read ignores inherited history when selecting the terminal turn", async () => {
  const ledger = new WakeLedger(tempPath(`read-inherited.json`));
  __setSharedLedger(ledger);
  ledger.recordPending({ parentId: "parent", childId: "child", settledAt: 42 });
  const h = harness({
    sessionPersistence: {
      open: async () => ({
        inheritedEventCount: 3,
        read: async () => ({
          events: [
            {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text: "inherited" }] } },
            },
            { type: "turn/end", data: { reason: { kind: "completed" }, turn: 41 } },
            { type: "turn/end", data: { reason: { kind: "completed" }, turn: 41 } },
          ],
        }),
        close: async () => {},
      }),
    },
  });
  const out = await h.tool().execute({ subagent_ids: ["child"], timeout_ms: 20 }, exec());
  assert.equal(out.timedOut, true, "inherited history has no own terminal yet");
  assert.deepEqual(out.results, []);
  assert.equal(ledger.pendingCount("parent"), 1, "inherited terminal cannot confirm collection");
});

test("advertises the settlement notice and the explicit-harvest role", () => {
  const description = harness().tool().description;
  assert.match(description, /Spawn pushes one settlement notice at a final state/);
  assert.match(description, /duplicate notice is suppressed/);
  assert.doesNotMatch(description, /pushes no settlement notice|collection point/);
});
