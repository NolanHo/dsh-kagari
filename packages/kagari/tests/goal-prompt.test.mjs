import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../presets/kagari/plugins/goal-prompt/index.js";

function harness() {
  const handlers = new Map();
  const ctx = {
    on(name, handler) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    effect(run) {
      run();
      return () => {};
    },
  };
  apply(ctx);
  return { fire: (name, ...args) => handlers.get(name)?.(...args) };
}

const goalMessage = (text) => ({
  role: "user",
  id: "goal-1",
  content: [{ type: "text", text }],
  source: { kind: "goal", goalId: "goal-1", revision: 1, round: 1 },
});

test("strips the round line from an admitted goal continuation", async () => {
  const h = harness();
  const prompt =
    '<goal_round>\nObjective: "Ship it"\nRound: 1/256\n\nContinue working.\n</goal_round>';
  const out = await h.fire("agent/pre-step", {}, async () => ({
    kind: "enter",
    messages: [goalMessage(prompt)],
  }));

  assert.equal(out.kind, "enter");
  const text = out.messages[0].content[0].text;
  assert.equal(text.includes("Round:"), false, "the budget line is gone");
  assert.match(text, /Objective: "Ship it"/);
  assert.match(text, /open-ended time and free tokens, no deadline/);
  assert.match(text, /Continue working\./);
  assert.equal(out.messages[0].id, "goal-1", "the driver still matches the message id");
  assert.equal(out.messages[0].source.round, 1, "the source keeps its round for the driver");
});

test("normalizes upstream wait_subagent wording to kagari's wait_agent", async () => {
  const h = harness();
  const prompt =
    '<goal_round>\nObjective: "Ship it"\nRound: 2/1024\n\nUse job_output or wait_subagent.\n</goal_round>';
  const out = await h.fire("agent/pre-step", {}, async () => ({
    kind: "enter",
    messages: [goalMessage(prompt)],
  }));
  const text = out.messages[0].content[0].text;
  assert.equal(text.includes("wait_subagent"), false);
  assert.match(text, /\bwait_agent\b/);
});

test("leaves runtime context and other messages untouched", async () => {
  const h = harness();
  const context = {
    role: "user",
    id: "ctx-1",
    content: [{ type: "text", text: "Round: 3/3 context" }],
    source: { kind: "runtime-context" },
  };
  const out = await h.fire("agent/pre-step", {}, async () => ({
    kind: "enter",
    messages: [context],
  }));
  assert.deepEqual(out.messages, [context]);
});

test("leaves a goal message without the round line untouched", async () => {
  const h = harness();
  const message = goalMessage('<goal_round>\nObjective: "x"\n</goal_round>');
  const out = await h.fire("agent/pre-step", {}, async () => ({
    kind: "enter",
    messages: [message],
  }));
  assert.deepEqual(out.messages, [message]);
});

test("strips the round line when the cap renders as unlimited", async () => {
  const h = harness();
  const prompt =
    '<goal_round>\nObjective: "Ship it"\nRound: 12/unlimited\n\nContinue working.\n</goal_round>';
  const out = await h.fire("agent/pre-step", {}, async () => ({
    kind: "enter",
    messages: [goalMessage(prompt)],
  }));
  const text = out.messages[0].content[0].text;
  assert.equal(text.includes("Round:"), false);
  assert.match(text, /Continue working\./);
});

test("passes a rejected step through unchanged", async () => {
  const h = harness();
  assert.deepEqual(await h.fire("agent/pre-step", {}, async () => ({ kind: "reject" })), {
    kind: "reject",
  });
});
