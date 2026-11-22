import assert from "node:assert/strict";
import test from "node:test";
import { apply, buildGuardNotice, isRunning } from "../presets/kagari/plugins/turn-guard/index.js";

const parent = { id: "parent-1" };

/**
 * Context stub with one turn-stopping listener, a child catalog, and an
 * optional live-Agent table.
 */
function harness({ children = [], live = {}, config = {} } = {}) {
  const listeners = [];
  const steered = [];
  const warnings = [];
  const agent = {
    id: parent.id,
    steer(message) {
      steered.push(message);
    },
  };
  const ctx = {
    on(name, handler) {
      if (name === "agent/turn-stopping") listeners.push(handler);
      return () => {};
    },
    effect(run) {
      run();
      return () => {};
    },
    subagents: {
      async listDescendants() {
        return children;
      },
    },
    agents: {
      get(id) {
        return live[id];
      },
    },
    logger: { warn: (message) => warnings.push(message) },
  };
  apply(ctx, config);
  return {
    agent,
    steered,
    warnings,
    async stop(turn = 1) {
      const signal = new AbortController().signal;
      for (const handler of listeners) await handler({ agent, turn, signal });
    },
  };
}

const child = (id, extra = {}) => ({ id, parentId: parent.id, depth: 1, ...extra });

test("a running direct child turns the notice on and names the tool", async () => {
  const h = harness({
    children: [child("child-1", { label: "reviewer" })],
    live: { "child-1": { status: "running" } },
  });
  await h.stop(3);
  assert.equal(h.steered.length, 1);
  const text = h.steered[0].content[0].text;
  assert.match(text, /turn guard: this turn cannot end/);
  assert.match(text, /- child-1 reviewer/);
  assert.match(text, /wait_agent\(\{ agent: \["child-1"\] \}\)/);
  assert.match(text, /interrupt_agent/);
  assert.equal(h.steered[0].source.form, "notice");
});

test("an external child with no live Agent is running when its activity says so", async () => {
  const h = harness({
    children: [child("child-2", { activity: "running", mode: "external" })],
    live: {},
  });
  await h.stop(1);
  assert.equal(h.steered.length, 1);
});

test("an idle child does not hold the turn", async () => {
  const h = harness({
    children: [child("child-1")],
    live: { "child-1": { status: "idle" } },
  });
  await h.stop(1);
  assert.equal(h.steered.length, 0);
});

test("the guard nudges once per turn and then lets the turn end", async () => {
  const h = harness({
    children: [child("child-1")],
    live: { "child-1": { status: "running" } },
  });
  await h.stop(7);
  await h.stop(7);
  assert.equal(h.steered.length, 1);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /allowing turn 7 to end/);
  // A later turn gets a fresh nudge.
  await h.stop(8);
  assert.equal(h.steered.length, 2);
});

test("a broken child query fails open", async () => {
  const ctx = {
    on(name, handler) {
      if (name === "agent/turn-stopping") {
        ctx.handler = handler;
      }
      return () => {};
    },
    effect(run) {
      run();
      return () => {};
    },
    subagents: {
      async listDescendants() {
        throw new Error("catalog unavailable");
      },
    },
    agents: { get: () => undefined },
    logger: { warn: (message) => ctx.warned.push(message) },
    warned: [],
  };
  apply(ctx, {});
  await ctx.handler({
    agent: { id: parent.id, steer: () => assert.fail("must not steer") },
    turn: 1,
  });
  assert.match(ctx.warned[0], /turn guard skipped: catalog unavailable/);
});

test("disabled guard leaves the turn alone", async () => {
  const h = harness({
    children: [child("child-1")],
    live: { "child-1": { status: "running" } },
    config: { enabled: false },
  });
  await h.stop(1);
  assert.equal(h.steered.length, 0);
});

test("isRunning answers exactly what list_agents answers", () => {
  const ctx = { agents: { get: (id) => ({ a: { status: "idle" } })[id] } };
  // A live Agent is authoritative: a stale catalog `activity` cannot hold a turn
  // for a child the roster already calls inactive. That disagreement is what the
  // model saw as "waiting, but the list is empty".
  assert.equal(isRunning(ctx, { id: "a", activity: "running" }), false);
  // An external child between turns has no live Agent, so activity decides.
  assert.equal(isRunning(ctx, { id: "b", mode: "external", activity: "running" }), true);
  assert.equal(isRunning(ctx, { id: "c", mode: "external" }), false);
  assert.equal(isRunning(ctx, { id: "d", activity: "running" }), false);
});

test("the notice caps the names it lists but keeps the count", () => {
  const running = Array.from({ length: 3 }, (_, index) => ({ id: `child-${index}` }));
  const notice = buildGuardNotice(running, 2, "notice-1");
  const text = notice.content[0].text;
  assert.match(text, /3 direct subagent\(s\) are still running \(\+1 more\)/);
  assert.match(text, /- child-0/);
  assert.match(text, /- child-1/);
  assert.doesNotMatch(text, /- child-2/);
});
