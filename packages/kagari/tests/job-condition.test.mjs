import assert from "node:assert/strict";
import test from "node:test";
import {
  apply,
  compileMatch,
  resolveTimeout,
} from "../presets/kagari/plugins/job-condition/index.js";

const agent = { id: "owner" };
const exec = () => ({ agent, signal: new AbortController().signal });

function harness(options = {}) {
  const tools = new Map();
  const job = {
    id: "job-1",
    status: options.status ?? "running",
    chunks: options.chunks ?? [],
  };
  const waits = [];
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
    },
    jobs: {
      get(id) {
        assert.equal(id, job.id);
        return job;
      },
      readAt(_id, cursor) {
        const text = job.chunks.join("");
        const slice = text.slice(cursor);
        return {
          chunks: slice === "" ? [] : [{ channel: "stdout", text: slice }],
          next: text.length,
        };
      },
      async wait(_id, ms, _owner, signal) {
        waits.push(ms);
        if (options.onWaitSignal !== undefined) options.onWaitSignal(signal);
        if (options.onWait) options.onWait(job);
        return job;
      },
    },
  };
  apply(ctx);
  return { tool: tools.get("job_wait"), job, waits };
}

test("returns as soon as the output matches", async () => {
  const h = harness({ chunks: ["booting\n", "ready to serve\n"] });
  const out = await h.tool.execute({ job_id: "job-1", match: "ready" }, exec());
  assert.equal(out.state, "matched");
  assert.equal(out.status, "running");
  assert.match(out.output, /ready to serve/);
});

test("an interrupted turn stops waiting at the next tick, not at the deadline", async () => {
  // Cancellation is the operator's. Before this check the loop ran to its own
  // deadline, so pressing stop left the turn blocked for up to five minutes.
  const controller = new AbortController();
  const h = harness({ onWait: () => controller.abort() });
  const out = await h.tool.execute(
    { job_id: "job-1", timeout_ms: 180_000 },
    { agent, signal: controller.signal },
  );
  assert.equal(out.state, "cancelled");
  assert.equal(h.waits.length, 1, "one tick is enough to observe the abort");
  assert.ok(out.elapsedMs < 180_000, "it did not wait for the deadline");
});

test("passes the turn signal into the host wait, so cancellation needs no tick", async () => {
  // The host wait is event-driven and aborts on the signal it is given; passing
  // the turn's signal is what makes the stop immediate instead of next-tick.
  let sawSignal;
  const h = harness({
    onWaitSignal: (signal) => {
      sawSignal = signal;
    },
    onWait: (job) => {
      job.status = "failed";
    },
  });
  const controller = new AbortController();
  await h.tool.execute(
    { job_id: "job-1", timeout_ms: 30_000 },
    { agent, signal: controller.signal },
  );
  assert.equal(sawSignal, controller.signal);
});

test("a job that settled without a match answers at once, not at the deadline", async () => {
  // The whole point: the producer died, so the wait must not burn its budget.
  const h = harness({ chunks: ["error: cannot bind port\n"], status: "failed" });
  const started = Date.now();
  const out = await h.tool.execute(
    { job_id: "job-1", match: "ready", timeout_ms: 180_000 },
    exec(),
  );
  assert.equal(out.state, "settled");
  assert.equal(out.status, "failed");
  assert.equal(h.waits.length, 0, "a settled job never waits");
  assert.ok(Date.now() - started < 1_000);
});

test("without a match it waits for the job to finish", async () => {
  const h = harness({
    onWait(job) {
      job.status = "completed";
    },
  });
  const out = await h.tool.execute({ job_id: "job-1", timeout_ms: 5_000 }, exec());
  assert.equal(out.state, "settled");
  assert.equal(h.waits.length, 1);
});

test("a still-running job reports a timeout without claiming a match", async () => {
  const h = harness();
  const out = await h.tool.execute({ job_id: "job-1", match: "ready", timeout_ms: 1_000 }, exec());
  assert.equal(out.state, "timeout");
  assert.equal(out.status, "running");
  assert.ok(h.waits.length >= 1);
});

test("regex: true turns the match into a regular expression", async () => {
  const h = harness({ chunks: ["listening on 8080\n"] });
  const out = await h.tool.execute(
    { job_id: "job-1", match: "listening on \\d+", regex: true },
    exec(),
  );
  assert.equal(out.state, "matched");
});

test("the old object form still works, but the schema no longer advertises it", async () => {
  // A model that writes `{ pattern: "…" }` by hand tends to omit the quotes and
  // the Host rejects the whole call before the tool is reached, so the flat pair
  // is what the schema shows; the object form stays for transcripts already in
  // flight.
  const h = harness({ chunks: ["ready to serve\n"] });
  const out = await h.tool.execute({ job_id: "job-1", match: { pattern: "ready" } }, exec());
  assert.equal(out.state, "matched");
  const schema = h.tool.parameters.properties.match;
  assert.equal(schema.type, "string", "the advertised match is a plain string");
  assert.equal(h.tool.parameters.properties.regex.type, "boolean");
});

test("match and timeout inputs are validated", () => {
  assert.equal(compileMatch(undefined), undefined);
  assert.throws(() => compileMatch(""), /non-empty string/);
  assert.throws(() => compileMatch({ pattern: "(" }), /invalid pattern/);
  assert.equal(resolveTimeout(undefined), 120_000);
  assert.equal(resolveTimeout(180_000), 180_000, "the cap itself is allowed");
  assert.equal(resolveTimeout(1_000), 1_000);
  // A wrong number is named, not silently rewritten: the caller has to learn
  // that it asked for something the tool will not do.
  assert.throws(() => resolveTimeout(180_001), /exceeds the 180000ms cap/);
  assert.throws(() => resolveTimeout(9_999_999), /exceeds the 180000ms cap/);
  assert.throws(() => resolveTimeout(10), /below the 1000ms floor/);
  assert.throws(() => resolveTimeout(Number.NaN), /must be a number/);
  assert.throws(() => resolveTimeout("120000"), /must be a number/);
});

test("a rejected call names the tool", async () => {
  const h = harness();
  await assert.rejects(h.tool.execute({}, exec()), /job_wait: "job_id"/);
});
