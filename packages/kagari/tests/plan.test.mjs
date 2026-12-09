import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../lib/plugins/plan/index.js";

function harness({ active = true, pending, outcome, config } = {}) {
  const handlers = new Map();
  const commands = new Map();
  const setCalls = [];
  const steered = [];
  const agent = {
    id: "agent-1",
    session: { header: { id: "session-1" } },
    steer(message) {
      steered.push(message);
    },
  };
  const ctx = {
    on(name, handler) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    effect(run) {
      run();
      return () => {};
    },
    inject(names, callback) {
      assert.deepEqual(names, ["commands"]);
      callback({
        commands: {
          register(definition) {
            commands.set(definition.name, definition);
          },
        },
      });
    },
    tools: {
      register() {
        throw new Error("kagari-plan registers no tools");
      },
    },
    planMode: {
      get(caller) {
        assert.equal(caller, agent);
        return pending === undefined ? { active } : { active, pending };
      },
      set(caller, next, ...rest) {
        setCalls.push({ agent: caller, active: next, extraArgs: rest });
        return outcome ?? "committed";
      },
    },
  };
  apply(ctx, config);
  const exitCall = () => ({
    name: "exit_plan_mode",
    arguments: { plan: "# Plan" },
    agent,
    callId: "call-1",
    rootCallId: "root-1",
    signal: new AbortController().signal,
  });
  return {
    agent,
    handlers,
    commands,
    setCalls,
    steered,
    exitCall,
    go: (input) =>
      commands
        .get("go")
        .handler({ agent, rawInput: input, attachments: [], signal: new AbortController().signal }),
    goplus: (input) =>
      commands
        .get("goplus")
        .handler({ agent, rawInput: input, attachments: [], signal: new AbortController().signal }),
  };
}

test("the model cannot leave plan mode: exit_plan_mode is refused", async () => {
  const h = harness({ active: true });
  let delegated = false;
  const decision = await h.handlers.get("tools/pre-execute")(h.exitCall(), async () => {
    delegated = true;
    return { kind: "allow" };
  });
  assert.equal(decision.kind, "deny");
  assert.equal(decision.info.code, "KAGARI_PLAN_OWNER_ONLY");
  assert.match(decision.reason, /owner ends plan mode/);
  assert.match(decision.reason, /\/go/);
  assert.equal(delegated, false, "a refused exit must not reach the shipped tool");
});

test("the refusal also covers a plan-mode entry still awaiting the next step", async () => {
  const h = harness({ active: false, pending: true });
  const decision = await h.handlers.get("tools/pre-execute")(h.exitCall(), async () => ({
    kind: "allow",
  }));
  assert.equal(decision.kind, "deny");
});

test("outside plan mode the exit tool keeps its shipped behavior", async () => {
  const h = harness({ active: false });
  const decision = await h.handlers.get("tools/pre-execute")(h.exitCall(), async () => ({
    kind: "allow",
  }));
  assert.equal(decision.kind, "allow");
});

test("other tools are untouched", async () => {
  const h = harness({ active: true });
  const decision = await h.handlers.get("tools/pre-execute")(
    { ...h.exitCall(), name: "bash", arguments: { command: "ls" } },
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "allow");
});

test("/go ends plan mode and hands the goal to the model", async () => {
  const h = harness({ active: true });
  const result = await h.go("");
  assert.equal(result.kind, "success");
  assert.match(result.text, /Plan mode off/);
  assert.equal(h.setCalls.length, 1);
  assert.equal(h.setCalls[0].agent, h.agent);
  assert.equal(h.setCalls[0].active, false);
  // Matches DSH PlanModeController.set(agent, active) 2-argument signature cleanly.
  assert.deepEqual(h.setCalls[0].extraArgs, []);
  assert.equal(h.steered.length, 1);
  assert.match(h.steered[0].content[0].text, /`goal` with action `set`/);
  assert.match(h.steered[0].content[0].text, /execution is authorized/);
  assert.match(
    h.steered[0].content[0].text,
    /spec file's path/,
    "the objective must carry the contract path",
  );
  assert.match(h.steered[0].content[0].text, /governing contract/);
  assert.match(
    h.steered[0].content[0].text,
    /whenever you are unsure/,
    "the spec is consulted on doubt, not on a cadence",
  );
  assert.doesNotMatch(h.steered[0].content[0].text, /re-read at the start of every round/);
  // The notice is the owner's authorization record. The goal tool accepts a
  // call from any live turn, so human authorship gates nothing on the tool
  // side; the transcript still says who authorized the work.
  assert.equal(h.steered[0].source.kind, "user");
});

test("/goplus authorizes execution with portable default guidance and honors configured codexPrimaryModel", async () => {
  const h = harness({ active: true });
  const result = await h.goplus("");
  assert.equal(result.kind, "success");
  assert.match(result.text, /codex-primary/);
  assert.equal(h.setCalls.length, 1);
  assert.deepEqual(h.setCalls[0].extraArgs, []);
  const text = h.steered[0].content[0].text;
  assert.match(text, /owner ran \/goplus/);
  assert.doesNotMatch(text, /gpt-6\.1-sol/);
  assert.match(text, /agentport:codex/);
  assert.match(text, /Implementation goes to codex/);
  assert.equal(h.steered[0].source.kind, "user");

  const custom = harness({ active: true, config: { codexPrimaryModel: "my-codex-model" } });
  await custom.goplus("");
  assert.match(custom.steered[0].content[0].text, /model: "my-codex-model"/);
});

test("/goplus outside plan mode changes nothing", async () => {
  const h = harness({ active: false });
  const result = await h.goplus("");
  assert.equal(result.kind, "error");
  assert.match(result.text, /Not in plan mode/);
  assert.equal(h.setCalls.length, 0);
  assert.equal(h.steered.length, 0);
});

test("/go reports an exit that applies from the next step", async () => {
  const h = harness({ active: true, outcome: "queued" });
  const result = await h.go("");
  assert.equal(result.kind, "success");
  assert.match(result.text, /Leaving plan mode from the next step/);
  assert.equal(h.steered.length, 1);
});

test("/go outside plan mode changes nothing", async () => {
  const h = harness({ active: false });
  const result = await h.go("");
  assert.equal(result.kind, "error");
  assert.match(result.text, /Not in plan mode/);
  assert.equal(h.setCalls.length, 0);
  assert.equal(h.steered.length, 0);
});

test("/go refuses arguments instead of dropping them", async () => {
  const h = harness({ active: true });
  const result = await h.go("start with the parser");
  assert.equal(result.kind, "error");
  assert.match(result.text, /Usage: \/go/);
  assert.equal(h.setCalls.length, 0);
  assert.equal(h.steered.length, 0);
});

test("/go and /goplus are registered owner commands", () => {
  const h = harness({ active: true });
  assert.deepEqual([...h.commands.keys()], ["go", "goplus"]);
  assert.match(h.commands.get("go").description, /end plan mode/);
});

test("inPlanMode respects pending: false when exit is already queued", async () => {
  const h = harness({ active: true, pending: false });
  const exitDecision = await h.handlers.get("tools/pre-execute")(h.exitCall(), async () => ({
    kind: "allow",
  }));
  assert.equal(exitDecision.kind, "allow");

  const goResult = await h.go("");
  assert.equal(goResult.kind, "error");
  assert.match(goResult.text, /Not in plan mode/);
  assert.equal(h.setCalls.length, 0);
  assert.equal(h.steered.length, 0);
});

test("/go and /goplus guard against outcome === 'noop' without steering or claiming plan mode off", async () => {
  const hGo = harness({ active: true, outcome: "noop" });
  const goRes = await hGo.go("");
  assert.equal(goRes.kind, "error");
  assert.match(goRes.text, /Not in plan mode/);
  assert.doesNotMatch(goRes.text, /Plan mode off/);
  assert.equal(hGo.steered.length, 0);

  const hGoPlus = harness({ active: true, outcome: "noop" });
  const goPlusRes = await hGoPlus.goplus("");
  assert.equal(goPlusRes.kind, "error");
  assert.match(goPlusRes.text, /Not in plan mode/);
  assert.equal(hGoPlus.steered.length, 0);
});
