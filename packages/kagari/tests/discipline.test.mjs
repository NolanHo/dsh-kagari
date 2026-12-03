import assert from "node:assert/strict";
import test from "node:test";
import { apply, disciplineText, inject, name } from "../presets/kagari/plugins/discipline/index.js";
import { INTERACTION_GUIDANCE } from "../presets/kagari/plugins/lib/brief.js";
import { resetWaitByDefault, setWaitByDefault } from "../presets/kagari/plugins/lib/delegation.js";
import { SECTION_ORDER } from "../presets/kagari/plugins/lib/sections.js";

function section() {
  let registered;
  apply({
    effect(run) {
      run();
      return () => {};
    },
    systemPrompt: {
      section(config) {
        registered = config;
      },
    },
  });
  return registered;
}

function body(waitByDefault) {
  if (waitByDefault === undefined) return section().text();
  return disciplineText(waitByDefault);
}

function teamSection(teamEnabled) {
  let registered;
  apply({
    effect(run) {
      run();
      return () => {};
    },
    get(service) {
      assert.equal(service, "agentTeams");
      return {
        isEnabled() {
          return teamEnabled;
        },
      };
    },
    systemPrompt: {
      section(config) {
        registered = config;
      },
    },
  });
  return registered;
}

test("registers one scheduler-discipline prompt section", () => {
  resetWaitByDefault();
  const registered = section();
  assert.equal(name, "kagari-discipline");
  assert.deepEqual(inject, ["systemPrompt"]);
  assert.equal(registered.name, "kagari:discipline");
  assert.equal(registered.order, SECTION_ORDER.discipline);
  assert.equal(typeof registered.text, "function", "posture is resolved at assembly time");
  assert.ok(registered.text().length > 0);
});

test("adds Team coordination rules only when Agent Teams is enabled", () => {
  resetWaitByDefault();
  const plain = disciplineText(false, false).replace(/\s+/g, " ");
  assert.doesNotMatch(plain, /## Team coordination/i);

  const team = disciplineText(false, true).replace(/\s+/g, " ");
  assert.match(team, /## Team coordination/i);
  // The board decision lives in kagari:constitution; this section only drives
  // a task that already exists.
  assert.match(team, /whether the board is warranted is the constitution's decision/i);
  // The board's eligibility list (`blockedBy`, survival across turns) is the
  // constitution's; this section starts from a task that already exists.
  assert.match(team, /In plan mode, write the task graph into the spec/i);
  assert.match(team, /Do not create Team tasks and do not spawn execution children before `\/go`/i);
  assert.match(team, /subagent\(\{ prompt, task_id \}\)/i);
  // The completion path is one call now: the revision comes from the spawn result.
  assert.match(team, /expected_revision` taken from the `subagent` result/i);
  assert.match(team, /task readiness never starts a child/i);
  assert.match(team, /After compaction, call `team_task_list`/i);
  assert.match(team, /write_scopes.*advisory, not a filesystem lock/i);
});

test("reads the caller's Team mode at assembly time", () => {
  resetWaitByDefault();
  const enabled = teamSection(true);
  const disabled = teamSection(false);
  assert.match(enabled.text({ agent: { id: "child" } }), /## Team coordination/i);
  assert.doesNotMatch(disabled.text({ agent: { id: "child" } }), /## Team coordination/i);
  // The same section still serves callers without a context (tests and
  // non-agent assembly), and defaults to no Team rules.
  assert.doesNotMatch(enabled.text(), /## Team coordination/i);
});

test("states what the scheduler layer owns", () => {
  resetWaitByDefault();
  const text = body().replace(/\s+/g, " ");
  assert.match(text, /# What this layer owns/i);
  // The ladder itself lives in kagari:constitution; this section only names
  // what the scheduler layer adds on top of it.
  assert.match(text, /The constitution owns policy, precedence, and conflict handling/i);
  assert.match(text, /exact tool arguments come from the tool description and schema/i);
  assert.match(text, /`CONFLICT:` with both sources/i);
});

test("leaves child collection mechanics to the tool descriptions", () => {
  resetWaitByDefault();
  const text = body().replace(/\s+/g, " ");
  assert.doesNotMatch(text, /collect with `wait_agent`/i);
  assert.match(text, /dispatch independent work together in the same turn/i);
});

test("states the independence-first dispatch mechanics", () => {
  resetWaitByDefault();
  // The prompt is hard-wrapped; compare against one line of prose.
  const text = body().replace(/\s+/g, " ");
  // Roles that only work when the caller stays out of them.
  for (const token of ["tdd-tester", "subagent review", "`scout`"]) {
    assert.ok(text.includes(token), `missing independent role: ${token}`);
  }
  // Keep high-context-loss work in thread, fill waits, and never become a relay.
  assert.match(text, /high context loss/i);
  assert.match(text, /advance research/i);
  assert.match(text, /never become a relay/i);
  // Session reuse prefers send_message over cold spawn.
  assert.match(text, /prefer `send_message` to an earlier settled child/i);
});

test("keeps the settlement guarantee and points at the tool contract", () => {
  resetWaitByDefault();
  const text = body().replace(/\s+/g, " ");
  assert.doesNotMatch(text, /No settlement notice is pushed/);
  // The per-tool wording (one notice, wait_agent as the explicit harvest)
  // lives in the spawn and wait_agent descriptions, which reach the model on
  // every request; repeating it here paid twice for one fact. The sentence that
  // survives is the one that changes behaviour rather than restating a schema.
  assert.match(text, /Each session tool carries its own contract in its description/i);
  assert.match(text, /settlement arrives exactly once, by notice or by an explicit `wait_agent`/i);
});

test("tells a child when to report QUESTION/CONFLICT without repeating the how", () => {
  resetWaitByDefault();
  const text = body().replace(/\s+/g, " ");
  assert.match(text, /Escalate before guessing/i);
  assert.ok(text.includes(INTERACTION_GUIDANCE.replace(/\s+/g, " ")));
  assert.match(
    text,
    /report `QUESTION:` or `CONFLICT:` to the session that spawned you with `send_message`/i,
  );
  assert.match(text, /wait for its reply before continuing/i);
});

test("states the wait caps before the model asks", () => {
  resetWaitByDefault();
  const text = body().replace(/\s+/g, " ");
  assert.match(text, /Wait limits:/i);
  assert.match(text, /`job_output` waits \(`wait: true` or `match`\) default to 120000ms/i);
  assert.match(text, /refuse anything outside 1000-180000ms/i);
  assert.match(text, /`wait_agent` defaults to 300000ms/i);
  assert.match(text, /caps at 600000ms/i);
  assert.match(text, /end the turn and let the notice open your next one/i);
  assert.match(
    text,
    /Wait on a condition with `job_output\(\{ job_id, match \}\)`, never with a shell loop/i,
  );
  assert.doesNotMatch(text, /10-minute timeout/i);
});

test("wait posture is advisory and switches with waitByDefault", () => {
  const waiting = disciplineText(true).replace(/\s+/g, " ");
  const async = disciplineText(false).replace(/\s+/g, " ");
  assert.match(
    waiting,
    /when a spawn leaves no independent work to advance, wait with `wait_agent`/i,
  );
  assert.match(async, /after a spawn, continue independent work immediately/i);
  assert.doesNotMatch(waiting, /after a spawn, continue independent work immediately/i);
  assert.doesNotMatch(async, /when a spawn leaves no independent work to advance/i);
  // Both remain advice: neither forbids the opposite choice.
  assert.match(waiting, /otherwise keep working and let the settlement notice reach you/i);
  assert.match(async, /reserve `wait_agent` for the next step that truly depends on that child/i);
  setWaitByDefault(true);
  assert.equal(section().text(), disciplineText(true));
});

test("states the fixed foreground budget and its two consequences", () => {
  const text = disciplineText();
  assert.match(text, /foreground budget is 60 seconds and cannot be raised/);
  assert.match(text, /`timeoutMs` is\s+ignored/);
  assert.match(text, /result says `promoted`: that is your own mistake/);
  assert.match(text, /Do not wrap commands in `timeout`/);
  assert.doesNotMatch(text, /promotion warning is a fallback/);
  assert.doesNotMatch(text, /Raise the limit on purpose/);
});

test("tiers discipline output for root, coordinator, and worker sessions", () => {
  resetWaitByDefault();
  const worker = disciplineText(true, true, { tier: "worker" });
  const coordinator = disciplineText(true, true, { tier: "coordinator" });
  const root = disciplineText(true, true, { tier: "root" });

  assert.match(worker, /## Work discipline/);
  assert.match(worker, /## Background work/);
  assert.match(worker, /## Tool use/);
  assert.match(worker, /Escalate before guessing/);
  for (const leadOnly of [/## Dispatch mechanics/, /## Team coordination/]) {
    assert.doesNotMatch(worker, leadOnly);
    assert.match(coordinator, leadOnly);
    assert.match(root, leadOnly);
  }

  const enabled = teamSection(true);
  const workerContext = {
    agent: { id: "child-1", session: { header: { parentSession: "root-1", delegationDepth: 1 } } },
    toolSet: { view: () => new Map([["bash", {}]]) },
  };
  assert.doesNotMatch(enabled.text(workerContext), /## Team coordination/);
  assert.doesNotMatch(enabled.text(workerContext), /## Dispatch mechanics/);
});

test("keeps a byte budget so scheduler discipline stays concise", () => {
  const bytes = Buffer.byteLength(disciplineText(false));
  assert.ok(bytes <= 7168, `discipline grew to ${bytes} bytes; keep mechanics concise`);
});
