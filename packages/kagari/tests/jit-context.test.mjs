import assert from "node:assert/strict";
import test from "node:test";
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
