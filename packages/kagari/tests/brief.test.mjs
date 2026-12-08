import assert from "node:assert/strict";
import test from "node:test";
import {
  briefAudit,
  clearBrief,
  getBrief,
  INTERACTION_GUIDANCE,
  setBrief,
} from "../lib/plugins/lib/brief.js";
import {
  getWaitByDefault,
  resetWaitByDefault,
  setWaitByDefault,
} from "../lib/plugins/lib/delegation.js";
import { clearAgentTier, getMarkedAgentTier, markAgentTier } from "../lib/plugins/lib/tier.js";
import {
  clearAgentWaitState,
  getChildStartedAt,
  getJobWaitTimedOutAt,
  getLastJobStartedAt,
  getLastSpawnAt,
  getWaitTimedOutAt,
  recordChildStarted,
  recordJobStarted,
  recordJobWaitTimedOut,
  recordWaitTimedOut,
} from "../lib/plugins/lib/turn-wait-state.js";

test("detects the five soft-brief headings", () => {
  const text = [
    "GLOBAL GOAL: make the build green",
    "ACCEPTANCE: `npm test` exits 0",
    "CONSTRAINTS: do not change public types",
    "SCOPE: src/ and test/",
    "INTERACTION: ask with QUESTION: when blocked",
  ].join("\n");
  assert.deepEqual(briefAudit(text), {
    goal: true,
    acceptance: true,
    constraints: true,
    scope: true,
    interaction: true,
  });
});

test("reports missing headings as false without blocking", () => {
  assert.deepEqual(briefAudit("just do the thing"), {
    goal: false,
    acceptance: false,
    constraints: false,
    scope: false,
    interaction: false,
  });
  assert.equal(briefAudit(undefined).goal, false);
});

test("the interaction clause names the channel and the trigger, not the payload shape", () => {
  assert.match(INTERACTION_GUIDANCE, /send_message/);
  assert.match(INTERACTION_GUIDANCE, /QUESTION:/);
  assert.match(INTERACTION_GUIDANCE, /CONFLICT:/);
  assert.match(INTERACTION_GUIDANCE, /wait for its reply/i);
  assert.doesNotMatch(INTERACTION_GUIDANCE, /agent/);
});

test("delegation posture and briefs stay isolated across distinct scopes", () => {
  const scopeA = { id: "preset-a" };
  const scopeB = { id: "preset-b" };
  resetWaitByDefault();
  try {
    setWaitByDefault(false, scopeA);
    assert.equal(getWaitByDefault(scopeA), false);
    assert.equal(getWaitByDefault(scopeB), true, "scopeA must not leak into scopeB");
    assert.equal(getWaitByDefault(), true, "scoped write must not mutate fallback default");
    resetWaitByDefault(scopeA);
    assert.equal(getWaitByDefault(scopeA), true);

    const auditA = briefAudit("GLOBAL GOAL: ship");
    setBrief("child-shared", auditA, scopeA);
    assert.deepEqual(getBrief("child-shared", scopeA), auditA);
    assert.equal(getBrief("child-shared", scopeB), undefined, "briefs must stay scoped");
    clearBrief("child-shared", scopeA);
    assert.equal(getBrief("child-shared", scopeA), undefined);
  } finally {
    resetWaitByDefault();
  }
});

test("tier marks and turn-wait-state evict disposed agents cleanly", () => {
  markAgentTier("agent-temp-1", "coordinator");
  assert.equal(getMarkedAgentTier("agent-temp-1"), "coordinator");
  clearAgentTier("agent-temp-1");
  assert.equal(getMarkedAgentTier("agent-temp-1"), undefined);

  const scope = { id: "agents-scope" };
  recordChildStarted(scope, "agent-disp", "child-disp", 100);
  recordWaitTimedOut(scope, "agent-disp", 200);
  recordJobStarted(scope, "agent-disp", 300);
  recordJobWaitTimedOut(scope, "agent-disp", 400);
  assert.equal(getLastSpawnAt(scope, "agent-disp"), 100);
  assert.equal(getChildStartedAt(scope, "child-disp"), 100);
  assert.equal(getWaitTimedOutAt(scope, "agent-disp"), 200);
  assert.equal(getLastJobStartedAt(scope, "agent-disp"), 300);
  assert.equal(getJobWaitTimedOutAt(scope, "agent-disp"), 400);

  clearAgentWaitState(scope, "agent-disp");
  clearAgentWaitState(scope, "child-disp");
  assert.equal(getLastSpawnAt(scope, "agent-disp"), undefined);
  assert.equal(getChildStartedAt(scope, "child-disp"), undefined);
  assert.equal(getWaitTimedOutAt(scope, "agent-disp"), undefined);
  assert.equal(getLastJobStartedAt(scope, "agent-disp"), undefined);
  assert.equal(getJobWaitTimedOutAt(scope, "agent-disp"), undefined);
});
