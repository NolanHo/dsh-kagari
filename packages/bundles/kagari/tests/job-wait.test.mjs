import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MAX_WAIT_MS,
  LONG_JOB_MS,
  apply,
  formatDuration,
  jobTimingNote,
  waitCapReason,
} from "../presets/kagari/plugins/job-wait/index.js";

function harness(config = {}) {
  const handlers = new Map();
  const ctx = {
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {
        const current = handlers.get(name);
        const index = current === undefined ? -1 : current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    effect(run) {
      run();
      return () => {};
    },
  };
  apply(ctx, config);
  const fire = async (name, ...args) => {
    let result;
    for (const handler of handlers.get(name) ?? []) result = await handler(...args);
    return result;
  };
  return { fire };
}

const allow = async () => ({ kind: "allow" });

test("refuses a wait the host would clamp and names the cap", async () => {
  const { fire } = harness();
  const decision = await fire(
    "tools/pre-execute",
    { name: "job_output", arguments: { job_id: "bash-1", wait: true, timeout_ms: 900_000 } },
    allow,
  );
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /900000/);
  assert.match(decision.reason, /600000/);
  assert.match(decision.reason, /not started/);
  assert.equal(decision.info.code, "KAGARI_WAIT_CAPPED");
});

test("allows a wait exactly at the cap", async () => {
  const { fire } = harness();
  const decision = await fire(
    "tools/pre-execute",
    {
      name: "job_output",
      arguments: { job_id: "bash-1", wait: true, timeout_ms: DEFAULT_MAX_WAIT_MS },
    },
    allow,
  );
  assert.deepEqual(decision, { kind: "allow" });
});

test("ignores timeout_ms without wait and for other tools", async () => {
  const { fire } = harness();
  assert.deepEqual(
    await fire(
      "tools/pre-execute",
      { name: "job_output", arguments: { job_id: "bash-1", timeout_ms: 900_000 } },
      allow,
    ),
    { kind: "allow" },
  );
  assert.deepEqual(
    await fire(
      "tools/pre-execute",
      { name: "job_list", arguments: { timeout_ms: 900_000 } },
      allow,
    ),
    { kind: "allow" },
  );
});

test("uses the configured cap rather than the default", async () => {
  const { fire } = harness({ maxWaitTimeoutMs: 1_000 });
  const decision = await fire(
    "tools/pre-execute",
    { name: "job_output", arguments: { job_id: "bash-1", wait: true, timeout_ms: 2_000 } },
    allow,
  );
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /1000/);
});

test("rejects a non-positive configured cap at load", () => {
  assert.throws(() => harness({ maxWaitTimeoutMs: 0 }), /positive number/);
  assert.throws(() => harness({ maxWaitTimeoutMs: "600000" }), /positive number/);
});

test("appends the job runtime to a long wait result", async () => {
  const { fire } = harness();
  const now = Date.now();
  const decision = await fire(
    "tools/post-execute",
    { name: "job_output", arguments: { job_id: "bash-1", wait: true } },
    {
      isError: false,
      value: {
        text: "done",
        job: {
          id: "bash-1",
          kind: "bash",
          label: "build",
          status: "completed",
          startedAt: now - 125_000,
          finishedAt: now,
        },
      },
    },
    async () => ({ kind: "accept" }),
  );
  assert.equal(decision.kind, "accept");
  assert.equal(decision.value.text, "done\n[job ran 2m 5s]");
});

test("marks a long running job as still running", async () => {
  const { fire } = harness();
  const now = Date.now();
  const decision = await fire(
    "tools/post-execute",
    { name: "job_output", arguments: { job_id: "bash-1", wait: true } },
    {
      isError: false,
      value: {
        text: "",
        job: {
          id: "bash-1",
          kind: "bash",
          label: "build",
          status: "running",
          startedAt: now - 75_000,
        },
      },
    },
    async () => ({ kind: "accept" }),
  );
  assert.equal(decision.kind, "accept");
  assert.match(decision.value.text, /\[job running 1m 1[45]s\]/);
});

test("leaves short jobs and non-waits untouched", async () => {
  const { fire } = harness();
  const now = Date.now();
  const value = {
    text: "done",
    job: {
      id: "bash-1",
      kind: "bash",
      label: "build",
      status: "completed",
      startedAt: now - 5_000,
      finishedAt: now,
    },
  };
  const short = await fire(
    "tools/post-execute",
    { name: "job_output", arguments: { wait: true } },
    { isError: false, value },
    async () => ({ kind: "accept" }),
  );
  assert.deepEqual(short, { kind: "accept" });

  const noWait = await fire(
    "tools/post-execute",
    { name: "job_output", arguments: { wait: false } },
    { isError: false, value },
    async () => ({ kind: "accept" }),
  );
  assert.deepEqual(noWait, { kind: "accept" });
});

test("timing note ignores a job below the threshold", () => {
  const now = 1_700_000_000_000;
  assert.equal(
    jobTimingNote({ startedAt: now - LONG_JOB_MS + 1, finishedAt: now }, now),
    undefined,
  );
  assert.equal(
    jobTimingNote({ startedAt: now - LONG_JOB_MS, finishedAt: now }, now),
    "job ran 1m 0s",
  );
});

test("formats compact durations", () => {
  assert.equal(formatDuration(1_200), "1s");
  assert.equal(formatDuration(65_000), "1m 5s");
  assert.equal(formatDuration(3_725_000), "1h 2m 5s");
});

test("waitCapReason leaves a non-object argument alone", () => {
  assert.equal(waitCapReason(null, 600_000), undefined);
  assert.equal(waitCapReason("x", 600_000), undefined);
});
