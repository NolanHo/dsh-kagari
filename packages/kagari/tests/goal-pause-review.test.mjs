import assert from "node:assert/strict";
import test from "node:test";

import { apply } from "../presets/kagari/plugins/goal-pause-review/index.js";

const agent = {
  id: "agent-1",
  session: { header: { id: "session-1" }, snapshotEvents: () => [] },
};

function harness({ allow = false, reason = "independent work remains", result } = {}) {
  let handler;
  let start;
  const ctx = {
    on(name, callback) {
      if (name === "tools/pre-execute") handler = callback;
      return () => {};
    },
    effect(run) {
      run();
      return () => {};
    },
    get(name) {
      return name === "goals" ? { get: () => ({ objective: "finish D1" }) } : undefined;
    },
    subagents: {
      getProvider: () => ({ capabilities: { outputSchema: true, depthLimit: true } }),
      async startActivation(spec) {
        start = spec;
        return {
          result: Promise.resolve(
            result ?? {
              output: [{ type: "text", text: JSON.stringify({ allow, reason }) }],
            },
          ),
          async dispose() {},
        };
      },
    },
  };
  apply(ctx);
  return {
    handler,
    start: () => start,
    exec: {
      name: "goal",
      arguments: { action: "pause" },
      agent,
      signal: new AbortController().signal,
    },
    next: async () => ({ kind: "accept" }),
  };
}

test("rejects an unjustified goal pause with the reviewer reason", async () => {
  const h = harness();
  const decision = await h.handler(h.exec, h.next);
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /independent work remains/);
  assert.equal(h.start().provider, "fork");
  assert.equal(h.start().parent, agent);
  assert.equal(h.start().maxDepth, 1);
});

test("allows a pause the fork reviewer approves", async () => {
  const h = harness({ allow: true, reason: "missing owner decision" });
  const decision = await h.handler(h.exec, h.next);
  assert.equal(decision.kind, "accept");
});

test("does not gate non-pause actions or reviewer subagents", async () => {
  const h = harness();
  const complete = await h.handler({ ...h.exec, arguments: { action: "complete" } }, h.next);
  assert.equal(complete.kind, "accept");
  const child = {
    ...agent,
    session: {
      ...agent.session,
      header: { id: "child", parentSession: "session-1", origin: "subagent" },
    },
  };
  const childDecision = await h.handler({ ...h.exec, agent: child }, h.next);
  assert.equal(childDecision.kind, "accept");
});

test("rejects when the reviewer has no valid decision", async () => {
  const h = harness({ result: { output: [{ type: "text", text: "no json" }] } });
  const decision = await h.handler(h.exec, h.next);
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /no valid decision/);
});
