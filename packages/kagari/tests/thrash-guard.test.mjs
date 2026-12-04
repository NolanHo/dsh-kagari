import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../presets/kagari/plugins/thrash-guard/index.js";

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
