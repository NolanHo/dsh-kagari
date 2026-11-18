import assert from "node:assert/strict";
import test from "node:test";
import { foldActivity, usageBrief } from "../presets/kagari/plugins/lib/activity.js";
import { briefAudit } from "../presets/kagari/plugins/lib/brief.js";

test("folds activity, context usage, and the first user brief", () => {
  const brief = [
    "GLOBAL GOAL: ship it",
    "ACCEPTANCE: tests pass",
    "CONSTRAINTS: no API change",
    "SCOPE: src/",
    "INTERACTION: ask on ambiguity",
  ].join("\n");
  const facts = foldActivity([
    { type: "user/message", time: 10, data: { content: [{ type: "text", text: brief }] } },
    {
      type: "assistant/message",
      time: 20,
      data: { usage: { inputTokens: 1000, cacheReadTokens: 196000, outputTokens: 5000 } },
    },
  ]);
  assert.equal(facts.lastActivityAt, 20);
  assert.equal(facts.contextPeak, 197000);
  assert.equal(facts.outputTokens, 5000);
  assert.equal(usageBrief(facts), "ctx197k out5k");
  assert.deepEqual(briefAudit(facts.firstUserText), {
    goal: true,
    acceptance: true,
    constraints: true,
    scope: true,
    interaction: true,
  });
});

test("skips the inherited prefix when folding the brief", () => {
  const brief = "GLOBAL GOAL: g\nACCEPTANCE: a\nCONSTRAINTS: c\nSCOPE: s\nINTERACTION: i";
  const facts = foldActivity(
    [
      { type: "turn/start" },
      { type: "user/message", data: { content: [{ type: "text", text: "ancestor request" }] } },
      { type: "assistant/message", data: { usage: { inputTokens: 1 } } },
      { type: "turn/end" },
      { type: "turn/start" },
      { type: "user/message", data: { content: [{ type: "text", text: brief }] } },
    ],
    4,
  );
  assert.deepEqual(briefAudit(facts.firstUserText), {
    goal: true,
    acceptance: true,
    constraints: true,
    scope: true,
    interaction: true,
  });
});
