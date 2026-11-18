import assert from "node:assert/strict";
import test from "node:test";
import {
  apply,
  inject,
  name,
  teamPolicyText,
} from "../presets/kagari/plugins/team-policy/index.js";

function harness(teamEnabled) {
  let registered;
  const ctx = {
    effect(run) {
      run();
      return () => {};
    },
    systemPrompt: {
      getSectionOrder(section) {
        assert.equal(section, "TEAM_POLICY");
        return 42;
      },
      section(section) {
        registered = section;
        return () => {};
      },
    },
    get(service) {
      if (service !== "agentTeams") return undefined;
      return {
        isEnabled() {
          return teamEnabled;
        },
      };
    },
  };
  apply(ctx);
  return registered;
}

test("registers a scoped replacement for the generic Team policy", () => {
  const section = harness(true);
  assert.equal(name, "kagari-team-policy");
  assert.deepEqual(inject, ["systemPrompt"]);
  assert.equal(section.name, "team:policy");
  assert.equal(section.order, 42);
  assert.equal(typeof section.text, "function");
});

test("names KAGARI's scheduler tools and does not point at unmounted Team controls", () => {
  const section = harness(true);
  const text = section.text({ agent: { id: "root" } }).replace(/\s+/g, " ");
  assert.match(text, /# kagari team coordination/i);
  assert.match(text, /`spawn`/);
  assert.match(text, /`subagent_read`/);
  assert.match(text, /`send_message`/);
  assert.match(text, /`interrupt`/);
  assert.match(text, /`list`/);
  assert.match(text, /Do not substitute/);
  assert.match(text, /task readiness never starts a child/i);
  assert.match(text, /worklog\.md/);
  assert.equal(teamPolicyText(), section.text({ agent: { id: "root" } }));
});

test("applies to every member and is empty when Team mode is disabled", () => {
  const section = harness(true);
  assert.equal(section.text({ agent: { id: "child" } }), teamPolicyText());
  const disabled = harness(false);
  assert.equal(disabled.text({ agent: { id: "root" } }), "");
});
