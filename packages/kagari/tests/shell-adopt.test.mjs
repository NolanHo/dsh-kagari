import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../lib/plugins/shell-adopt/index.js";

/** A job registry that records what the adoption pass registered. */
function jobs() {
  const started = [];
  return {
    started,
    start(spec) {
      const id = `job-${started.length + 1}`;
      const handle = {
        id,
        append() {},
        updateProgress(line) {
          spec.progress = [...(spec.progress ?? []), line];
        },
      };
      spec.hooks = spec.run(handle);
      started.push(spec);
      return id;
    },
  };
}

/** A host service stub: rows to list, reads to serve, claims to record. */
function hosts({ rows = [], reads = {} } = {}) {
  const claims = [];
  const readsSeen = [];
  let listCalls = 0;
  return {
    claims,
    readsSeen,
    listCalls: () => listCalls,
    async listRuns() {
      listCalls += 1;
      return rows;
    },
    async readRun(request) {
      readsSeen.push(request);
      const next = reads[request.runId];
      if (next === undefined) throw new Error("no read scripted");
      const selected = next[request.stream];
      const step = Array.isArray(selected)
        ? selected.shift()
        : selected === undefined
          ? next
          : next;
      const data = typeof selected === "string" ? selected : (step[request.stream] ?? "");
      return {
        nextOffset: step.nextOffset ?? (request.offset ?? 0) + data.length,
        dataBase64: Buffer.from(data).toString("base64"),
        settled: step.settled === true,
        exitCode: step.exitCode ?? null,
        signal: step.signal ?? null,
        timedOut: step.timedOut === true,
      };
    },
    async claimRun(claim) {
      claims.push(claim);
      return true;
    },
    async killRun() {
      return true;
    },
  };
}

function harness({ service, registry }) {
  const handlers = new Map();
  const ctx = {
    jobs: registry,
    get: (name) => (name === "shelloutHosts" ? service : undefined),
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    effect(run) {
      const dispose = run();
      return typeof dispose === "function" ? dispose : () => {};
    },
  };
  const plugin = apply(ctx, {});
  const step = async (agent) => handlers.get("agent/pre-step")({ agent }, async () => {});
  return { plugin, step, handlers };
}

const row = (overrides) => ({
  id: "run-1",
  command: "make -j8",
  cwd: null,
  host: "mint",
  carrier: "sup",
  state: "running",
  exitCode: null,
  signal: null,
  timedOut: false,
  pid: 7,
  startedAtMs: 1,
  finishedAtMs: null,
  outOffset: 0,
  errOffset: 0,
  owner: "agent-1",
  jobRef: "",
  ...overrides,
});

test("a live run of this session becomes a job that replays what it produced", async () => {
  const registry = jobs();
  const service = hosts({
    rows: [row()],
    reads: {
      "run-1": {
        stdout: [
          { stdout: "first\n", nextOffset: 6, settled: false },
          { stdout: "second\n", nextOffset: 13, settled: true, exitCode: 0 },
        ],
        stderr: [{ settled: true }, { settled: true }],
      },
    },
  });
  const h = harness({ service, registry });
  await h.step({ id: "agent-1" });

  assert.equal(registry.started.length, 1);
  const spec = registry.started[0];
  assert.equal(spec.kind, "shell");
  assert.equal(spec.owner, "agent-1");
  assert.match(spec.label, /^adopted mint: make -j8$/);
  assert.deepEqual(service.claims, [{ runId: "run-1", owner: "agent-1", jobRef: "job-1" }]);

  const outcome = await spec.hooks.done;
  assert.deepEqual(outcome, { status: "completed", detail: "exit code: 0" });
  assert.equal(spec.output[0].read(0).text, "first\nsecond\n");
  assert.match(spec.progress[0], /^adopted, running \d+s · \d+ B$/);
});

test("a finished run nobody delivered settles at once from the cached streams", async () => {
  const registry = jobs();
  const service = hosts({
    rows: [row({ state: "exited", exitCode: 3, signal: null })],
    reads: {
      "run-1": { stdout: "tail\n", nextOffset: 5, settled: true, exitCode: 3 },
    },
  });
  const h = harness({ service, registry });
  await h.step({ id: "agent-1" });

  const spec = registry.started[0];
  const outcome = await spec.hooks.done;
  assert.deepEqual(outcome, { status: "completed", detail: "exit code: 3" });
  assert.equal(spec.output[0].read(0).text, "tail\n");
});

test("another session's run and an unclaimed run are left alone", async () => {
  const registry = jobs();
  const service = hosts({
    rows: [row({ id: "run-1", owner: "agent-2" }), row({ id: "run-2", owner: "" })],
  });
  const h = harness({ service, registry });
  await h.step({ id: "agent-1" });
  assert.equal(registry.started.length, 0);
  assert.deepEqual(service.claims, []);
});

test("the pass is idempotent per agent", async () => {
  const registry = jobs();
  const service = hosts({
    rows: [row({ state: "exited", exitCode: 0 })],
    reads: { "run-1": { stdout: "", nextOffset: 0, settled: true, exitCode: 0 } },
  });
  const h = harness({ service, registry });
  await h.step({ id: "agent-1" });
  await h.step({ id: "agent-1" });
  await h.step({ id: "agent-1" });
  assert.equal(registry.started.length, 1);
  assert.equal(service.claims.length, 1);
  assert.equal(service.listCalls(), 1);
});

test("a pending list is bounded and does not hold the first step", async () => {
  const registry = jobs();
  let release;
  const service = {
    async listRuns() {
      await new Promise((resolve) => {
        release = resolve;
      });
      return [];
    },
  };
  const h = harness({ service, registry });
  const started = Date.now();
  await h.step({ id: "agent-1" });
  assert.ok(Date.now() - started < 1_200, "the adoption pass held the step past its bound");
  release();
});

test("a failed list is retried only after the backoff window", async () => {
  const registry = jobs();
  let calls = 0;
  const service = {
    async listRuns() {
      calls += 1;
      if (calls === 1) throw new Error("down");
      return [];
    },
  };
  const h = harness({ service, registry });
  await h.step({ id: "agent-1" });
  await assert.doesNotReject(() => h.step({ id: "agent-1" }));
  assert.equal(calls, 1);
});

test("a controller that cannot list runs does not break the step", async () => {
  const registry = jobs();
  const service = {
    async listRuns() {
      throw new Error("down");
    },
  };
  const h = harness({ service, registry });
  await assert.doesNotReject(() => h.step({ id: "agent-1" }));
  assert.equal(registry.started.length, 0);
});

test("only live adopted runs are addressable from job_input; already-finished runs do not stay registered", async () => {
  const registry = jobs();
  const service = hosts({
    rows: [
      row({ id: "run-done-1", state: "exited", exitCode: 0 }),
      row({ id: "run-pty-live", state: "running" }),
    ],
    reads: {
      "run-done-1": {
        stdout: [{ settled: true, exitCode: 0 }],
        stderr: [{ settled: true, exitCode: 0 }],
      },
      "run-pty-live": {
        stdout: [{ settled: true, exitCode: 0 }],
        stderr: [{ settled: true, exitCode: 0 }],
      },
    },
  });
  const h = harness({ service, registry });
  await h.step({ id: "agent-1" });
  const { runOf } = await import("../lib/plugins/lib/pty-runs.js");
  assert.equal(runOf("job-1", registry), undefined);
  assert.deepEqual(runOf("job-2", registry), { runId: "run-pty-live", host: "mint" });
});

test("adopted live run polls stdout and stderr concurrently", async () => {
  const registry = jobs();
  let inFlight = 0;
  let maxConcurrent = 0;
  const service = {
    async listRuns() {
      return [row({ id: "run-par", state: "running" })];
    },
    async readRun(req) {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 25));
      inFlight -= 1;
      return {
        nextOffset: req.offset,
        dataBase64: "",
        settled: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
      };
    },
    async claimRun() {
      return true;
    },
    async killRun() {
      return true;
    },
  };
  const h = harness({ service, registry });
  await h.step({ id: "agent-1" });
  await registry.started[0].hooks.done;
  assert.equal(maxConcurrent, 2, "stdout and stderr reads should overlap");
});

test("ephemeral mnemon-* and goal-review children skip shell adoption RPCs", async () => {
  const { markReviewChild, clearReviewChild } =
    await import("../lib/plugins/lib/review-children.js");
  const registry = jobs();
  const service = hosts({ rows: [] });
  const h = harness({ service, registry });

  await h.step({ id: "mnemon-run-v1-xyz" });
  await h.step({
    id: "child-of-mnemon",
    session: { header: { parentSession: "mnemon-review-owner-v1-abc" } },
  });
  markReviewChild("goal-review-child-1", "complete");
  try {
    await h.step({ id: "goal-review-child-1" });
  } finally {
    clearReviewChild("goal-review-child-1");
  }
  assert.equal(service.listCalls(), 0, "ephemeral internal subagents must not call listRuns");

  await h.step({ id: "regular-session-1" });
  assert.equal(service.listCalls(), 1, "regular sessions still run adoption");
});

test("adopted runs bound stdout/stderr growth and report lossy reads after wrap", async () => {
  const { MAX_STREAM_BUFFER_CHARS } = await import("../lib/plugins/lib/stream-buffer.js");
  const registry = jobs();
  const chunk = "x".repeat(400_000);
  const marker = "ADOPTED-TAIL";
  const service = hosts({
    rows: [row({ id: "run-big", state: "running" })],
    reads: {
      "run-big": {
        stdout: [
          { stdout: chunk, nextOffset: 400_000, settled: false },
          { stdout: chunk, nextOffset: 800_000, settled: false },
          {
            stdout: `${chunk}${marker}`,
            nextOffset: 1_200_000 + marker.length,
            settled: true,
            exitCode: 0,
          },
        ],
        stderr: [{ settled: true }, { settled: true }, { settled: true }],
      },
    },
  });
  const h = harness({ service, registry });
  await h.step({ id: "agent-1" });
  const spec = registry.started[0];
  await spec.hooks.done;

  const fromStart = spec.output[0].read(0);
  assert.equal(fromStart.lossy, true);
  assert.equal(fromStart.text.length, MAX_STREAM_BUFFER_CHARS);
  assert.ok(fromStart.text.endsWith(marker));
  assert.equal(fromStart.nextOffset, 1_200_000 + marker.length);

  const fromEnd = spec.output[0].read(fromStart.nextOffset);
  assert.equal(fromEnd.lossy, false);
  assert.equal(fromEnd.text, "");
});
