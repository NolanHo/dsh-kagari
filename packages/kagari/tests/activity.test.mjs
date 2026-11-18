import assert from "node:assert/strict";
import test from "node:test";
import {
  foldActivity,
  newestAgentPortActivity,
  usageBrief,
} from "../presets/kagari/plugins/lib/activity.js";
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

test("reports the newest AgentPort activity kind", () => {
  // AgentPort appends these records while a turn is open, so mid-turn they are
  // the only durable statement of what the child is doing.
  const facts = foldActivity([
    { type: "turn/start", time: 1_000, data: { turn: 1 } },
    { type: "plugin:agentport/activity", time: 2_000, data: { at: 2_000, kind: "thinking" } },
    { type: "plugin:agentport/activity", time: 3_000, data: { at: 3_000, kind: "tool" } },
  ]);
  assert.equal(facts.lastActivityKind, "tool", "foldActivity must report the newest activity kind");
  assert.equal(facts.lastActivityAt, 3_000, "the existing fields are unchanged");
});

test("ignores AgentPort activity records in the inherited prefix", () => {
  const facts = foldActivity(
    [
      // Belongs to the turn this child was forked from, not to its own work.
      // It is also the newest event here, so the idle clock proves the fold
      // keeps folding the prefix instead of silently stopping at it.
      { type: "plugin:agentport/activity", time: 3_000, data: { at: 3_000, kind: "thinking" } },
      { type: "turn/start", time: 2_000, data: { turn: 1 } },
    ],
    1,
  );
  assert.equal(facts.lastActivityKind, undefined, "an inherited record is not this child's doing");
  assert.equal(facts.lastActivityAt, 3_000, "the event clock still folds every record");
});

test("reports the child's own activity kind when the inherited prefix holds a newer one", () => {
  const facts = foldActivity(
    [
      // Inherited and newest by time: it must still lose to the child's own record.
      { type: "plugin:agentport/activity", time: 9_000, data: { at: 9_000, kind: "text" } },
      { type: "turn/start", time: 2_000, data: { turn: 1 } },
      { type: "plugin:agentport/activity", time: 3_000, data: { at: 3_000, kind: "thinking" } },
    ],
    2,
  );
  assert.equal(
    facts.lastActivityKind,
    "thinking",
    "only the inherited prefix is excluded from the activity kind",
  );
});

test("reports no kind for other plugin records or an empty window", () => {
  const facts = foldActivity([
    { type: "plugin:kagari-watchdog:progress", time: 5_000, data: { at: 5_000, kind: "notice" } },
  ]);
  assert.equal(facts.lastActivityKind, undefined);
  assert.equal(foldActivity([]).lastActivityKind, undefined);
});

test("newestAgentPortActivity reads the instant from data.at", () => {
  const record = newestAgentPortActivity([
    { type: "plugin:agentport/activity", time: 5_000, data: { at: 4_000, kind: "text" } },
  ]);
  assert.deepEqual(record, { at: 4_000, kind: "text" });
});

test("newestAgentPortActivity falls back to the event time without a numeric data.at", () => {
  assert.deepEqual(
    newestAgentPortActivity([
      { type: "plugin:agentport/activity", time: 5_000, data: { kind: "thinking" } },
    ]),
    { at: 5_000, kind: "thinking" },
  );
  assert.deepEqual(
    newestAgentPortActivity([
      { type: "plugin:agentport/activity", time: 5_000, data: { at: "nope", kind: "tool" } },
    ]),
    { at: 5_000, kind: "tool" },
  );
});

test("newestAgentPortActivity keeps the newest record and lets the later one win a tie", () => {
  const unordered = newestAgentPortActivity([
    { type: "plugin:agentport/activity", time: 2_000, data: { at: 2_000, kind: "text" } },
    { type: "plugin:agentport/activity", time: 4_000, data: { at: 4_000, kind: "tool" } },
    { type: "plugin:agentport/activity", time: 3_000, data: { at: 3_000, kind: "thinking" } },
  ]);
  assert.equal(unordered.kind, "tool", "the newest record wins whatever its position");

  const tie = newestAgentPortActivity([
    { type: "plugin:agentport/activity", time: 5_000, data: { at: 5_000, kind: "text" } },
    { type: "plugin:agentport/activity", time: 5_000, data: { at: 5_000, kind: "tool" } },
  ]);
  assert.equal(tie.kind, "tool", "at the same instant the later record wins");
});

test("newestAgentPortActivity stops at the inherited bound", () => {
  assert.deepEqual(
    newestAgentPortActivity(
      [
        { type: "plugin:agentport/activity", time: 9_000, data: { at: 9_000, kind: "text" } },
        { type: "plugin:agentport/activity", time: 3_000, data: { at: 3_000, kind: "thinking" } },
      ],
      1,
    ),
    { at: 3_000, kind: "thinking" },
  );
  assert.equal(newestAgentPortActivity([], 0), undefined);
});
