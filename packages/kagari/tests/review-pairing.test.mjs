import assert from "node:assert/strict";
import test from "node:test";
import { applyDeploymentConfig } from "../lib/preset.js";
import { apply as applySpawn } from "../lib/plugins/spawn/index.js";

function makeSpawnHarness() {
  const tools = new Map();
  const listeners = new Map();
  let nextId = 1;
  const ctx = {
    effect(run) {
      const dispose = run();
      return typeof dispose === "function" ? dispose : () => {};
    },
    on(event, fn) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    agents: {
      get() {
        return undefined;
      },
    },
    subagents: {
      getProvider(name) {
        return name === "spawn"
          ? { name: "spawn", capabilities: { appendSystemPrompt: true } }
          : undefined;
      },
      listProviders() {
        return [{ name: "spawn", capabilities: { appendSystemPrompt: true } }];
      },
      async startActivation() {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { childId: `child-${nextId++}` };
      },
    },
    sessionTitle: {},
  };

  applySpawn(ctx, {
    defaultProvider: "test-provider",
    defaultModel: "test-model",
    roles: {
      reviewer: { prompt: "axis 1 review", channel: "appendSystem" },
      "code-quality-reviewer": { prompt: "axis 2 review", channel: "appendSystem" },
    },
  });

  const subagent = tools.get("subagent");
  const preStep = listeners.get("agent/pre-step");
  const postExecute = listeners.get("tools/post-execute");
  return {
    subagent,
    preStep: (event) => preStep(event, async () => ({ kind: "enter" })),
    postExecute: (exec, result) => postExecute(exec, result, async () => ({ kind: "accept" })),
  };
}

test("kagari-spawn emits dual-review pairing hint when only reviewer is dispatched, and stays silent on parallel fan-out", async () => {
  const h = makeSpawnHarness();
  const lead = { id: "lead-1", session: { header: {} } };

  // Case 1: Single `reviewer` dispatch without `code-quality-reviewer` triggers pairing hint.
  await h.preStep({ agent: lead });
  await h.subagent.execute({ role: "reviewer", prompt: "review diff" }, { agent: lead });
  const soloDecision = await h.postExecute(
    { name: "subagent", agent: lead, arguments: { role: "reviewer" } },
    { isError: false },
  );
  assert.equal(soloDecision.additionalContexts?.length, 1);
  assert.match(soloDecision.additionalContexts[0].content[0].text, /code-quality-reviewer/);

  // Case 2: Parallel fan-out of both `reviewer` and `code-quality-reviewer` in one step produces zero noise.
  await h.preStep({ agent: lead });
  await Promise.all([
    h.subagent.execute({ role: "reviewer", prompt: "axis 1" }, { agent: lead }),
    h.subagent.execute({ role: "code-quality-reviewer", prompt: "axis 2" }, { agent: lead }),
  ]);
  const pairedDecision = await h.postExecute(
    { name: "subagent", agent: lead, arguments: { role: "reviewer" } },
    { isError: false },
  );
  assert.equal(pairedDecision.additionalContexts, undefined);
});

test("applyDeploymentConfig forwards thrashGuard overrides without mutating base rows", () => {
  const base = [{ id: "kagari-thrash-guard", name: "./plugins/thrash-guard/index.js" }];
  const out = applyDeploymentConfig(base, {
    thrashGuard: { escalationModel: "custom/strong", escalationAfterAlerts: 3 },
  });
  assert.deepEqual(out[0].config, {
    escalationModel: "custom/strong",
    escalationAfterAlerts: 3,
  });
  assert.equal(base[0].config, undefined);
});
