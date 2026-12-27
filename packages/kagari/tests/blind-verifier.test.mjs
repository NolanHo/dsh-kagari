/**
 * Unit tests for `kagari-blind-verifier` (Bias-Free Clean-Slate Verifier v14
 * + paginated `read_session_turns` + Goal-Exit gating).
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  apply,
  buildSessionTurnIndex,
  executeReadSessionTurns,
  extractSessionTurns,
  inject,
  name,
  NOTICE_SOURCE_KIND,
  parseVerdict,
} from "../lib/plugins/blind-verifier/index.js";

test("read_session_turns supports scroll-up/scroll-down pagination and redacts final answer on code tasks", () => {
  assert.equal(name, "kagari-blind-verifier");
  assert.deepEqual(inject, ["llm", "tools"]);

  const events = [
    { type: "user/message", data: { content: [{ type: "text", text: "U1: Build feature" }] } },
    { type: "assistant/message", data: { content: [{ type: "text", text: "A1: Plan spec v1" }] } },
    { type: "user/message", data: { content: [{ type: "text", text: "U2: Add edge case" }] } },
    { type: "assistant/message", data: { content: [{ type: "text", text: "A2: Final claim" }] } },
  ];
  const turns = extractSessionTurns(events);
  assert.equal(turns.length, 4);

  const codeIndex = buildSessionTurnIndex(turns, true);
  assert.match(codeIndex, /redacted upfront on code task/);
  assert.doesNotMatch(codeIndex, /A2: Final claim/);

  const page1 = executeReadSessionTurns(turns, { limit: 2 });
  assert.match(page1, /\[#3\] user/);
  assert.match(page1, /\[#4\] assistant/);
  assert.match(page1, /2 older turn\(s\): call `before=3` to scroll up/);

  const page2 = executeReadSessionTurns(turns, { before: 3, limit: 2 });
  assert.match(page2, /\[#1\] user/);
  assert.match(page2, /\[#2\] assistant/);
  assert.match(page2, /2 newer turn\(s\): call `after=2` to scroll down/);

  assert.equal(parseVerdict("VERDICT: PASS\nAll good.").passed, true);
  assert.equal(parseVerdict("VERDICT: REJECT\n- Missing test.").passed, false);
  assert.equal(parseVerdict("Ambiguous output without verdict line").passed, true);
});

test("kagari-blind-verifier goal-exit skips plain Q&A, audits goal complete, re-arms goal on REJECT, and supports independent model override", async () => {
  const listeners = new Map();
  const streamCalls = [];
  const createdGoals = [];
  let goalView = {
    id: "g-1",
    revision: 2,
    objective: "Fix parser bug",
    phase: "complete",
    activation: "disarmed",
    maxGoalRounds: 1024,
  };

  const ctx = {
    logger: { warn() {} },
    llm: {
      async *stream(opts) {
        streamCalls.push(opts);
        const verdict =
          streamCalls.length === 1
            ? "VERDICT: REJECT\n- Missing unit test run."
            : "VERDICT: PASS\nVerified.";
        yield { type: "text-delta", text: verdict };
        yield { type: "finish", finish: { kind: "stop" } };
      },
    },
    tools: { getAll: () => [] },
    get(svc) {
      if (svc === "goals") {
        return {
          get: () => goalView,
          create: (_agent, req) => {
            createdGoals.push(req);
            goalView = { ...goalView, phase: "active", activation: "armed", revision: 3 };
          },
        };
      }
      return undefined;
    },
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
      return () => {};
    },
    effect(run) {
      const cleanup = run();
      return () => cleanup?.();
    },
  };

  apply(ctx, {
    triggerMode: "goal-exit",
    provider: "critic-provider",
    model: "critic-model",
  });

  const steered = [];
  const agent = {
    id: "sess-1",
    options: { provider: "main-provider", model: "main-model" },
    session: {
      header: { cwd: process.cwd() },
      snapshotEvents: () => [
        { type: "user/message", data: { content: [{ type: "text", text: "Fix parser bug" }] } },
      ],
    },
    steer: (m) => steered.push(m),
  };

  // 1) Plain Q&A turn without goal complete -> skipped (0 LLM calls).
  for (const h of listeners.get("agent/turn-stopping") ?? []) {
    await h({ agent });
  }
  assert.equal(streamCalls.length, 0);

  // 2) Agent calls goal(complete) -> triggers Blind Verifier with independent model override,
  //    gets REJECT, re-arms goal via goals.create, and steers agent!
  for (const h of listeners.get("tools/post-execute") ?? []) {
    await h(
      { agent, name: "goal", arguments: { action: "complete" } },
      { isError: false },
      () => {},
    );
  }
  for (const h of listeners.get("agent/turn-stopping") ?? []) {
    await h({ agent });
  }
  assert.equal(streamCalls.length, 1);
  assert.equal(streamCalls[0].provider, "critic-provider");
  assert.equal(streamCalls[0].model, "critic-model");
  assert.equal(streamCalls[0].maxTokens, undefined, "unbounded verifier output");
  assert.equal(createdGoals.length, 1);
  assert.equal(createdGoals[0].objective, "Fix parser bug");
  assert.equal(steered.length, 1);
  assert.equal(steered[0].source.kind, NOTICE_SOURCE_KIND);
  assert.match(steered[0].content[0].text, /re-armed/);

  // 3) Agent fixes and calls goal(complete) again -> gets PASS -> turn closes cleanly!
  goalView = { ...goalView, phase: "complete", activation: "disarmed" };
  for (const h of listeners.get("tools/post-execute") ?? []) {
    await h(
      { agent, name: "goal", arguments: { action: "complete" } },
      { isError: false },
      () => {},
    );
  }
  for (const h of listeners.get("agent/turn-stopping") ?? []) {
    await h({ agent });
  }
  assert.equal(streamCalls.length, 2);
  assert.equal(steered.length, 1, "PASS allows turn to finish without extra steering");
});

test("kagari-blind-verifier default triggerMode (goal-exit-or-code-changes) skips plain Q&A, catches un-goaled code edits, and enforces user-requirement precedence over GOAL_SPEC", async () => {
  const listeners = new Map();
  const streamCalls = [];
  const ctx = {
    logger: { warn() {} },
    llm: {
      async *stream(opts) {
        streamCalls.push(opts);
        yield { type: "text-delta", text: "VERDICT: PASS\nVerified." };
        yield { type: "finish", finish: { kind: "stop" } };
      },
    },
    tools: { getAll: () => [] },
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
      return () => {};
    },
    effect(run) {
      const cleanup = run();
      return () => cleanup?.();
    },
  };

  // Mount with default config (triggerMode defaults to "goal-exit-or-code-changes").
  apply(ctx, {});

  const agent = {
    id: "sess-default",
    options: { provider: "main-provider", model: "main-model" },
    session: {
      header: { cwd: process.cwd() },
      snapshotEvents: () => [
        { type: "user/message", data: { content: [{ type: "text", text: "Edit file" }] } },
      ],
    },
    steer() {},
  };

  // 1) Plain Q&A with no goal and no file edits -> skipped (0 LLM calls).
  for (const h of listeners.get("agent/turn-stopping") ?? []) {
    await h({ agent });
  }
  assert.equal(streamCalls.length, 0);

  // 2) Workspace edit even without goal(set) -> audited by default safety net using deepseek-flash on session provider.
  for (const h of listeners.get("tools/post-execute") ?? []) {
    await h({ agent, name: "edit", arguments: { path: "a.ts" } }, { isError: false }, () => {});
  }
  for (const h of listeners.get("agent/turn-stopping") ?? []) {
    await h({ agent });
  }
  assert.equal(streamCalls.length, 1);
  assert.equal(streamCalls[0].provider, "main-provider");
  assert.equal(streamCalls[0].model, "deepseek-flash");
  assert.match(
    streamCalls[0].messages[0].content[0].text,
    /raw user requirements in `<SESSION_TURN_INDEX>` ALWAYS take precedence/,
  );
});

test("kagari-blind-verifier inherits session model when model is explicitly empty and falls back if deepseek-flash fails", async () => {
  const listeners = new Map();
  const streamCalls = [];
  const ctx = {
    logger: { warn() {} },
    llm: {
      async *stream(opts) {
        streamCalls.push(opts);
        if (opts.model === "deepseek-flash") {
          throw new Error("model not found");
        }
        yield { type: "text-delta", text: "VERDICT: PASS\nFallback ok." };
        yield { type: "finish", finish: { kind: "stop" } };
      },
    },
    tools: { getAll: () => [] },
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
      return () => {};
    },
    effect(run) {
      const cleanup = run();
      return () => cleanup?.();
    },
  };

  apply(ctx, {});
  const agent = {
    id: "sess-fallback",
    options: { provider: "third-party", model: "custom-model" },
    session: {
      header: { cwd: process.cwd() },
      snapshotEvents: () => [
        { type: "user/message", data: { content: [{ type: "text", text: "Fix bug" }] } },
      ],
    },
    steer() {},
  };

  for (const h of listeners.get("tools/post-execute") ?? []) {
    await h({ agent, name: "write", arguments: { path: "b.ts" } }, { isError: false }, () => {});
  }
  for (const h of listeners.get("agent/turn-stopping") ?? []) {
    await h({ agent });
  }
  assert.equal(streamCalls.length, 2);
  assert.equal(streamCalls[0].model, "deepseek-flash");
  assert.equal(streamCalls[1].provider, "third-party");
  assert.equal(streamCalls[1].model, "custom-model");
});
