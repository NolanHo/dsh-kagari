/**
 * Unit tests for `kagari-handoff` (Unbounded 7-Section Structured Agent Handoff Engine).
 */

import assert from "node:assert/strict";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import {
  buildHandoffInstruction,
  DEFAULT_TARGET_CEILING_TOKENS,
  KagariHandoffEngine,
  name,
} from "../lib/plugins/handoff/index.js";

test("buildHandoffInstruction includes all 7 structured sections and preserves active goal verbatim", () => {
  assert.equal(name, "kagari-handoff");
  assert.equal(DEFAULT_TARGET_CEILING_TOKENS, 600_000);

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
  assert.equal(engine.unboundedOutput, true);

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
  assert.match(summary.summary[0].text, /Shipped/);
});
