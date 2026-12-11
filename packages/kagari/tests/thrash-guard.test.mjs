import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../lib/plugins/thrash-guard/index.js";

function makeHarness(config = {}) {
  const listeners = new Map();
  const ctx = {
    effect(run) {
      const dispose = run();
      return typeof dispose === "function" ? dispose : () => {};
    },
    on(event, fn) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
  };
  apply(ctx, config);
  const post = listeners.get("tools/post-execute");
  const preStep = listeners.get("agent/pre-step");
  return {
    post: (exec, result) => post(exec, result, async () => ({ kind: "accept" })),
    preStep: (event) => preStep(event, async () => ({ kind: "enter", messages: [] })),
  };
}

test("thrash-guard reminds on repeated command-family failures and resets on success or user input", async () => {
  const h = makeHarness({ cmdFailStreak: 3 });
  const agent = { id: "a1" };
  const failBash = () =>
    h.post(
      { name: "bash", arguments: { command: "pnpm test" }, agent },
      {
        isError: false,
        value: { exitCode: 1 },
        content: [{ type: "text", text: "FAIL tests/foo.test.mjs:12:4 AssertionError" }],
      },
    );

  assert.equal((await failBash()).additionalContexts, undefined);
  assert.equal((await failBash()).additionalContexts, undefined);
  const third = await failBash();
  assert.equal(third.kind, "accept");
  assert.equal(third.additionalContexts?.length, 1);
  assert.match(third.additionalContexts[0].content[0].text, /pnpm test.*failed 3 times/);
  assert.match(
    third.additionalContexts[0].content[0].text,
    /never trade the goal for an easier substitute/,
  );

  // Passing command resets the streak.
  await h.post(
    { name: "bash", arguments: { command: "pnpm test" }, agent },
    { isError: false, value: { exitCode: 0 }, content: [{ type: "text", text: "ok" }] },
  );
  assert.equal((await failBash()).additionalContexts, undefined);

  // User prompt resets the streak too.
  await failBash();
  await h.preStep({ agent, messages: [{ source: { kind: "user" } }] });
  assert.equal((await failBash()).additionalContexts, undefined);
});

test("thrash-guard detects same-file edit-fail churn without blocking", async () => {
  const h = makeHarness({ editFailStreak: 3, cmdFailStreak: 10 });
  const agent = { id: "a2" };
  for (let i = 0; i < 3; i += 1) {
    await h.post(
      { name: "edit", arguments: { path: "src/app.ts" }, agent },
      { isError: false, content: [{ type: "text", text: "edited" }] },
    );
  }
  const decision = await h.post(
    { name: "bash", arguments: { command: "pnpm typecheck" }, agent },
    { isError: false, value: { exitCode: 1 }, content: [{ type: "text", text: "TS2322" }] },
  );
  assert.equal(decision.kind, "accept");
  assert.ok(decision.additionalContexts?.length >= 1);
  assert.match(
    decision.additionalContexts[0].content[0].text,
    /src\/app\.ts.*edited 3 times without a passing check/,
  );
});

test("thrash-guard detects consecutive tool errors and clears on a non-error call", async () => {
  const h = makeHarness({ toolErrorStreak: 3 });
  const agent = { id: "a3" };
  const errCall = () =>
    h.post(
      { name: "edit", arguments: { path: "x.ts" }, agent },
      { isError: true, content: [{ type: "text", text: "target not found" }] },
    );

  assert.equal((await errCall()).additionalContexts, undefined);
  assert.equal((await errCall()).additionalContexts, undefined);
  const third = await errCall();
  assert.equal(third.additionalContexts?.length, 1);
  assert.match(third.additionalContexts[0].content[0].text, /3 consecutive tool errors/);

  // Non-error call resets.
  await h.post(
    { name: "read", arguments: { path: "x.ts" }, agent },
    { isError: false, content: [{ type: "text", text: "content" }] },
  );
  assert.equal((await errCall()).additionalContexts, undefined);
});

test("thrash-guard ignores read-only git/ls inspection commands and groups piped test failures", async () => {
  const h = makeHarness({ editFailStreak: 3, cmdFailStreak: 3 });
  const agent = { id: "a4" };

  const failTest = (cmd) =>
    h.post(
      { name: "bash", arguments: { command: cmd }, agent },
      {
        isError: false,
        value: { exitCode: 1 },
        content: [{ type: "text", text: "AssertionError: boom" }],
      },
    );
  const okReadOnly = (cmd) =>
    h.post(
      { name: "bash", arguments: { command: cmd }, agent },
      { isError: false, value: { exitCode: 0 }, content: [{ type: "text", text: "clean" }] },
    );
  const editFile = () =>
    h.post(
      { name: "edit", arguments: { path: "src/broken.ts" }, agent },
      { isError: false, content: [{ type: "text", text: "ok" }] },
    );

  // Interleave read-only `git diff` / `git status` between edits and piped failing test runs.
  await editFile();
  await failTest("pnpm test | tail -n 40");
  await okReadOnly("git diff --stat");
  await editFile();
  await failTest("pnpm test | head -n 30");
  await okReadOnly("git status");
  await editFile();
  const third = await failTest("pnpm test");

  // Neither cmdFailCount nor editsSincePass was wiped by `git diff` / `git status`.
  assert.equal(third.kind, "accept");
  const texts = (third.additionalContexts ?? []).map((c) => c.content[0].text).join("\n");
  assert.match(texts, /pnpm test.*failed 3 times/);
  assert.match(texts, /src\/broken\.ts.*edited 3 times without a passing check/);
});

test("thrash-guard detects repeated non-blocking job_output and list_agents polling loops", async () => {
  const h = makeHarness({ pollStreak: 3 });
  const agent = { id: "a5" };

  const pollJob = (jobId, extraArgs = {}, status = "running") =>
    h.post(
      { name: "job_output", arguments: { job_id: jobId, ...extraArgs }, agent },
      { isError: false, value: { job: { id: jobId, status }, text: "" } },
    );

  // Reading three different running jobs once each is not a polling loop.
  assert.equal((await pollJob("j1")).additionalContexts, undefined);
  assert.equal((await pollJob("j2")).additionalContexts, undefined);
  assert.equal((await pollJob("j3")).additionalContexts, undefined);

  // Polling the same running job 3 times without wait/match triggers the advisory brake.
  assert.equal((await pollJob("j1")).additionalContexts, undefined);
  const thirdJobPoll = await pollJob("j1");
  assert.equal(thirdJobPoll.additionalContexts?.length, 1);
  assert.match(
    thirdJobPoll.additionalContexts[0].content[0].text,
    /Polled `job_output\(j1\)` 3 times.*wait: true/,
  );

  // Blocking wait resets the poll streak.
  assert.equal((await pollJob("j1", { wait: true })).additionalContexts, undefined);
  assert.equal((await pollJob("j1")).additionalContexts, undefined);

  // Repeated list_agents while a child is running triggers agent-wait guidance.
  const pollRoster = () =>
    h.post(
      { name: "list_agents", arguments: {}, agent },
      { isError: false, value: [{ kind: "child", id: "c1", status: "running" }] },
    );
  assert.equal((await pollRoster()).additionalContexts, undefined);
  assert.equal((await pollRoster()).additionalContexts, undefined);
  const thirdRoster = await pollRoster();
  assert.equal(thirdRoster.additionalContexts?.length, 1);
  assert.match(
    thirdRoster.additionalContexts[0].content[0].text,
    /Polled `list_agents` 3 times.*wait_agent/,
  );

  // Substantive tool call clears poll streaks.
  await h.post(
    { name: "read", arguments: { file_path: "README.md" }, agent },
    { isError: false, content: [{ type: "text", text: "ok" }] },
  );
  assert.equal((await pollRoster()).additionalContexts, undefined);
});

test("thrash-guard escalates to consult subagent on sustained L0/L1 failure streaks and upward for L2 workers", async () => {
  const h = makeHarness({
    cmdFailStreak: 2,
    escalationRole: "consult",
    escalationModel: "strong/model",
    escalationAfterAlerts: 2,
  });
  const lead = { id: "lead-1", session: { header: {} } };
  const failCmd = (agent) =>
    h.post(
      { name: "bash", arguments: { command: "pnpm test" }, agent },
      {
        isError: false,
        value: { exitCode: 1 },
        content: [{ type: "text", text: "AssertionError" }],
      },
    );

  // First alert at count=2: brake only, no escalation yet.
  await failCmd(lead);
  const firstAlert = await failCmd(lead);
  assert.equal(firstAlert.additionalContexts?.length, 1);
  assert.doesNotMatch(firstAlert.additionalContexts[0].content[0].text, /subagent\(/);

  // Second alert at count=4: brake + consult escalation hint (with configured model).
  await failCmd(lead);
  const secondAlert = await failCmd(lead);
  const texts = (secondAlert.additionalContexts ?? []).map((c) => c.content[0].text).join("\n");
  assert.match(texts, /subagent\(\{ role: "consult", model: "strong\/model"/);
  assert.match(texts, /anti-lossy handoff/);

  // Passing check resets escalation latch so a future unrelated failure cycle can escalate again.
  await h.post(
    { name: "bash", arguments: { command: "pnpm test" }, agent: lead },
    { isError: false, value: { exitCode: 0 }, content: [{ type: "text", text: "ok" }] },
  );

  // L2 worker (has parentSession): receives upward send_message guidance instead of subagent().
  const worker = { id: "worker-1", session: { header: { parentSession: "lead-1" } } };
  for (let i = 0; i < 3; i += 1) await failCmd(worker);
  const workerSecond = await failCmd(worker);
  const workerTexts = (workerSecond.additionalContexts ?? [])
    .map((c) => c.content[0].text)
    .join("\n");
  assert.match(workerTexts, /send_message.*QUESTION:/);
  assert.doesNotMatch(workerTexts, /subagent\(/);

  // Empty escalationRole disables escalation completely.
  const disabled = makeHarness({ cmdFailStreak: 2, escalationRole: "", escalationAfterAlerts: 1 });
  await disabled.post(
    { name: "bash", arguments: { command: "pnpm test" }, agent: lead },
    { isError: false, value: { exitCode: 1 }, content: [{ type: "text", text: "fail" }] },
  );
  const noEsc = await disabled.post(
    { name: "bash", arguments: { command: "pnpm test" }, agent: lead },
    { isError: false, value: { exitCode: 1 }, content: [{ type: "text", text: "fail" }] },
  );
  const noEscText = (noEsc.additionalContexts ?? []).map((c) => c.content[0].text).join("\n");
  assert.doesNotMatch(noEscText, /subagent\(/);
});

test("thrash-guard does not reset failure or edit streaks on background, promoted, or held bash results", async () => {
  const h = makeHarness({ cmdFailStreak: 3, editFailStreak: 3 });
  const agent = { id: "a6" };
  const failTest = () =>
    h.post(
      { name: "bash", arguments: { command: "pnpm test" }, agent },
      {
        isError: false,
        value: { kind: "foreground", exitCode: 1 },
        content: [{ type: "text", text: "AssertionError: still failing" }],
      },
    );
  const editFile = () =>
    h.post(
      { name: "edit", arguments: { path: "src/core.ts" }, agent },
      { isError: false, content: [{ type: "text", text: "edited" }] },
    );

  await editFile();
  await failTest();
  // Background launch must NOT reset streaks.
  await h.post(
    { name: "bash", arguments: { command: "pnpm test", run_in_background: true }, agent },
    { isError: false, value: { kind: "background", jobId: "j1", cwd: "/w" }, content: [] },
  );
  await editFile();
  await failTest();
  // Promoted and held results must NOT reset streaks either.
  await h.post(
    { name: "bash", arguments: { command: "pnpm test" }, agent },
    {
      isError: false,
      value: { kind: "promoted", jobId: "j2", cwd: "/w", timeoutMs: 60000, output: "" },
      content: [],
    },
  );
  await h.post(
    { name: "bash", arguments: { command: "rm -rf tmp" }, agent },
    { isError: false, value: { kind: "held", jobId: "j3" }, content: [] },
  );
  await editFile();
  const third = await failTest();
  const texts = (third.additionalContexts ?? []).map((c) => c.content[0].text).join("\n");
  assert.match(texts, /pnpm test.*failed 3 times/);
  assert.match(texts, /src\/core\.ts.*edited 3 times without a passing check/);

  // Explicit foreground exitCode === 0 resets cleanly.
  await h.post(
    { name: "bash", arguments: { command: "pnpm test" }, agent },
    {
      isError: false,
      value: { kind: "foreground", exitCode: 0 },
      content: [{ type: "text", text: "pass" }],
    },
  );
  assert.equal((await failTest()).additionalContexts, undefined);
});

test("thrash-guard detects repeated job_list polling for structured Wave N output", async () => {
  const h = makeHarness({ pollStreak: 2 });
  const agent = { id: "a7" };
  const liveList = {
    isError: false,
    value: {
      jobs: [{ id: "j-live", status: "running" }],
      total: 1,
      omittedFinished: 0,
      status: "all",
    },
    content: [],
  };
  const first = await h.post({ name: "job_list", arguments: {}, agent }, liveList);
  assert.equal(first.additionalContexts, undefined);
  const second = await h.post({ name: "job_list", arguments: {}, agent }, liveList);
  const text = (second.additionalContexts ?? []).map((c) => c.content[0].text).join("\n");
  assert.match(text, /Polled `job_list` 2 times/);
});

test("thrash-guard defaults to threshold 3 matching the constitution's three-strike rule", async () => {
  const h = makeHarness();
  const agent = { id: "a-default" };
  const errCall = () =>
    h.post(
      { name: "edit", arguments: { path: "default.ts" }, agent },
      { isError: true, content: [{ type: "text", text: "oldString not found" }] },
    );
  assert.equal((await errCall()).additionalContexts, undefined);
  assert.equal((await errCall()).additionalContexts, undefined);
  const third = await errCall();
  assert.equal(third.additionalContexts?.length, 1);
  assert.match(third.additionalContexts[0].content[0].text, /3 consecutive tool errors/);
});
