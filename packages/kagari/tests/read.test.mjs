import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../presets/kagari/plugins/read/index.js";
import { WakeLedger, __setSharedLedger } from "../presets/kagari/plugins/lib/wake-ledger.js";
import { tempPath } from "./tmp-path.mjs";

// The read path touches the shared settlement ledger; keep the deployment's
// $DSH_HOME ledger out of the test run.
__setSharedLedger(new WakeLedger(tempPath("read-activity.json")));

const exec = () => ({ agent: { id: "parent" }, signal: new AbortController().signal });

function harness(overrides = {}) {
  let tool;
  const ctx = {
    tools: {
      register(definition) {
        tool = definition;
      },
    },
    on() {
      return () => {};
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
  return { tool: () => tool };
}

/** A persistence stub that always returns the given child log. */
function logOf(events) {
  return {
    open: async () => ({
      read: async () => ({ events }),
      close: async () => {},
    }),
  };
}

test("rejects a wait longer than ten minutes", async () => {
  const h = harness();
  await assert.rejects(
    h.tool().execute({ subagent_ids: ["child"], timeout_ms: 900_000 }, exec()),
    /900000.*600000/,
  );
});

test("an AgentPort activity record resets the child's idle clock", async () => {
  const now = Date.now();
  const activityAt = now - 5_000;
  const toolAt = now - 480_000;
  const h = harness({
    agents: { get: () => ({ status: "running" }) },
    sessionPersistence: logOf([
      { type: "turn/start", time: now - 600_000, data: { turn: 1 } },
      { type: "tool/call", time: toolAt, data: { name: "bash" } },
      // The non-model-visible record AgentPort emits while Codex reasons,
      // streams, or runs tools. It is an ordinary session event, so the fold's
      // event-time clock must consume it.
      {
        type: "plugin:agentport/activity",
        time: activityAt,
        data: { at: activityAt, kind: "thinking" },
      },
    ]),
  });
  const out = await h.tool().execute({ subagent_ids: ["child"], peek: true }, exec());
  assert.equal(out.pending.length, 1);
  assert.equal(out.pending[0].lastActivityAt, activityAt);
  assert.ok(
    out.pending[0].idleMs < 60_000,
    "the activity record, not the tool call, is the baseline",
  );
});

test("without an activity record the idle clock stays at the last real event", async () => {
  const now = Date.now();
  const toolAt = now - 480_000;
  const h = harness({
    agents: { get: () => ({ status: "running" }) },
    sessionPersistence: logOf([
      { type: "turn/start", time: now - 600_000, data: { turn: 1 } },
      { type: "tool/call", time: toolAt, data: { name: "bash" } },
    ]),
  });
  const out = await h.tool().execute({ subagent_ids: ["child"], peek: true }, exec());
  assert.equal(out.pending[0].lastActivityAt, toolAt);
  assert.ok(out.pending[0].idleMs >= 480_000);
});

test("surfaces the abort cause recorded on the child's turn", async () => {
  const h = harness({
    sessionPersistence: logOf([
      {
        type: "assistant/message",
        time: 1_000,
        data: { message: { content: [{ type: "text", text: "partial work" }] } },
      },
      {
        type: "turn/end",
        time: 2_000,
        data: { turn: 1, reason: { kind: "aborted", reason: { kind: "parent" } } },
      },
    ]),
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.equal(out.results[0].stopReason, "aborted");
  assert.equal(out.results[0].outcome, "failure");
  assert.deepEqual(out.results[0].failure, { message: "aborted by parent" });
  assert.match(h.tool().output.render({}, out)[0].text, /aborted by parent/);
});

test("names a hook abort with its reason text", async () => {
  const h = harness({
    sessionPersistence: logOf([
      {
        type: "turn/end",
        time: 2_000,
        data: {
          turn: 1,
          reason: { kind: "aborted", reason: { kind: "hook", reason: "budget spent" } },
        },
      },
    ]),
  });
  const out = await h.tool().execute({ subagent_ids: ["child"] }, exec());
  assert.deepEqual(out.results[0].failure, { message: "aborted by hook: budget spent" });
});
