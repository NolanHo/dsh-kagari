import assert from "node:assert/strict";
import test from "node:test";
import { briefAudit, INTERACTION_GUIDANCE } from "../presets/kagari/plugins/lib/brief.js";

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
  assert.doesNotMatch(INTERACTION_GUIDANCE, /agent_id/);
});
