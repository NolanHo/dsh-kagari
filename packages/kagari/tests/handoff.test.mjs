/**
 * Unit tests for `kagari-handoff` (Unbounded 7-Section Structured Agent Handoff Engine).
 */

import assert from "node:assert/strict";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import {
  buildHandoffInstruction,
  DEFAULT_RETAIN_RECENT_TOKENS,
  DEFAULT_TARGET_CEILING_TOKENS,
  KagariHandoffEngine,
  name,
  resolveHandoffBudgets,
  selectBalancedTailCut,
} from "../lib/plugins/handoff/index.js";

test("buildHandoffInstruction includes all 7 structured sections, tail awareness, and preserves active goal verbatim", () => {
  assert.equal(name, "kagari-handoff");
  assert.equal(DEFAULT_TARGET_CEILING_TOKENS, 600_000);
  assert.equal(DEFAULT_RETAIN_RECENT_TOKENS, 160_000);

  const plain = buildHandoffInstruction();
  for (const heading of [
    "1. **Task & User Goal**",
    "2. **Ground-Truth Workspace State**",
    "3. **Verified Facts & Evidence**",
    "4. **Dead Ends & Ruled-Out Hypotheses**",
    "5. **Open Issues & Risks**",
    "6. **Exact Next Step**",
    "7. **Active Constraints & Preferences**",
  ]) {
    assert.ok(plain.includes(heading), `missing section: ${heading}`);
  }
  assert.doesNotMatch(plain, /<ACTIVE_GOAL_TO_PRESERVE>/);

  const withTail = buildHandoffInstruction(undefined, { retainedTailTokens: 160_000 });
  assert.match(withTail, /~160K tokens of conversation verbatim/);
  assert.match(withTail, /Do NOT re-copy recent tail messages/);

  const withGoal = buildHandoffInstruction({
    id: "g-1",
    objective: "Ship unbounded handoff without regressions",
    phase: "active",
    roundsStarted: 2,
    maxGoalRounds: 1024,
  });
  assert.match(withGoal, /<ACTIVE_GOAL_TO_PRESERVE>/);
  assert.match(withGoal, /Ship unbounded handoff without regressions/);
  assert.match(withGoal, /Rounds: 2\/1024/);
});

test("KagariHandoffEngine defaults to 600K ceiling and unbounded output (omits maxTokens)", async () => {
  let capturedStreamOpts;
  const ctx = new Context();
  ctx.provide("llm", {
    async *stream(opts) {
      capturedStreamOpts = opts;
      yield { type: "text-delta", text: "1. **Task & User Goal**\nShipped." };
      yield { type: "finish", finish: { kind: "stop" } };
    },
    async resolveModelInfo() {
      return { context: { contextWindow: 1_000_000 } };
    },
  });
  ctx.provide("tokenMeter", {
    measure() {
      return { totalTokens: 100 };
    },
    estimateMessage() {
      return 10;
    },
  });
  ctx.provide("sessions", { async flush() {} });
  ctx.provide("sessionProjections", {
    async register() {
      return { stateOf: () => null };
    },
  });
  ctx.provide("goals", {
    get() {
      return { objective: "Keep goal verbatim", phase: "active" };
    },
  });

  const engine = new KagariHandoffEngine(ctx, { auto: false });
  assert.equal(engine.targetCeilingTokens, 600_000);
  assert.equal(engine.retainRecentTokens, 160_000);
  assert.equal(engine.cachePriority, true);
  assert.equal(engine.unboundedOutput, true);
  assert.equal(engine.config.retainTail, true);

  const fakeAgent = {
    id: "agent-1",
    options: { provider: "deepseek", model: "deepseek-reasoner" },
    session: {
      id: "sess-1",
      requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-reasoner" } }),
      toolHistory: () => [],
    },
  };

  const summary = await engine.summarize(
    {
      messages: [{ role: "user", content: [{ type: "text", text: "Solve bug X" }] }],
      inputTokens: 100,
    },
    fakeAgent,
  );
  assert.equal(capturedStreamOpts.maxTokens, undefined, "unbounded output omits maxTokens");
  assert.equal(capturedStreamOpts.purpose, "compaction");
  const trailingText = capturedStreamOpts.messages.at(-1).content[0].text;
  assert.match(trailingText, /STRUCTURED AGENT HANDOFF/);
  assert.match(trailingText, /Keep goal verbatim/);
  assert.match(trailingText, /~160K tokens/);
  assert.match(summary.summary[0].text, /Shipped/);
});

test("resolveHandoffBudgets enforces 600K ceiling + 160K tail on 1M models and clamps safely on smaller windows", () => {
  const big = resolveHandoffBudgets({
    contextWindow: 1_048_576,
    reservedCompletionTokens: 128_000,
    headroomTokens: 65_536,
    thresholdRatio: 0.8,
    targetCeilingTokens: 600_000,
    retainRecentTokens: 160_000,
  });
  assert.deepEqual(big, { thresholdTokens: 600_000, retainTokens: 160_000 });

  const medium = resolveHandoffBudgets({
    contextWindow: 200_000,
    reservedCompletionTokens: 32_000,
    headroomTokens: 16_000,
    thresholdRatio: 0.8,
    targetCeilingTokens: 600_000,
    retainRecentTokens: 160_000,
  });
  assert.ok(medium !== null);
  assert.equal(medium.thresholdTokens, 152_000);
  assert.equal(medium.retainTokens, 42_000);

  const disabled = resolveHandoffBudgets({
    contextWindow: 1_048_576,
    reservedCompletionTokens: 128_000,
    headroomTokens: 65_536,
    thresholdRatio: 0.8,
    targetCeilingTokens: 600_000,
    retainRecentTokens: 0,
  });
  assert.deepEqual(disabled, { thresholdTokens: 600_000, retainTokens: 0 });
});

test("selectBalancedTailCut keeps 160K recent tail without splitting assistant tool-call / tool-result pairs", () => {
  const eventsBySeq = new Map([
    [1, { type: "system/message" }],
    [2, { type: "user/message", data: { source: { kind: "user" } } }],
    [3, { type: "assistant/message", data: { message: { content: [{ type: "tool-call" }] } } }],
    [4, { type: "tool/result" }],
    [
      5,
      {
        type: "assistant/message",
        data: { message: { content: [{ type: "tool-call" }, { type: "tool-call" }] } },
      },
    ],
    [6, { type: "tool/result" }],
    [7, { type: "tool/result" }],
    [8, { type: "assistant/message", data: { message: { content: [{ type: "text" }] } } }],
  ]);
  const session = {
    surface: { nodes: [1, 2, 3, 4, 5, 6, 7, 8] },
    eventAt: (seq) => eventsBySeq.get(seq),
    deriveEventMessage: () => ({}),
  };
  const priced = [
    { seq: 1, tokens: 10_000 },
    { seq: 2, tokens: 10_000 },
    { seq: 3, tokens: 200_000 },
    { seq: 4, tokens: 200_000 },
    { seq: 5, tokens: 60_000 },
    { seq: 6, tokens: 60_000 },
    { seq: 7, tokens: 50_000 },
    { seq: 8, tokens: 20_000 },
  ];

  // Tail target 160K lands at seq 6 (20K + 50K + 60K = 130K, then seq 5 -> 190K),
  // and must never split seq 5 (2 tool-calls) from seq 6 & 7 (2 tool-results).
  const cut = selectBalancedTailCut(session, priced, 160_000);
  assert.ok(cut !== null);
  assert.equal(cut.start, 2);
  assert.equal(cut.end, 4);
  assert.equal(cut.retainedTokens, 190_000);
});

test("KagariHandoffEngine falls back to tools-free call if warm-prefix call emits tool calls", async () => {
  const seenCalls = [];
  const ctx = new Context();
  ctx.provide("llm", {
    async *stream(opts) {
      seenCalls.push({ hasTools: Array.isArray(opts.tools) && opts.tools.length > 0 });
      if (Array.isArray(opts.tools) && opts.tools.length > 0) {
        yield {
          type: "tool-call",
          id: "tc-1",
          name: "run_code",
          arguments: { code: "1+1" },
        };
        yield { type: "finish", finish: { kind: "tool-calls" } };
        return;
      }
      yield { type: "text-delta", text: "1. **Task & User Goal**\nFallback brief succeeded." };
      yield { type: "finish", finish: { kind: "stop" } };
    },
    async resolveModelInfo() {
      return { context: { contextWindow: 1_048_576 } };
    },
  });
  ctx.provide("tokenMeter", {
    measure() {
      return { totalTokens: 100, nodes: [] };
    },
    estimateMessage() {
      return 10;
    },
  });
  ctx.provide("sessions", { async flush() {} });
  ctx.provide("sessionProjections", {
    async register() {
      return { stateOf: () => null };
    },
  });

  const engine = new KagariHandoffEngine(ctx, { auto: false });
  const fakeAgent = {
    id: "agent-1",
    options: { provider: "deepseek", model: "deepseek-reasoner" },
    session: {
      id: "sess-fallback",
      requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-reasoner" } }),
      toolHistory: () => [],
    },
  };

  const summary = await engine.summarize(
    {
      messages: [{ role: "user", content: [{ type: "text", text: "Long session" }] }],
      tools: [{ name: "run_code", description: "ptc", parameters: { type: "object" } }],
      inputTokens: 450_000,
    },
    fakeAgent,
  );
  assert.deepEqual(seenCalls, [{ hasTools: true }, { hasTools: false }]);
  assert.match(summary.summary[0].text, /Fallback brief succeeded/);
});
