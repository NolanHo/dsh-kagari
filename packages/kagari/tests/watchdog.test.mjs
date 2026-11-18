import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../presets/kagari/plugins/watchdog/subagent.js";

function harness() {
  const handlers = new Map();
  const delivered = [];
  const parent = {
    id: "parent",
    status: "idle",
    followup: (message) => delivered.push(["followup", message]),
    inject: (message) => delivered.push(["inject", message]),
  };
  const child = { id: "child", status: "running" };
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    effect(run) {
      run();
      return () => {};
    },
    agents: {
      get(id) {
        if (id === "parent") return parent;
        if (id === "child") return child;
        return undefined;
      },
    },
    subagents: {
      listDescendants: async () => [
        {
          kind: "child",
          id: "child",
          parentId: "parent",
          depth: 1,
          activity: "running",
          label: "worker",
        },
      ],
    },
  };
  const api = apply(ctx, { graceMs: 0, tickMs: 1e9 });
  return { api, handlers, delivered, parent, child, ctx };
}

test("reminds an idle parent after the turn-end grace period", async () => {
  const h = harness();
  h.handlers.get("agent/status")({ agent: h.parent, status: "idle" });

  await h.api.check();

  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0][0], "followup");
  const text = h.delivered[0][1].content[0].text;
  assert.match(text, /parent turn ended/);
  assert.match(text, /subagent_read/);
  assert.match(text, /"child"/);

  await h.api.check();
  assert.equal(h.delivered.length, 1, "one reminder per idle epoch");
});

test("running the parent cancels the idle epoch", async () => {
  const h = harness();
  h.handlers.get("agent/status")({ agent: h.parent, status: "idle" });
  h.handlers.get("agent/status")({ agent: h.parent, status: "running" });
  await h.api.check();
  assert.equal(h.delivered.length, 0);
});

test("a settled child does not remind", async () => {
  const h = harness();
  h.child.status = "idle";
  h.ctx.subagents.listDescendants = async () => [
    { kind: "child", id: "child", parentId: "parent", depth: 1, activity: "inactive" },
  ];
  h.handlers.get("agent/status")({ agent: h.parent, status: "idle" });
  await h.api.check();
  assert.equal(h.delivered.length, 0);
});
