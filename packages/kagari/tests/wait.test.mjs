import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply as applyAdmission } from "../presets/kagari/plugins/admission/index.js";
import { apply as applyWait } from "../presets/kagari/plugins/wait/index.js";

const agent = { id: "agent-1", session: { header: { id: "session-1" } } };
const exec = (signal) => ({
  agent,
  callId: "call-1",
  signal: signal ?? new AbortController().signal,
});

function harness(options = {}) {
  const tools = new Map();
  const jobs = [];
  const runs = [];
  let index = 0;
  // The wait row injects the admission service; every harness provides the
  // judgement it wants.
  const ctx = {
    kagariAdmission: { judge: options.judge ?? (() => undefined) },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
    },
    workingDirectory: { ensure: async () => options.cwd ?? process.cwd() },
    shellEnv: { collect: () => ({}) },
    get(name) {
      return name === "jobs"
        ? {
            start() {
              jobs.push("start");
            },
          }
        : undefined;
    },
    shell: {
      resolve(request) {
        return {
          ...request,
          timeoutMs: request.timeoutMs ?? 120_000,
          workdir: request.workdir ?? process.cwd(),
        };
      },
      async execute(spec) {
        runs.push(spec);
        const planned = options.results?.[Math.min(index, options.results.length - 1)];
        index += 1;
        const throws =
          options.throwOnExecute === true ||
          options.throwOnExecuteIndex === index - 1 ||
          options.throwOnExecuteIndices?.includes(index - 1) === true;
        if (throws) {
          throw new Error("probe failed to start");
        }
        const value = planned ?? { exitCode: 0, stdout: "", stderr: "" };
        const delay = value.delayMs ?? 0;
        // Emulate the executor: a probe still running at its resolved deadline
        // is killed and reports timedOut instead of its planned output. A probe
        // marked `ignoreTimeout` answers anyway, which is how a real executor can
        // hand back output a moment after the deadline.
        const killed = delay > spec.timeoutMs && value.ignoreTimeout !== true;
        if (options.clock !== undefined) {
          options.clock.advance(delay);
        } else if (delay > 0) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(delay, spec.timeoutMs)));
        }
        return {
          result: async () => ({
            exitCode: killed || value.exitCode === null ? null : (value.exitCode ?? 0),
            signal: killed ? "SIGTERM" : (value.signal ?? null),
            timedOut: killed || value.timedOut === true || value.forceTimedOut === true,
            aborted: value.aborted === true,
            timeoutMs: spec.timeoutMs,
            stdout: { text: killed ? "" : (value.stdout ?? ""), truncated: false },
            stderr: { text: value.stderr ?? "", truncated: false },
          }),
        };
      },
    },
  };
  applyWait(ctx);
  return { tools, jobs, runs };
}

/** Run `body` with `Date.now` following an explicit clock, so the probe loop's
 * budget arithmetic is exact instead of raced against real timers. */
async function withClock(body) {
  const base = Date.now();
  const realNow = Date.now;
  const clock = {
    elapsed: 0,
    advance(ms) {
      clock.elapsed += ms;
    },
  };
  Date.now = () => base + clock.elapsed;
  try {
    return await body(clock);
  } finally {
    Date.now = realNow;
  }
}

/** Summarize a wait outcome for an assertion message about a probe that never
 * ran: the outcome is the evidence for why the probe was never consulted. */
function describeOutcome(out) {
  return (
    `outcome: satisfied=${out.satisfied} timedOut=${out.timedOut} ` +
    `unlessMatched=${out.unlessMatched} unlessUnanswered=${out.unlessUnanswered} ` +
    `attempts=${out.attempts}`
  );
}

test("waits for a file to reach a line count", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-wait-"));
  try {
    writeFileSync(join(dir, "run.log"), "step: 1\n");
    const h = harness({ cwd: dir });
    const pending = h.tools.get("wait_for").execute(
      {
        condition: { kind: "file", path: "run.log", minLines: 3 },
        timeout_ms: 5_000,
        interval_ms: 250,
      },
      exec(),
    );
    setTimeout(() => appendFileSync(join(dir, "run.log"), "step: 2\nstep: 3\n"), 100);
    const out = await pending;
    assert.equal(out.satisfied, true);
    assert.equal(out.timedOut, false);
    assert.equal(out.aborted, false);
    assert.equal(out.kind, "file");
    // Only the outcome is asserted here: whether the file had already grown by
    // the first observation is a wall-clock race (under load the 100ms append can
    // land first), and cross-poll progress is asserted exactly by the command
    // tests, whose probes are scripted rather than timed.
    assert.ok(out.waitedMs >= 0);
    assert.equal(out.last.exists, true);
    assert.ok(out.last.lineCount >= 3);
    assert.match(h.tools.get("wait_for").output.render({}, out)[0].text, /satisfied/);
    assert.deepEqual(h.jobs, [], "wait_for must not create a job");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waits for a literal substring and an absolute path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-wait-"));
  try {
    const file = join(dir, "probe.txt");
    writeFileSync(file, "warming up\n");
    const h = harness({ cwd: tmpdir() });
    const pending = h.tools.get("wait_for").execute(
      {
        condition: { kind: "file", path: file, contains: "READY" },
        timeout_ms: 5_000,
        interval_ms: 250,
      },
      exec(),
    );
    setTimeout(() => appendFileSync(file, "READY\n"), 100);
    const out = await pending;
    assert.equal(out.satisfied, true);
    assert.equal(out.last.path, file);
    assert.ok(out.last.bytes >= "warming up\nREADY\n".length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waits for a path to disappear", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-wait-"));
  try {
    const file = join(dir, "lock");
    writeFileSync(file, "");
    const h = harness({ cwd: dir });
    const pending = h.tools.get("wait_for").execute(
      {
        condition: { kind: "file", path: "lock", exists: false },
        timeout_ms: 5_000,
        interval_ms: 250,
      },
      exec(),
    );
    setTimeout(() => unlinkSync(file), 100);
    const out = await pending;
    assert.equal(out.satisfied, true);
    assert.equal(out.last.exists, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reports a timeout for a file that never appears", async () => {
  const h = harness({ cwd: tmpdir() });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "file", path: "kagari-wait-definitely-missing.log" },
      timeout_ms: 300,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, false);
  assert.equal(out.timedOut, true);
  assert.equal(out.aborted, false);
  assert.ok(out.attempts >= 1);
  assert.equal(out.last.exists, false);
  assert.match(h.tools.get("wait_for").output.render({}, out)[0].text, /timed out/);
});

test("aborts a wait through the execution signal", async () => {
  const h = harness({ cwd: tmpdir() });
  const controller = new AbortController();
  const pending = h.tools.get("wait_for").execute(
    {
      condition: { kind: "file", path: "kagari-wait-missing.log" },
      timeout_ms: 5_000,
      interval_ms: 250,
    },
    exec(controller.signal),
  );
  setTimeout(() => controller.abort(), 60);
  const out = await pending;
  assert.equal(out.satisfied, false);
  assert.equal(out.aborted, true);
  assert.equal(out.timedOut, false);
});

test("waits for a probe command exit code and reports its output", async () => {
  const results = [
    { exitCode: 1, stdout: "step: 1\n" },
    { exitCode: 1, stdout: "step: 2\n" },
    { exitCode: 0, stdout: "step: 3\n" },
  ];
  const h = harness({ results });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "grep -c step: /tmp/run.log", expectExit: 0 },
      timeout_ms: 5_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
  assert.equal(out.attempts, 3);
  assert.equal(out.last.exitCode, 0);
  assert.match(out.last.stdoutTail, /step: 3/);
  assert.equal(h.runs.length, 3);
  assert.ok(
    h.runs[0].timeoutMs <= 5_000 && h.runs[0].timeoutMs > 4_000,
    `each probe is bounded by the remaining wait budget, got ${h.runs[0].timeoutMs}`,
  );
  assert.deepEqual(h.jobs, []);
});

test("waits for a probe command stdout regex", async () => {
  const h = harness({
    results: [
      { exitCode: 1, stdout: "waiting\n" },
      { exitCode: 3, stdout: "ready now\n" },
    ],
  });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", expectRegex: "^ready" },
      timeout_ms: 5_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
  assert.equal(out.attempts, 2);
  assert.equal(out.last.exitCode, 3);
});

test("matches an anchored pattern against newline-terminated stdout", async () => {
  // Repro: `print()`/`echo` end the stream with a newline, and `^200$` is the
  // natural way to say "exactly this value" — it must not need a whitespace
  // escape hatch to match a healthy probe.
  const h = harness({ results: [{ exitCode: 0, stdout: "200\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "probe healthz", expectRegex: "^200$" },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
  assert.equal(out.attempts, 1);
  assert.equal(out.last.stdoutTail, "200\n", "the observation keeps the raw output");
});

test("folds whitespace before matching a literal substring", async () => {
  const h = harness({
    results: [
      { exitCode: 0, stdout: "warming\n" },
      { exitCode: 0, stdout: "status:\n  ready\n" },
    ],
  });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", contains: "status: ready" },
      timeout_ms: 2_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
  assert.equal(out.attempts, 2);
});

test("folds the expected substring the same way as the output", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "status: ready\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", contains: "  status:\n ready  " },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
});

test("folding the needle does not turn a miss into a match", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "status\nready\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", contains: "  status:\n ready  " },
      timeout_ms: 300,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, false, 'the folded needle is "status: ready", not "status ready"');
  assert.equal(out.timedOut, true);
});

test("keeps the needle edge whitespace as a boundary", async () => {
  const delimited = harness({ results: [{ exitCode: 0, stdout: "HTTP 1200\n" }] });
  const missed = await delimited.tools.get("wait_for").execute(
    {
      condition: {
        kind: "command",
        command: 'curl -s -o /dev/null -w "%{http_code}" http://x/',
        contains: " 200 ",
      },
      timeout_ms: 300,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(missed.satisfied, false, 'the tail of "1200" must not satisfy a delimited 200');
  assert.equal(missed.timedOut, true);

  const edge = harness({ results: [{ exitCode: 0, stdout: "200\n" }] });
  const hit = await edge.tools.get("wait_for").execute(
    {
      condition: {
        kind: "command",
        command: 'curl -s -o /dev/null -w "%{http_code}" http://x/',
        contains: " 200 ",
      },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(hit.satisfied, true, "the edge of the output still counts as a delimiter");
});

test("keeps a pattern that targets raw whitespace matching", async () => {
  // Backward compatibility: a caller's pattern may describe the text as printed
  // (its own newline, tab, or run of spaces) rather than the folded form.
  const newline = harness({ results: [{ exitCode: 0, stdout: "ready\n" }] });
  const rawNewline = await newline.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", expectRegex: "ready\n" },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(rawNewline.satisfied, true);
  assert.equal(rawNewline.attempts, 1);

  const columns = harness({ results: [{ exitCode: 0, stdout: "READY   1\n" }] });
  const rawColumns = await columns.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "kubectl get pod -o wide", expectRegex: "READY {3}1" },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(
    rawColumns.satisfied,
    true,
    "a run of spaces in the pattern still matches the printed columns",
  );

  const tabbed = harness({ results: [{ exitCode: 0, stdout: "a\tb\n" }] });
  const rawTab = await tabbed.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", expectRegex: "a\tb" },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(rawTab.satisfied, true);
});

test("does not let a pattern cross a line break", async () => {
  // The trim covers the trailing newline only: collapsing line breaks inside the
  // text would let `.` reach the next line and release a pending wait early.
  const h = harness({ results: [{ exitCode: 0, stdout: "status: pending\nnode ready\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", expectRegex: "^status: .*ready" },
      timeout_ms: 300,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, false, '".*" must not reach across the line break');
  assert.equal(out.timedOut, true);
});

test("matches a multi-line pattern while ignoring the trailing newline", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "status:\n  ready\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", expectRegex: "^status:\n  ready$" },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
  assert.equal(out.attempts, 1);
});

test("keeps literal matching case-sensitive", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "READY\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", contains: "ready" },
      timeout_ms: 300,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, false);
  assert.equal(out.timedOut, true);
});

test("treats a lone exit code as the whole predicate", async () => {
  const ok = harness({ results: [{ exitCode: 0, stdout: "noise\n" }] });
  const satisfied = await ok.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "grep -q ready state" },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(satisfied.satisfied, true);
  assert.equal(satisfied.attempts, 1);

  const notOk = harness({ results: [{ exitCode: 3, stdout: "ready\n" }] });
  const timedOut = await notOk.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "grep -q ready state" },
      timeout_ms: 300,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(timedOut.satisfied, false);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.last.exitCode, 3);
});

test("requires every stated command clause to hold, including contains", async () => {
  const h = harness({ results: [{ exitCode: 1, stdout: "ready\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: {
        kind: "command",
        command: "cat state",
        expectExit: 1,
        expectRegex: "^ready$",
        contains: "ready",
      },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
  assert.equal(out.attempts, 1);
});

test("a satisfied pattern does not excuse an unsatisfied literal clause", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "ready\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: {
        kind: "command",
        command: "cat state",
        expectExit: 0,
        expectRegex: "^ready$",
        contains: "healthy",
      },
      timeout_ms: 300,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, false, "every stated clause must hold, not just one of them");
  assert.equal(out.timedOut, true);
});

test("requires every stated command clause to hold", async () => {
  const h = harness({ results: [{ exitCode: 1, stdout: "ready\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", expectExit: 0, expectRegex: "^ready" },
      timeout_ms: 300,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, false);
  assert.equal(out.timedOut, true);
  assert.equal(out.last.exitCode, 1);
  assert.match(out.last.stdoutTail, /ready/);
});

test("keeps polling when a probe command cannot start", async () => {
  const h = harness({ throwOnExecute: true });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "missing-binary" },
      timeout_ms: 300,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, false);
  assert.equal(out.timedOut, true);
  assert.match(out.last.stderrTail, /probe failed to start/);
});

test("waits for a pid to exit and times out on a live pid", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 50)"], { stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  const exited = harness();
  const goneOut = await exited.tools.get("wait_for").execute(
    {
      condition: { kind: "pid", pid: child.pid },
      timeout_ms: 5_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(goneOut.satisfied, true);
  assert.equal(goneOut.last.pid, child.pid);
  assert.equal(goneOut.last.alive, false);

  const live = harness();
  const liveOut = await live.tools.get("wait_for").execute(
    {
      condition: { kind: "pid", pid: process.pid },
      timeout_ms: 300,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(liveOut.satisfied, false);
  assert.equal(liveOut.timedOut, true);
  assert.equal(liveOut.last.alive, true);
});

test("sleeps through a scheduler-owned delay", async () => {
  const h = harness();
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "sleep", ms: 150 },
      timeout_ms: 5_000,
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
  assert.equal(out.attempts, 1);
  assert.ok(out.waitedMs >= 150);
  assert.equal(out.last.ms, 150);

  const bounded = harness();
  const boundedOut = await bounded.tools.get("wait_for").execute(
    {
      condition: { kind: "sleep", ms: 5_000 },
      timeout_ms: 200,
    },
    exec(),
  );
  assert.equal(boundedOut.satisfied, false);
  assert.equal(boundedOut.timedOut, true);
  assert.ok(boundedOut.waitedMs < 1_000);
});

test("stops when the unless guard is satisfied before the condition", async () => {
  // The producer dies while the awaited log line never appears: the wait must
  // end with that fact instead of burning the whole budget.
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60)"], { stdio: "ignore" });
  const h = harness({ results: [{ exitCode: 1, stdout: "" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: 'grep -c "step: 12" run.log', expectExit: 0 },
      unless: { kind: "pid", pid: child.pid },
      timeout_ms: 5_000,
      interval_ms: 40,
    },
    exec(),
  );
  assert.equal(out.satisfied, false);
  assert.equal(out.unlessMatched, true);
  assert.equal(out.timedOut, false);
  assert.equal(out.aborted, false);
  assert.equal(out.unlessLast.pid, child.pid);
  assert.equal(out.unlessLast.alive, false);
  assert.ok(out.waitedMs < 5_000);
  assert.equal(
    out.last.exitCode,
    1,
    "the condition observation survives next to the guard observation",
  );
  assert.match(h.tools.get("wait_for").output.render({}, out)[0].text, /unless/);
  assert.equal(h.tools.get("wait_for").output.presentationMeta({}, out).unlessMatched, true);
});

test("a condition that becomes true shortly after a poll does not wait the full interval", async () => {
  // The default interval is 5s. Polling at the floor first and backing off means
  // a short wait resolves in a few hundred milliseconds instead of five seconds.
  const dir = mkdtempSync(join(tmpdir(), "wait-adaptive-"));
  const target = join(dir, "ready");
  setTimeout(() => writeFileSync(target, "ok"), 400);
  const h = harness();
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "file", path: target, exists: true },
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
  assert.ok(out.waitedMs < 2_000, `expected a fast resolve, waited ${out.waitedMs}ms`);
  rmSync(dir, { recursive: true, force: true });
});

test("producer declares liveness with the natural polarity", async () => {
  // A wait on a dead producer can never be satisfied: `producer` states what
  // must stay alive, so the wait ends as soon as that thing is gone.
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60)"], { stdio: "ignore" });
  const h = harness({ results: [{ exitCode: 1, stdout: "" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: 'grep -c "step: 12" run.log', expectExit: 0 },
      producer: { kind: "pid", pid: child.pid },
      timeout_ms: 5_000,
      interval_ms: 40,
    },
    exec(),
  );
  assert.equal(out.satisfied, false);
  assert.equal(out.unlessMatched, true, "reported through the guard fields it maps to");
  assert.equal(out.timedOut, false);
  assert.ok(out.waitedMs < 5_000);
});

test("a command producer is inverted, so exit 0 means still alive", async () => {
  const h = harness({
    results: [
      { exitCode: 1, stdout: "" },
      { exitCode: 0, stdout: "ALIVE" },
    ],
  });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "file", path: "never-appears.log", exists: true },
      producer: {
        kind: "command",
        command: "pgrep -f tinker-gateway",
        host: "worker-1.example.test",
      },
      // A ceiling for a broken implementation, not a deadline: the guard answers
      // on its first call. A 300ms budget was small enough for a slow first
      // condition probe to spend it, which ended the wait before the guard ran.
      timeout_ms: 5_000,
      interval_ms: 20,
    },
    exec(),
  );
  // A file condition never touches the shell, so an empty `runs` is legitimate
  // behavior for the wait and says nothing about the producer wrapper. Assert
  // the guard ran before reading `.command`, so a broken implementation fails
  // as a statement about the guard instead of a TypeError on `undefined`.
  const guardRun = h.runs.at(-1);
  assert.ok(
    guardRun !== undefined,
    `the producer guard never ran: ${h.runs.length} shell execution(s) recorded, but a command producer must be consulted on the first poll (${describeOutcome(out)})`,
  );
  // The wrapper flips the status, so the caller never writes the negation.
  assert.match(
    guardRun.command,
    /then false; else true; fi/,
    "a command producer must invert the probe status; the guard ran the bare command",
  );
  assert.match(guardRun.command, /pgrep -f tinker-gateway/);
  assert.equal(out.unlessMatched, true, "exit 0 meant alive, which is not a match");
  assert.equal(out.satisfied, false);
});

test("producer inherits the condition host so the machine is named once", async () => {
  const h = harness({
    results: [
      { exitCode: 1, stdout: "" },
      { exitCode: 0, stdout: "ALIVE" },
    ],
  });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "true", host: "worker-1.example.test" },
      producer: { kind: "process", pattern: "tinker-gateway" },
      // Same ceiling as the inversion case: the guard answers on its first call.
      timeout_ms: 5_000,
      interval_ms: 20,
    },
    exec(),
  );
  // The guard is not the last run here: a guard hit makes the wait re-read the
  // condition, and that re-read is itself a shell execution on the same host. A
  // `.at(-1)` lookup therefore asserted the inheritance against the re-read and
  // would pass even if the producer never inherited the host. Select the guard's
  // own process probe instead.
  const guardRun = h.runs.find((run) => run.command.includes("KAGARI_PROCESS_PROBE"));
  assert.ok(
    guardRun !== undefined,
    `the producer guard never ran: ${h.runs.length} shell execution(s) recorded, none of them the process probe for tinker-gateway (${describeOutcome(out)})`,
  );
  assert.match(
    guardRun.command,
    /worker-1\.example\.test/,
    "the producer probe runs on the condition host",
  );
});

test("producer and unless cannot both be supplied", async () => {
  const h = harness();
  await assert.rejects(
    () =>
      h.tools.get("wait_for").execute(
        {
          condition: { kind: "pid", pid: 1 },
          unless: { kind: "pid", pid: 2 },
          producer: { kind: "pid", pid: 3 },
          timeout_ms: 100,
        },
        exec(),
      ),
    /either "producer" or "unless"/,
  );
});

test("gives up when the unless guard cannot answer", async () => {
  // An unreachable host answers nothing. Three dead guard probes must end the
  // wait: an unobservable exit condition must not consume the whole budget.
  const h = harness({
    results: [{ exitCode: 1, stdout: "" }],
    throwOnExecuteIndices: [1, 3, 5],
  });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: 'grep -c "step: 12" run.log', expectExit: 0 },
      unless: { kind: "command", command: 'ssh host "pgrep trainer"', contains: "GONE" },
      // Only long enough to outlast three polls: with the classification broken
      // the case fails in seconds instead of burning the ceiling.
      timeout_ms: 5_000,
      interval_ms: 10,
    },
    exec(),
  );
  assert.equal(out.satisfied, false);
  assert.equal(out.unlessUnanswered, true);
  assert.equal(out.unlessMatched, false);
  assert.equal(out.timedOut, false);
  assert.equal(out.aborted, false);
  assert.equal(out.attempts, 3, "it stops on the third dead guard probe");
  assert.ok(out.waitedMs < 5_000, "the wait does not run to its budget");
  const rendered = h.tools.get("wait_for").output.render({}, out)[0].text;
  assert.match(rendered, /could not answer/);
  assert.match(rendered, /unless: probe failed:/, "a start failure keeps the reason it failed");
  const tool = h.tools.get("wait_for");
  assert.ok(
    tool.output.schema.required.includes("unlessUnanswered"),
    "the new outcome is part of the enforced contract, not just the payload",
  );
  for (const key of tool.output.schema.required) {
    assert.ok(Object.hasOwn(out, key), `result carries the required field ${key}`);
  }
  assert.equal(h.tools.get("wait_for").output.presentationMeta({}, out).unlessUnanswered, true);
});

test("counts a transport failure as a guard that cannot answer", async () => {
  // The reported case: the guard shells out to ssh and the host is unreachable.
  // ssh exits 255 with empty stdout, which is not a check saying "not yet".
  // One entry per probe, so the stderr can only come from the guard: a single
  // reused entry would let the condition probe satisfy the assertion.
  const no = { exitCode: 1, stdout: "" };
  const sshDown = { exitCode: 255, stdout: "", stderr: "ssh: connect to host failed" };
  const h = harness({ results: [no, sshDown, no, sshDown, no, sshDown] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: 'grep -c "step: 12" run.log', expectExit: 0 },
      unless: { kind: "command", command: 'ssh host "pgrep trainer"', contains: "GONE" },
      timeout_ms: 60_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.unlessUnanswered, true);
  assert.equal(out.unlessMatched, false);
  assert.equal(out.timedOut, false);
  assert.equal(out.attempts, 3);
  assert.ok(out.waitedMs < 60_000, "it stops long before the budget");
  assert.equal(out.unlessLast.exitCode, 255);
  assert.match(
    h.tools.get("wait_for").output.render({}, out)[0].text,
    /unless: exit=255 stderr="ssh: connect to host failed"/,
  );
});

test("never counts an ordinary negative as a guard that cannot answer", async () => {
  // A guard that answers "no, still running" exits 1. Swallowing that would end
  // healthy waits early, which is worse than waiting.
  // Advances a fake clock: the poll floor is 250ms, so a real clock makes the
  // number of polls before a 700ms budget runs out depend on how long the probes
  // happen to take — under load the wait could end after two polls and fail an
  // assertion that assumes the guard answered three times.
  await withClock(async (clock) => {
    const h = harness({ clock, results: [{ delayMs: 100, exitCode: 1, stdout: "" }] });
    const out = await h.tools.get("wait_for").execute(
      {
        condition: { kind: "command", command: 'grep -c "step: 12" run.log', expectExit: 0 },
        unless: { kind: "command", command: 'ssh host "pgrep trainer"', contains: "GONE" },
        timeout_ms: 700,
        interval_ms: 250,
      },
      exec(),
    );
    assert.equal(out.unlessUnanswered, false);
    assert.equal(out.timedOut, true);
    assert.ok(out.attempts >= 3, "it kept polling with an answering guard");
  });
});

test("an answering guard breaks the streak", async () => {
  // broken, broken, answered, broken, broken: the peak run is two, so the wait
  // must keep going. Without the reset the third broken probe would end it.
  // Advances a fake clock instead of racing real timers, so the five-poll
  // sequence is exact rather than depending on scheduler drift.
  await withClock(async (clock) => {
    const no = { delayMs: 100, exitCode: 1, stdout: "" };
    const broken = { delayMs: 100, exitCode: 255, stdout: "" };
    const h = harness({
      clock,
      results: [no, broken, no, broken, no, no, no, broken, no, broken, no, no],
    });
    const out = await h.tools.get("wait_for").execute(
      {
        condition: { kind: "command", command: 'grep -c "step: 12" run.log', expectExit: 0 },
        unless: { kind: "command", command: 'ssh host "pgrep trainer"', contains: "GONE" },
        timeout_ms: 2_000,
        interval_ms: 100,
      },
      exec(),
    );
    assert.equal(out.unlessUnanswered, false, "the answering probe restarted the streak");
    assert.equal(out.timedOut, true);
  });
});

test("a guard that ate the remaining budget is the timeout, not a give-up", async () => {
  // The budget check outranks the streak: without that order the third dead
  // probe reports unlessUnanswered on a wait that simply ran out of time.
  await withClock(async (clock) => {
    const no = { exitCode: 1, stdout: "" };
    const dead = { exitCode: 255, stdout: "" };
    const slow = { delayMs: 600, exitCode: 255, stdout: "" };
    const h = harness({ clock, results: [no, dead, no, dead, no, slow] });
    const out = await h.tools.get("wait_for").execute(
      {
        condition: { kind: "command", command: "cond", expectExit: 0 },
        unless: { kind: "command", command: "guard", contains: "GONE" },
        timeout_ms: 500,
        interval_ms: 100,
      },
      exec(),
    );
    assert.equal(out.timedOut, true);
    assert.equal(out.unlessUnanswered, false);
    assert.equal(out.attempts, 3);
  });
});

test("counts a plain non-zero guard status as a broken probe", async () => {
  // grep exits 2 on a path it cannot read: that is the check failing, not a "no".
  const no = { exitCode: 1, stdout: "" };
  const badPath = { exitCode: 2, stdout: "", stderr: "grep: no such file" };
  const h = harness({ results: [no, badPath, no, badPath, no, badPath] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: 'grep -c "step: 12" run.log', expectExit: 0 },
      unless: { kind: "command", command: "grep -q DONE /absent/path", contains: "GONE" },
      timeout_ms: 5_000,
      interval_ms: 10,
    },
    exec(),
  );
  assert.equal(out.unlessUnanswered, true);
  assert.equal(out.timedOut, false);
  assert.equal(out.unlessLast.exitCode, 2);
});

test("honours the status a guard declares as its answer", async () => {
  // curl 7 is "connection refused" — a guard that declares it means the producer
  // is gone, so the declaration decides, not the band.
  const no = { exitCode: 1, stdout: "" };
  const refused = { exitCode: 7, stdout: "" };
  const h = harness({ results: [no, refused] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: 'grep -c "step: 12" run.log', expectExit: 0 },
      unless: { kind: "command", command: "curl -sf http://127.0.0.1:9/health", expectExit: 7 },
      timeout_ms: 5_000,
      interval_ms: 10,
    },
    exec(),
  );
  assert.equal(out.unlessMatched, true, "the declared status is a verdict, not a broken probe");
  assert.equal(out.unlessUnanswered, false);
});

test("a signal-killed guard never answers and never matches", async () => {
  // SIGKILL leaves no exit status. Treating that as "no" would report the
  // producer gone on the strength of a probe that said nothing.
  const no = { exitCode: 1, stdout: "" };
  const killed = { exitCode: null, signal: "SIGKILL", stdout: "GONE" };
  const h = harness({ results: [no, killed, no, killed, no, killed] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: 'grep -c "step: 12" run.log', expectExit: 0 },
      unless: { kind: "command", command: "pgrep -f trainer", contains: "GONE" },
      timeout_ms: 5_000,
      interval_ms: 10,
    },
    exec(),
  );
  assert.equal(out.unlessMatched, false, "a probe with no exit status cannot claim a match");
  assert.equal(out.unlessUnanswered, true);
  assert.equal(out.unlessLast.exitCode, null);
});

test("renders a guard give-up as its own card outcome", async () => {
  const h = harness({ results: [{ exitCode: 1, stdout: "" }] });
  const card = h.tools.get("wait_for").presentResult(
    {},
    {
      content: [],
      isError: false,
      meta: {
        kind: "command",
        satisfied: false,
        unlessUnanswered: true,
        unlessMatched: false,
        timedOut: false,
        aborted: false,
        waitedMs: 1_200,
        attempts: 3,
      },
    },
  );
  assert.equal(card.title, "Wait gave up: unless could not answer");
  assert.match(card.content[0].text, /could not answer/);
});

test("a guard that expired does not match on the output it left behind", async () => {
  // printf GONE; sleep 60 — the line is there, but the probe died before it could
  // be called an answer, so it must not end the wait as a guard hit.
  // One entry per probe, condition then guard: a two-entry plan would hand the
  // condition probe the guard's plan once the index passes the end of the list.
  const no = { exitCode: 1, stdout: "" };
  const deadGuard = { exitCode: 0, stdout: "GONE", timedOut: true };
  const h = harness({ results: [no, deadGuard, no, deadGuard, no, deadGuard] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: 'grep -c "step: 12" run.log', expectExit: 0 },
      unless: { kind: "command", command: "printf GONE; sleep 60", contains: "GONE" },
      timeout_ms: 60_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.unlessMatched, false, "a dead probe never reports a match");
  assert.equal(out.unlessUnanswered, true);
});

test("caps the wait budget at one minute", async () => {
  const h = harness({ results: [{ exitCode: 1, stdout: "" }] });
  const schema = h.tools.get("wait_for").parameters.properties.timeout_ms;
  assert.match(schema.description, /maximum 60000/);
  await assert.rejects(
    h.tools
      .get("wait_for")
      .execute({ condition: { kind: "sleep", ms: 1 }, timeout_ms: 120_000 }, exec()),
    /120000.*60000/,
  );
});

test("renders a human duration for a long wait", () => {
  const wait = harness().tools.get("wait_for");
  const meta = wait.output.presentationMeta(
    {},
    {
      kind: "file",
      satisfied: false,
      aborted: false,
      timedOut: true,
      waitedMs: 60_000,
      attempts: 2,
    },
  );
  const card = wait.presentResult({}, { content: [], isError: false, meta });
  assert.match(card.content[0].text, /60000ms \(1m 0s\)/);
});

test("stops when an unless file appears", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-wait-unless-"));
  try {
    const h = harness({ cwd: dir, results: [{ exitCode: 1, stdout: "" }] });
    const pending = h.tools.get("wait_for").execute(
      {
        condition: { kind: "command", command: "grep -q ready state" },
        unless: { kind: "file", path: "stop.flag" },
        timeout_ms: 5_000,
        interval_ms: 40,
      },
      exec(),
    );
    setTimeout(() => writeFileSync(join(dir, "stop.flag"), "stop\n"), 80);
    const out = await pending;
    assert.equal(out.unlessMatched, true);
    assert.equal(out.satisfied, false);
    assert.equal(out.unlessLast.exists, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lets a satisfied condition win over a guard that holds in the same poll", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-wait-tie-"));
  try {
    // The guard already holds, so only the ordering decides the outcome. The
    // second scripted result is what a re-read would see if the guard ran first:
    // unsatisfied, so a wrong order reports `unlessMatched` instead of success.
    writeFileSync(join(dir, "stop.flag"), "stop\n");
    const h = harness({
      cwd: dir,
      results: [
        { exitCode: 0, stdout: "ready\n" },
        { exitCode: 1, stdout: "" },
      ],
    });
    const out = await h.tools.get("wait_for").execute(
      {
        condition: { kind: "command", command: "cat state", contains: "ready" },
        unless: { kind: "file", path: "stop.flag" },
        timeout_ms: 5_000,
        interval_ms: 40,
      },
      exec(),
    );
    assert.equal(out.satisfied, true);
    assert.equal(out.unlessMatched, false);
    assert.equal(out.unlessLast, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("does not consult the guard without a budget", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "ready\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", contains: "ready" },
      unless: { kind: "command", command: "guard", expectExit: 0 },
      timeout_ms: 0,
    },
    exec(),
  );
  assert.equal(out.timedOut, true, "the documented one-observation timeout still decides");
  assert.equal(out.unlessMatched, false);
  assert.equal(h.runs.length, 1, "a zero budget runs the condition probe once and no guard");
  assert.equal(h.runs[0].command, "cat state");
});

test("charges the guard against the budget the condition left", async () => {
  await withClock(async (clock) => {
    const h = harness({
      clock,
      results: [
        { delayMs: 400, exitCode: 1, stdout: "" },
        { delayMs: 400, exitCode: 0, stdout: "stop\n" },
      ],
    });
    const out = await h.tools.get("wait_for").execute(
      {
        condition: { kind: "command", command: "cond", expectExit: 0 },
        unless: { kind: "command", command: "guard", contains: "stop" },
        timeout_ms: 500,
        interval_ms: 100,
      },
      exec(),
    );
    assert.equal(
      out.unlessMatched,
      false,
      "a guard hit that arrives past the deadline is the timeout",
    );
    assert.equal(out.timedOut, true);
    assert.equal(h.runs.length, 2, "exactly one condition probe and one guard probe");
    assert.equal(h.runs[0].timeoutMs, 500);
    assert.equal(h.runs[1].timeoutMs, 100, "the guard gets exactly what the condition left");
  });
});

test("treats a guard answer that lands past the deadline as the timeout", async () => {
  await withClock(async (clock) => {
    const h = harness({
      clock,
      results: [
        { delayMs: 400, exitCode: 1, stdout: "" },
        { delayMs: 200, exitCode: 0, stdout: "stop\n", ignoreTimeout: true },
      ],
    });
    const out = await h.tools.get("wait_for").execute(
      {
        condition: { kind: "command", command: "cond", expectExit: 0 },
        unless: { kind: "command", command: "guard", contains: "stop" },
        timeout_ms: 500,
        interval_ms: 100,
      },
      exec(),
    );
    assert.equal(out.unlessMatched, false, "a late answer is the timeout, not a stop");
    assert.equal(out.timedOut, true);
  });
});

test("stops on a command guard that succeeds inside the budget", async () => {
  const h = harness({
    results: [
      { exitCode: 1, stdout: "" },
      { exitCode: 0, stdout: "gone\n" },
      { exitCode: 1, stdout: "" },
    ],
  });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cond", expectExit: 0 },
      unless: { kind: "command", command: "guard", expectExit: 0 },
      timeout_ms: 5_000,
      interval_ms: 40,
    },
    exec(),
  );
  assert.equal(out.unlessMatched, true);
  assert.equal(out.attempts, 1);
  assert.ok(
    h.runs[1] !== undefined,
    `the guard probe never ran: ${h.runs.length} shell execution(s) recorded, so the first poll never reached the guard`,
  );
  assert.equal(h.runs[1].command, "guard");
});

test("re-reads the condition once the guard fires", async () => {
  // The producer can write the awaited line and exit between the condition poll
  // and the guard poll; the guard then holds while the state was in fact reached.
  const exited = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => exited.once("exit", resolve));
  const h = harness({
    results: [
      { exitCode: 1, stdout: "" },
      { exitCode: 0, stdout: "step: 12\n" },
    ],
  });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: 'grep -q "step: 12" run.log', expectExit: 0 },
      unless: { kind: "pid", pid: exited.pid },
      timeout_ms: 5_000,
      interval_ms: 40,
    },
    exec(),
  );
  assert.equal(out.satisfied, true, "a state reached before the producer died still wins");
  assert.equal(out.unlessMatched, false);
  assert.equal(h.runs.length, 2, "one condition poll plus its post-guard re-read");
  assert.equal(out.last.exitCode, 0);
});

test("does not let an unanswered re-read confirm the state", async () => {
  const exited = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => exited.once("exit", resolve));
  const h = harness({
    results: [
      { exitCode: 1, stdout: "" },
      // Matches, but the executor reports that the probe hit its deadline.
      { exitCode: 0, stdout: "step: 12\n", forceTimedOut: true },
    ],
  });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: 'grep -q "step: 12" run.log', expectExit: 0 },
      unless: { kind: "pid", pid: exited.pid },
      timeout_ms: 5_000,
      interval_ms: 40,
    },
    exec(),
  );
  assert.equal(out.satisfied, false, "a read that timed out cannot confirm the state");
  assert.equal(out.unlessMatched, true);
});

test("does not let a late re-read confirm the state", async () => {
  const exited = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => exited.once("exit", resolve));
  await withClock(async (clock) => {
    const h = harness({
      clock,
      results: [
        { delayMs: 100, exitCode: 1, stdout: "" },
        // Matches, but only after the outer deadline has passed.
        { delayMs: 1200, exitCode: 0, stdout: "step: 12\n", ignoreTimeout: true },
      ],
    });
    const out = await h.tools.get("wait_for").execute(
      {
        condition: { kind: "command", command: 'grep -q "step: 12" run.log', expectExit: 0 },
        unless: { kind: "pid", pid: exited.pid },
        timeout_ms: 1_000,
        interval_ms: 40,
      },
      exec(),
    );
    assert.equal(
      out.satisfied,
      false,
      "a re-read that lands past the deadline cannot confirm the state",
    );
    assert.equal(out.unlessMatched, true);
  });
});

test("keeps the last observation when the re-read cannot start", async () => {
  const exited = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => exited.once("exit", resolve));
  const h = harness({
    results: [{ exitCode: 1, stdout: "previous observation\n" }],
    throwOnExecuteIndex: 1,
  });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: 'grep -q "step: 12" run.log', expectExit: 0 },
      unless: { kind: "pid", pid: exited.pid },
      timeout_ms: 5_000,
      interval_ms: 40,
    },
    exec(),
  );
  assert.equal(out.unlessMatched, true);
  assert.equal(
    out.last.stdoutTail,
    "previous observation\n",
    "the answered observation survives a failed re-read",
  );
});

test("keeps the guard observation out of a wait the condition won", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5_000)"], { stdio: "ignore" });
  try {
    const h = harness({
      results: [
        { exitCode: 1, stdout: "" },
        { exitCode: 0, stdout: "ready\n" },
      ],
    });
    const out = await h.tools.get("wait_for").execute(
      {
        condition: { kind: "command", command: "cat state", contains: "ready" },
        unless: { kind: "pid", pid: child.pid },
        timeout_ms: 5_000,
        interval_ms: 40,
      },
      exec(),
    );
    assert.equal(out.satisfied, true);
    assert.equal(out.unlessMatched, false);
    assert.equal(
      out.unlessLast,
      undefined,
      "the guard ran but did not hold, so it has no observation to report",
    );
  } finally {
    child.kill("SIGKILL");
  }
});

test("renders a guard stop as its own outcome", async () => {
  const wait = harness().tools.get("wait_for");
  const meta = wait.output.presentationMeta(
    {},
    {
      kind: "file",
      satisfied: false,
      aborted: false,
      unlessMatched: true,
      waitedMs: 12,
      attempts: 1,
      timedOut: false,
    },
  );
  const card = wait.presentResult({}, { content: [], isError: false, meta });
  assert.equal(card.title, "Wait stopped by unless");
  assert.match(card.content[0].text, /unless/);
  assert.doesNotMatch(card.content[0].text, /timed out/);
});

test("rejects an unusable unless guard before polling", async () => {
  const h = harness({ cwd: tmpdir() });
  const wait = h.tools.get("wait_for");
  await assert.rejects(
    wait.execute({ condition: { kind: "command", command: "true" }, unless: "nope" }, exec()),
    /"unless" must be a condition object/,
  );
  await assert.rejects(
    wait.execute(
      { condition: { kind: "command", command: "true" }, unless: { kind: "sleep", ms: 10 } },
      exec(),
    ),
    /"unless" cannot be a sleep/,
  );
  await assert.rejects(
    wait.execute(
      { condition: { kind: "command", command: "true" }, unless: { kind: "bogus" } },
      exec(),
    ),
    /"unless.kind" must be one of/,
  );
  await assert.rejects(
    wait.execute(
      { condition: { kind: "command", command: "true" }, unless: { kind: "file" } },
      exec(),
    ),
    /unless\.path must be a non-empty string/,
  );
  await assert.rejects(
    wait.execute(
      { condition: { kind: "command", command: "true" }, unless: { kind: "pid", pid: 0 } },
      exec(),
    ),
    /unless\.pid must be an integer >= 1/,
  );
  await assert.rejects(
    wait.execute(
      { condition: { kind: "sleep", ms: 10 }, unless: { kind: "file", path: "stop.flag" } },
      exec(),
    ),
    /"unless" cannot guard a sleep condition/,
  );
  assert.deepEqual(h.runs, []);
});

test("judges an unless command through admission", async () => {
  const h = harness({
    judge: (command) =>
      command.includes("marker")
        ? { policy: "forbidden", id: "guard-rule", reason: "test rule" }
        : undefined,
  });
  await assert.rejects(
    h.tools.get("wait_for").execute(
      {
        condition: { kind: "command", command: "true" },
        unless: { kind: "command", command: "printf marker" },
      },
      exec(),
    ),
    /forbidden by admission \(rule "guard-rule"\)/,
  );
  assert.deepEqual(h.runs, []);
});

test("rejects malformed conditions and options before polling", async () => {
  const h = harness({ cwd: tmpdir() });
  const wait = h.tools.get("wait_for");
  await assert.rejects(
    wait.execute({ condition: { kind: "bogus" } }, exec()),
    /condition.kind" must be one of/,
  );
  await assert.rejects(
    wait.execute({ condition: { kind: "file" } }, exec()),
    /condition.path must be a non-empty string/,
  );
  await assert.rejects(
    wait.execute({ condition: { kind: "file", path: "x", exists: false, minLines: 2 } }, exec()),
    /cannot be combined with "minLines" or "contains"/,
  );
  await assert.rejects(
    wait.execute({ condition: { kind: "command", command: "true", expectRegex: "(" } }, exec()),
    /not a valid regular expression/,
  );
  await assert.rejects(
    wait.execute({ condition: { kind: "command", command: "true", contains: "   " } }, exec()),
    /condition.contains must be a non-empty string/,
  );
  await assert.rejects(
    wait.execute({ condition: { kind: "command", command: "true", contains: 200 } }, exec()),
    /condition.contains must be a non-empty string/,
  );
  await assert.rejects(
    wait.execute({ condition: { kind: "pid", pid: 0 } }, exec()),
    /condition.pid/,
  );
  await assert.rejects(
    wait.execute({ condition: { kind: "sleep", ms: -1 } }, exec()),
    /condition.ms/,
  );
  await assert.rejects(
    wait.execute({ condition: { kind: "file", path: "x" }, timeout_ms: -1 }, exec()),
    /"timeout_ms" must be a non-negative integer/,
  );
  const clamped = await wait.execute(
    {
      condition: { kind: "sleep", ms: 0 },
      interval_ms: 10,
      timeout_ms: 1_000,
    },
    exec(),
  );
  assert.equal(clamped.satisfied, true);
  assert.deepEqual(h.runs, []);
});

test("stops at the outer budget when a probe outlives it", async () => {
  // Repro: timeout_ms 1 against a 70ms probe that would report a match.
  const h = harness({ results: [{ delayMs: 70, exitCode: 0, stdout: "ready\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "cat state", expectRegex: "^ready" },
      timeout_ms: 1,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, false);
  assert.equal(out.timedOut, true);
  assert.equal(out.aborted, false);
  assert.equal(out.attempts, 1);
  assert.equal(h.runs.length, 1);
  assert.equal(h.runs[0].timeoutMs, 1, "the probe timeout is clamped to the remaining budget");
  assert.match(h.tools.get("wait_for").output.render({}, out)[0].text, /timed out/);
});

test("treats timeout_ms 0 as an immediate timeout after one probe", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "ready\n" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", command: "true", expectExit: 0 },
      timeout_ms: 0,
    },
    exec(),
  );
  assert.equal(out.satisfied, false);
  assert.equal(out.timedOut, true);
  assert.equal(out.aborted, false);
  assert.equal(out.attempts, 1);
  assert.equal(out.last.exitCode, 0);
  assert.equal(h.runs.length, 1);
  assert.equal(h.runs[0].timeoutMs, 1, "a zero budget still gives the probe a minimum deadline");
});

test("reports abort before a zero-length sleep", async () => {
  const h = harness();
  const controller = new AbortController();
  controller.abort();
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "sleep", ms: 0 },
      timeout_ms: 1_000,
    },
    exec(controller.signal),
  );
  assert.equal(out.satisfied, false);
  assert.equal(out.aborted, true);
  assert.equal(out.timedOut, false);
});

test("aborts an in-flight sleep", async () => {
  const h = harness();
  const controller = new AbortController();
  const pending = h.tools.get("wait_for").execute(
    {
      condition: { kind: "sleep", ms: 5_000 },
      timeout_ms: 6_000,
    },
    exec(controller.signal),
  );
  setTimeout(() => controller.abort(), 40);
  const out = await pending;
  assert.equal(out.satisfied, false);
  assert.equal(out.aborted, true);
  assert.equal(out.timedOut, false);
});

test("renders an aborted wait as aborted, not timed out", async () => {
  const h = harness({ cwd: tmpdir() });
  const controller = new AbortController();
  controller.abort();
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "sleep", ms: 0 },
      timeout_ms: 1_000,
    },
    exec(controller.signal),
  );
  const meta = h.tools.get("wait_for").output.presentationMeta({}, out);
  assert.equal(meta.aborted, true);
  assert.equal(meta.timedOut, false);
  assert.equal(meta.attempts, out.attempts);
  const card = h.tools.get("wait_for").presentResult({}, { content: [], isError: false, meta });
  assert.equal(card.title, "Wait aborted");
  assert.match(card.content[0].text, /^aborted/);
  assert.doesNotMatch(card.content[0].text, /timed out/);

  const timedOut = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "file", path: "kagari-wait-missing.log" },
      timeout_ms: 0,
    },
    exec(),
  );
  const timeoutMeta = h.tools.get("wait_for").output.presentationMeta({}, timedOut);
  assert.equal(timeoutMeta.timedOut, true);
  assert.equal(timeoutMeta.aborted, false);
  const timeoutCard = h.tools
    .get("wait_for")
    .presentResult({}, { content: [], isError: false, meta: timeoutMeta });
  assert.equal(timeoutCard.title, "Wait timed out");
  assert.match(timeoutCard.content[0].text, /timed out/);
});

test("rejects an admission-forbidden command before the probe runs", async () => {
  const h = harness({
    judge: () => ({ policy: "forbidden", id: "no-marker", reason: "test rule" }),
  });
  await assert.rejects(
    h.tools
      .get("wait_for")
      .execute({ condition: { kind: "command", command: "printf marker" } }, exec()),
    /command is forbidden by admission \(rule "no-marker"\): test rule/,
  );
  assert.deepEqual(h.runs, []);
  assert.deepEqual(h.jobs, []);
});

test("rejects a held command inside a wait probe", async () => {
  const h = harness({ judge: () => ({ policy: "held", id: "hold-marker", reason: "test hold" }) });
  await assert.rejects(
    h.tools
      .get("wait_for")
      .execute({ condition: { kind: "command", command: "hold marker" } }, exec()),
    /command matches held rule "hold-marker"; held commands require job_bypass and cannot run inside a wait probe/,
  );
  assert.deepEqual(h.runs, []);
  assert.deepEqual(h.jobs, []);
});

test("shares one admission judgement between the bash hook and wait probes", async () => {
  const handlers = new Map();
  const tools = new Map();
  const executions = [];
  const started = [];
  const jobs = {
    supportsHeldJobs: false,
    start(spec) {
      started.push(spec);
      return "held-1";
    },
  };
  const services = new Map();
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
      supportsHeldDecision: true,
    },
    provide(name, value) {
      services.set(name, value);
    },
    on(name, handler) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    effect(run) {
      run();
      return () => {};
    },
    jobs,
    get(name) {
      return name === "jobs" ? jobs : undefined;
    },
    workingDirectory: { ensure: async () => tmpdir() },
    shellEnv: { collect: () => ({}) },
    shell: {
      resolve: (request) => ({ ...request, timeoutMs: request.timeoutMs ?? 120_000 }),
      async execute(spec) {
        executions.push(spec);
        return {
          result: async () => ({
            exitCode: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            timeoutMs: spec.timeoutMs,
            stdout: { text: "marker\n", truncated: false },
            stderr: { text: "", truncated: false },
          }),
        };
      },
    },
  };
  applyAdmission(ctx, {
    rules: [
      { id: "no-marker", pattern: "printf marker", policy: "forbidden", reason: "test rule" },
    ],
  });
  // The preset mounts both rows in one isolation realm, so this is the same
  // object the wait row injects.
  ctx.kagariAdmission = services.get("kagariAdmission");
  assert.equal(ctx.kagariAdmission.judge("ls -la"), undefined);
  applyWait(ctx);

  const decision = await handlers.get("tools/pre-execute")(
    {
      name: "bash",
      arguments: { command: "printf marker" },
      agent,
      callId: "call-1",
      rootCallId: "root-1",
      signal: new AbortController().signal,
    },
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /KAGARI_FORBIDDEN/);

  await assert.rejects(
    tools
      .get("wait_for")
      .execute({ condition: { kind: "command", command: "printf marker" } }, exec()),
    /forbidden by admission/,
  );
  assert.deepEqual(executions, [], "a forbidden probe must never reach the shell");
  assert.deepEqual(started, []);
});

test("aborting during a file scan is an abort, not a satisfied wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-wait-abort-"));
  try {
    writeFileSync(join(dir, "scan.log"), "first\nsecond\n");
    const h = harness({ cwd: dir });
    // Deterministic signal double: only a check made from inside `scanFile`
    // counts, and the second such check is the scan's next loop iteration,
    // reachable only after the first chunk was read. A signal the scan never
    // reads (the pre-fix code) leaves `scanChecks` at zero, so the wait times
    // out instead of aborting.
    let scanChecks = 0;
    const signal = {
      get aborted() {
        if (!new Error().stack.includes("scanFile")) return false;
        scanChecks += 1;
        return scanChecks >= 2;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    const out = await h.tools.get("wait_for").execute(
      {
        condition: { kind: "file", path: "scan.log", contains: "READY" },
        timeout_ms: 500,
        interval_ms: 50,
      },
      exec(signal),
    );
    assert.equal(scanChecks, 2, "the abort must be observed by the second scan chunk check");
    assert.equal(out.aborted, true);
    assert.equal(out.satisfied, false);
    assert.equal(out.timedOut, false);
    assert.deepEqual(h.jobs, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs a command probe on a remote host through one quoted ssh call", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "DONE" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: {
        kind: "command",
        host: "build@worker-1",
        command: "test -f /tmp/x && echo DONE",
      },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
  assert.equal(
    h.runs[0].command,
    "ssh -o BatchMode=yes -o ConnectTimeout=10 'build@worker-1' 'test -f /tmp/x && echo DONE'",
  );
});

test("escapes a single quote inside the remote command instead of nesting", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "hi" }] });
  await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", host: "h1", command: "echo 'hi'" },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(
    h.runs[0].command,
    String.raw`ssh -o BatchMode=yes -o ConnectTimeout=10 'h1' 'echo '\''hi'\'''`,
  );
});

test("admission judges the remote command rather than the ssh wrapper", async () => {
  const judged = [];
  const h = harness({
    judge: (command) => {
      judged.push(command);
      return undefined;
    },
    results: [{ exitCode: 0, stdout: "NONE" }],
  });
  await h.tools.get("wait_for").execute(
    {
      condition: { kind: "command", host: "h1", command: "touch /tmp/marker" },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.deepEqual(judged, ["touch /tmp/marker"]);
});

test("rejects an ssh target that would parse as an option", async () => {
  const h = harness();
  await assert.rejects(
    () =>
      h.tools.get("wait_for").execute(
        {
          condition: { kind: "command", host: "-oProxyCommand=evil", command: "true" },
          timeout_ms: 500,
          interval_ms: 250,
        },
        exec(),
      ),
    /host must be/,
  );
});

test("a process condition is satisfied when nothing matches", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "NONE" }] });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "process", pattern: "verl.trainer.sft_trainer" },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
  assert.equal(out.kind, "process");
  const probe = h.runs[0].command;
  assert.match(probe, /pat='verl\.trainer\.sft_trainer'/);
  // The probe stamps a marker and skips command lines carrying it, which is what
  // keeps the probe's own shell text from satisfying the condition.
  assert.match(probe, /KAGARI_PROCESS_PROBE/);
  assert.match(probe, /pgrep -f -- "\$pat"/);
});

test("a process condition keeps waiting while a match is reported", async () => {
  const h = harness({
    results: [
      { exitCode: 0, stdout: "MATCH 4242" },
      { exitCode: 0, stdout: "NONE" },
    ],
  });
  const out = await h.tools.get("wait_for").execute(
    {
      condition: { kind: "process", pattern: "worker" },
      timeout_ms: 5_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.equal(out.satisfied, true);
  assert.equal(out.attempts, 2);
});

test("a process condition probes a remote host when one is named", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "NONE" }] });
  await h.tools.get("wait_for").execute(
    {
      condition: { kind: "process", pattern: "worker", host: "worker-1" },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  assert.match(h.runs[0].command, /^ssh -o BatchMode=yes -o ConnectTimeout=10 'worker-1' '/);
});

test("the generated process probe is valid shell and never matches itself", async () => {
  const h = harness({ results: [{ exitCode: 0, stdout: "NONE" }] });
  await h.tools.get("wait_for").execute(
    {
      condition: { kind: "process", pattern: "kagari-self-match-probe" },
      timeout_ms: 1_000,
      interval_ms: 250,
    },
    exec(),
  );
  // Executed for real: the probe inherits its pattern through the script text,
  // so a shell-quoting or separator mistake would either fail to parse or make
  // the probe satisfy itself. Both are silent in the substring assertions.
  // bash, not sh: bash-local is the production executor, and bash forks a
  // command-substitution subshell that carries this script on its own command
  // line. Under bash that subshell used to surface as a match on a dead pid.
  const printed = execFileSync("bash", ["-c", h.runs[0].command], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  assert.equal(printed.trim(), "NONE");
});

test("the generated process probe reports a live match", async () => {
  const child = spawn("bash", ["-c", "sleep 30; :", "kagari-probe-target"], { stdio: "ignore" });
  try {
    // Poll instead of sleeping a fixed span: under load the child may not have
    // its command line up yet, and a fixed wait makes the test flaky.
    for (let waited = 0; waited < 5_000; waited += 100) {
      const seen = execFileSync("sh", ["-c", "pgrep -f kagari-probe-target || true"], {
        encoding: "utf8",
      });
      if (seen.trim() !== "") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const h = harness({ results: [{ exitCode: 0, stdout: "MATCH 1" }] });
    await h.tools.get("wait_for").execute(
      {
        condition: { kind: "process", pattern: "kagari-probe-target" },
        timeout_ms: 1_000,
        interval_ms: 250,
      },
      exec(),
    );
    const printed = execFileSync("bash", ["-c", h.runs[0].command], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    assert.match(printed.trim(), /^MATCH \d+$/);
  } finally {
    child.kill();
  }
});
