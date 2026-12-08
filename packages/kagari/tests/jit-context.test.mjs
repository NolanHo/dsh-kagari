import assert from "node:assert/strict";
import test from "node:test";
import { apply as applyCodeStructure } from "../lib/plugins/code-structure/index.js";
import { attachJitContexts, createJitOnceTracker } from "../lib/plugins/lib/jit-context.js";

test("createJitOnceTracker claims keys once per agent and isolates across agents", () => {
  const tracker = createJitOnceTracker();
  const a1 = { id: "a1" };
  const a2 = { id: "a2" };

  assert.equal(tracker.has(a1, "tip"), false);
  assert.equal(tracker.claim(a1, "tip"), true);
  assert.equal(tracker.has(a1, "tip"), true);
  assert.equal(tracker.claim(a1, "tip"), false);
  assert.equal(tracker.claim(a2, "tip"), true);

  tracker.clear(a1);
  assert.equal(tracker.has(a1, "tip"), false);
  assert.equal(tracker.claim(a1, "tip"), true);
});

test("attachJitContexts preserves existing additionalContexts and prepends JIT notices", () => {
  const base = { kind: "accept", additionalContexts: [{ id: "existing" }] };
  const out = attachJitContexts(base, [
    { source: "test-jit", text: "[jit-tip] use structured tool", summary: "jit tip" },
  ]);
  assert.equal(out.kind, "accept");
  assert.equal(out.additionalContexts.length, 2);
  assert.equal(out.additionalContexts[0].source.kind, "test-jit");
  assert.equal(out.additionalContexts[1].id, "existing");
  assert.equal(base.additionalContexts.length, 1, "does not mutate original decision");
});

test("kagari-code-structure emits a one-shot JIT exploration tip after repeated raw shell searches", async () => {
  let postExecute;
  applyCodeStructure(
    {
      tools: { register() {} },
      effect(run) {
        run();
        return () => {};
      },
      on(event, handler) {
        if (event === "tools/post-execute") postExecute = handler;
        return () => {};
      },
    },
    { exploreHintThreshold: 3 },
  );
  assert.equal(typeof postExecute, "function");

  const agentA = { id: "agent-a" };
  const next = async () => ({ kind: "accept" });

  // First 2 raw shell searches do not trigger yet.
  for (let i = 0; i < 2; i += 1) {
    const res = await postExecute(
      { name: "bash", agent: agentA, arguments: { command: "rg foo src/" } },
      { isError: false },
      next,
    );
    assert.equal(res.additionalContexts, undefined);
  }

  // 3rd raw shell search emits the one-shot JIT tip.
  const third = await postExecute(
    { name: "bash", agent: agentA, arguments: { command: "find packages -name '*.ts'" } },
    { isError: false },
    next,
  );
  assert.equal(third.additionalContexts?.length, 1);
  assert.match(third.additionalContexts[0].content[0].text, /code_structure/);

  // 4th raw shell search does NOT spam again.
  const fourth = await postExecute(
    { name: "bash", agent: agentA, arguments: { command: "cat src/index.ts" } },
    { isError: false },
    next,
  );
  assert.equal(fourth.additionalContexts, undefined);

  // An agent that already used code_structure never receives the tip.
  const agentB = { id: "agent-b" };
  await postExecute(
    { name: "code_structure", agent: agentB, arguments: { action: "outline" } },
    { isError: false },
    next,
  );
  for (let i = 0; i < 4; i += 1) {
    const res = await postExecute(
      { name: "bash", agent: agentB, arguments: { command: "rg bar src/" } },
      { isError: false },
      next,
    );
    assert.equal(res.additionalContexts, undefined);
  }
});
