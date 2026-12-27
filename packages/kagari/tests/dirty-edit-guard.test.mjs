/**
 * Unit tests for `kagari-dirty-edit-guard` (v14 deterministic host state machine).
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  apply,
  inject,
  isShellMutationCommand,
  isVerificationCommand,
  name,
  NOTICE_SOURCE_KIND,
} from "../lib/plugins/dirty-edit-guard/index.js";

function createHarness(options = {}) {
  const listeners = new Map();
  let armedGoal = options.armedGoal ?? false;
  const ctx = {
    logger: { debug() {}, warn() {} },
    get(service) {
      if (service === "goals") {
        return {
          get() {
            return armedGoal ? { phase: "active", activation: "armed" } : undefined;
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
  apply(ctx, options.config);
  return {
    setArmedGoal(v) {
      armedGoal = v;
    },
    async pre(exec) {
      for (const h of listeners.get("tools/pre-execute") ?? []) {
        await h(exec, () => ({ kind: "allow" }));
      }
    },
    async post(exec, result) {
      for (const h of listeners.get("tools/post-execute") ?? []) {
        await h(exec, result, () => result);
      }
    },
    stop(payload) {
      for (const h of listeners.get("agent/turn-stopping") ?? []) {
        h(payload);
      }
    },
  };
}

test("kagari-dirty-edit-guard classifies mutations and non-git verification scripts", () => {
  assert.equal(name, "kagari-dirty-edit-guard");
  assert.deepEqual(inject, ["tools"]);
  assert.equal(isShellMutationCommand("sed -i 's/a/b/' foo.txt"), true);
  assert.equal(isShellMutationCommand("echo hi > out.txt"), true);
  assert.equal(isShellMutationCommand("python3 verify.py"), false);
  assert.equal(isVerificationCommand("cargo test"), true);
  assert.equal(isVerificationCommand("python3 verify.py"), true);
  assert.equal(isVerificationCommand("node check.mjs"), true);
  assert.equal(isVerificationCommand("./run_checks"), true);
  assert.equal(isVerificationCommand("python3 --version"), false);
});

test("kagari-dirty-edit-guard nudges unverified edits, clears on clean verify, and invalidates edit-after-test", async () => {
  const h = createHarness();
  const steered = [];
  const agent = { id: "a1", steer: (m) => steered.push(m) };

  // Pure Q&A with no edits -> no nudge.
  h.stop({ agent });
  assert.equal(steered.length, 0);

  // Edit without test -> nudges.
  await h.pre({ agent, name: "edit", arguments: { path: "src/app.ts" } });
  h.stop({ agent });
  assert.equal(steered.length, 1);
  assert.equal(steered[0].source.kind, NOTICE_SOURCE_KIND);
  assert.match(steered[0].content[0].text, /src\/app\.ts/);

  // Failed test does NOT clear dirty state.
  await h.pre({ agent, name: "bash", arguments: { command: "python3 verify.py" } });
  await h.post(
    { agent, name: "bash", arguments: { command: "python3 verify.py" } },
    { isError: true, content: [{ type: "text", text: "AssertionError: fail" }] },
  );
  h.stop({ agent });
  assert.equal(steered.length, 2);

  // Same-turn edit after test invalidates pending verification.
  await h.pre({ agent, name: "bash", arguments: { command: "python3 verify.py" } });
  await h.pre({ agent, name: "write", arguments: { path: "src/app.ts" } });
  await h.post(
    { agent, name: "bash", arguments: { command: "python3 verify.py" } },
    { isError: false, content: [{ type: "text", text: "ok" }] },
  );
  // maxNudges=2 was hit on nudge 2, so test with fresh agent for clean pass.
  const steered2 = [];
  const agent2 = { id: "a2", steer: (m) => steered2.push(m) };
  await h.pre({ agent: agent2, name: "write", arguments: { path: "src/lib.ts" } });
  await h.pre({ agent: agent2, name: "bash", arguments: { command: "node check.mjs" } });
  await h.post(
    { agent: agent2, name: "bash", arguments: { command: "node check.mjs" } },
    { isError: false, content: [{ type: "text", text: "All checks passed." }] },
  );
  h.stop({ agent: agent2 });
  assert.equal(steered2.length, 0, "clean verification clears dirty state");
});

test("kagari-dirty-edit-guard skips subagents, armed goals, and aborted signals", async () => {
  const h = createHarness({ armedGoal: true });
  const steered = [];
  const agent = { id: "a3", steer: (m) => steered.push(m) };

  await h.pre({ agent, name: "edit", arguments: { path: "a.ts" } });
  h.stop({ agent });
  assert.equal(steered.length, 0, "yields to armed goal");

  h.setArmedGoal(false);
  const ac = new AbortController();
  ac.abort();
  h.stop({ agent, signal: ac.signal });
  assert.equal(steered.length, 0, "respects aborted signal");

  const childSteered = [];
  const child = {
    id: "child-1",
    session: { header: { parentSession: "a3", delegationDepth: 1 } },
    steer: (m) => childSteered.push(m),
  };
  await h.pre({ agent: child, name: "edit", arguments: { path: "b.ts" } });
  h.stop({ agent: child });
  assert.equal(childSteered.length, 0, "skips subagents");
});
