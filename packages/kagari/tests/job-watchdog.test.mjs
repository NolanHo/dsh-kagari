import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { apply } from "../presets/kagari/plugins/job-watchdog/index.js";

const NOW = 1_000_000_000;

function enableClock(t) {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  t.after(() => mock.timers.reset());
}

function textOf(message) {
  return message.content.map((block) => block.text).join("");
}

function harness(config) {
  const tools = new Map();
  const notices = [];
  const jobs = new Map();
  const rings = new Map();
  const handlers = new Map();
  const agents = new Map();
  let listener;
  const agent = {
    id: "owner",
    status: "idle",
    followup(message) {
      notices.push({ kind: "followup", text: textOf(message), id: message.id });
    },
    steer(message) {
      notices.push({ kind: "steer", text: textOf(message), id: message.id });
    },
    inject(message) {
      notices.push({ kind: "inject", text: textOf(message), id: message.id });
    },
  };
  agents.set("owner", agent);
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
    },
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    jobs: {
      events: {
        subscribe(_filter, next) {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
      },
      get(id) {
        const job = jobs.get(id);
        if (job === undefined) throw new Error(`unknown job ${id}`);
        return job;
      },
      readAt(id, from) {
        const text = rings.get(id) ?? "";
        return {
          chunks:
            from < text.length ? [{ at: from, text: text.slice(from), channel: "stdout" }] : [],
          next: Math.max(from, text.length),
          lossy: false,
        };
      },
      wait() {
        return new Promise(() => {});
      },
    },
    agents: {
      get(id) {
        return agents.get(id);
      },
      set(id, value) {
        agents.set(id, value);
      },
    },
    effect(run) {
      const dispose = run();
      return typeof dispose === "function" ? dispose : () => {};
    },
  };
  apply(ctx, config);
  return {
    tools,
    notices,
    agent,
    addJob(id, overrides = {}) {
      const job = {
        id,
        kind: "bash",
        label: "sleep 30",
        owner: "owner",
        status: "running",
        startedAt: Date.now(),
        output: { total: 0, earliest: 0 },
        ...overrides,
      };
      jobs.set(id, job);
      return job;
    },
    register(job) {
      listener?.({ type: "registered", job });
    },
    output(id, text) {
      rings.set(id, (rings.get(id) ?? "") + text);
      const job = jobs.get(id);
      job.output.total = rings.get(id).length;
      listener?.({ type: "output", id, owner: job.owner, total: job.output.total });
    },
    fire(event) {
      listener?.(event);
    },
    async post(name, args, value) {
      const handler = handlers.get("tools/post-execute");
      assert.ok(handler, "job-watchdog registered a post-execute hook");
      return handler(
        { name, arguments: args, agent: { id: "owner" } },
        { isError: false, content: [{ type: "text", text: "tool result" }], value },
        async () => ({ kind: "accept" }),
      );
    },
    claim(id) {
      const handler = handlers.get("agent/inbox/claimed");
      assert.ok(handler, "job-watchdog registered an inbox-claimed hook");
      handler({ agent, message: { id } });
    },
    /** Run the pre-step hook the way the agent loop does: `next()` then the hook. */
    async preStep(agentId) {
      const handler = handlers.get("agent/pre-step");
      assert.ok(handler, "job-watchdog registered a pre-step hook");
      return handler(
        { agent: agents.get(agentId) ?? agent, messages: [], turn: 1, step: 1 },
        async () => ({ kind: "enter", messages: [] }),
      );
    },
  };
}

/** Register a bash job and deliver the tool result that detaches it from the call. */
async function running(h, id = "bash-1", overrides = {}, value = undefined) {
  const job = h.addJob(id, overrides);
  h.register(job);
  await h.post(
    "bash",
    { command: "sleep 30", description: "Sleep", run_in_background: true },
    value ?? { kind: "background", jobId: id, cwd: "/w" },
  );
  return job;
}

test("a background job is observed by default and stalls exactly once", async (t) => {
  enableClock(t);
  const h = harness();
  await running(h);
  mock.timers.tick(180_000);
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].kind, "followup");
  assert.match(h.notices[0].text, /trigger: silent/);
  // The condition still holds; without a cooldown the state machine is the
  // only thing preventing a notice every tick.
  mock.timers.tick(15 * 60_000);
  assert.equal(h.notices.length, 1);
  // New output re-arms it; the previous notice must be consumed first.
  h.claim(h.notices[0].id);
  h.output("bash-1", "still working\n");
  mock.timers.tick(5 * 60_000);
  assert.equal(h.notices.length, 2);
});

test("a job_output read resets the stall clock and the unread counters", async (t) => {
  enableClock(t);
  const h = harness();
  await running(h);
  mock.timers.tick(180_000);
  assert.equal(h.notices.length, 1);
  await h.post(
    "job_output",
    { job_id: "bash-1" },
    { text: "", job: { id: "bash-1", output: { total: 0 } } },
  );
  mock.timers.tick(179_999);
  assert.equal(h.notices.length, 1);
  mock.timers.tick(1);
  assert.equal(h.notices.length, 2);
  assert.match(h.notices[1].text, /trigger: silent/);
});

test("content thresholds stay silent until a caller asks for them", async (t) => {
  enableClock(t);
  const h = harness();
  await running(h);
  h.output("bash-1", "x".repeat(300));
  assert.equal(h.notices.length, 0, "a job that reports every 300 chars is noise");
});

test("a foreground call is not observed until its tool result returns", async (t) => {
  enableClock(t);
  const h = harness({ minChars: 300, minLines: 20 });
  const job = h.addJob("bash-1");
  h.register(job);
  h.output("bash-1", "y".repeat(400));
  mock.timers.tick(60_000);
  assert.equal(h.notices.length, 0);
  await h.post(
    "bash",
    { command: "sleep 30", description: "Sleep" },
    { kind: "promoted", jobId: "bash-1", cwd: "/w", output: "y".repeat(400) },
  );
  h.output("bash-1", "z".repeat(300));
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /trigger: output threshold/);
});

test("a held job stays unobserved until job_bypass releases it", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 15_000, durationMs: 2 * 60_000 });
  const job = h.addJob("bash-1", { startedAt: Date.now() - 8 * 60_000 });
  h.register(job);
  // The held decision reaches post-execute as a successful result carrying
  // the job id; it is not a started job and must not arm the policy.
  await h.post(
    "bash",
    { command: "rm -r /tmp/x", description: "held", expect: { duration: "2m", quiet: "15s" } },
    { kind: "held", jobId: "bash-1" },
  );
  mock.timers.tick(60_000);
  assert.equal(h.notices.length, 0);
  await h.post("job_bypass", { job_id: "bash-1" }, { accepted: true, jobId: "bash-1" });
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /trigger: silent/);
  assert.match(h.notices[0].text, /quiet 15s/);
});

test("the attention floor fires periodically until a read", async (t) => {
  enableClock(t);
  const h = harness({
    attentionFloorMs: 60_000,
    quietMs: 60 * 60_000,
    durationMs: 2 * 60 * 60_000,
  });
  await running(h);
  mock.timers.tick(60_000);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /trigger: attention floor/);
  assert.match(h.notices[0].text, /floor 1m/);
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 1);
  h.claim(h.notices[0].id);
  mock.timers.tick(60_000);
  assert.equal(h.notices.length, 2);
});

test("progress events count as activity for the stall clock", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 30_000, durationMs: 10 * 60_000 });
  await running(h);
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 0);
  h.fire({ type: "progress", job: { id: "bash-1" } });
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 0);
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /trigger: silent/);
});

test("the 15s tick is the quiet floor", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 15_000 });
  await running(h);
  mock.timers.tick(14_999);
  assert.equal(h.notices.length, 0);
  mock.timers.tick(1);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /quiet 15s/);
});

test("the wake budget stops the pushes and the next step re-derives the fact", async (t) => {
  enableClock(t);
  const h = harness({ wakeBudget: 2, minChars: 300, minLines: 20 });
  await running(h);
  for (let index = 0; index < 2; index += 1) {
    h.output("bash-1", "x".repeat(300));
    h.claim(h.notices[index].id);
  }
  // Budget spent: a third threshold would only queue a snapshot that describes
  // a state the job may have left by the time anyone reads it.
  h.output("bash-1", "x".repeat(300));
  assert.equal(h.notices.length, 2, "no third push");
  // The fact survives to the next step boundary, freshly rendered.
  const decision = await h.preStep("owner");
  const added = decision.messages.slice(-1)[0];
  assert.match(textOf(added), /kagari job bash-1/);
  assert.match(textOf(added), /attention floor/);
  // It is delivered once, not on every step of the turn.
  const again = await h.preStep("owner");
  assert.equal(again.messages.length, decision.messages.length - 1);
});

test("a job that settled before the next step earns no stale line", async (t) => {
  enableClock(t);
  const h = harness({ wakeBudget: 1, minChars: 300, minLines: 20 });
  const job = await running(h);
  h.output("bash-1", "x".repeat(300));
  h.claim(h.notices[0].id);
  h.output("bash-1", "x".repeat(300));
  // The registry is the authority the pre-step pass re-reads: once it reports a
  // settled status the queued fact is obsolete, not merely late.
  job.status = "completed";
  h.fire({ type: "settled", job, cause: "producer", awaited: false });
  const decision = await h.preStep("owner");
  assert.equal(decision.messages.length, 0, "nothing stale is appended");
});

test("default policies leave the settlement notice to the host", async (t) => {
  enableClock(t);
  const h = harness();
  const job = await running(h);
  h.fire({
    type: "settled",
    job: { ...job, status: "completed" },
    cause: "producer",
    awaited: false,
  });
  assert.equal(h.notices.length, 0);
});

test("a quiet-only declaration above the policy duration is reported in the result", async (t) => {
  enableClock(t);
  const h = harness();
  h.register(h.addJob("bash-1"));
  const decision = await h.post(
    "bash",
    { command: "sleep 60", description: "x", run_in_background: true, expect: { quiet: "1h" } },
    { kind: "background", jobId: "bash-1", cwd: "/w", expect: { quietMs: 60 * 60_000 } },
  );
  const text = decision.content.map((block) => block.text).join("\n");
  assert.match(text, /\[expect\] quiet clamped from 1h to 10m \(10m ceiling\)/);
});

test("a duration-only change reports the quiet it pulls down", async (t) => {
  enableClock(t);
  const h = harness();
  h.register(h.addJob("bash-1"));
  const decision = await h.post(
    "bash",
    { command: "sleep 60", description: "x", run_in_background: true, expect: { duration: "1m" } },
    { kind: "background", jobId: "bash-1", cwd: "/w", expect: { durationMs: 60_000 } },
  );
  const text = decision.content.map((block) => block.text).join("\n");
  assert.match(text, /\[expect\] quiet clamped from 3m to 1m \(job duration\)/);
});

test("a held decision reports the quiet clamp and stays unarmed", async (t) => {
  enableClock(t);
  const h = harness();
  h.register(h.addJob("bash-1"));
  const decision = await h.post(
    "bash",
    { command: "rm -r /tmp/x", description: "x", expect: { quiet: "1h" } },
    { kind: "held", jobId: "bash-1" },
  );
  const text = decision.content.map((block) => block.text).join("\n");
  assert.match(text, /\[expect\] quiet clamped from 1h to 10m \(10m ceiling\)/);
  mock.timers.tick(60_000);
  assert.equal(h.notices.length, 0);
});

test("displacement suppression accumulates content until the notice is claimed", async (t) => {
  enableClock(t);
  const h = harness({ minChars: 300, minLines: 20 });
  await running(h);
  h.output("bash-1", "a".repeat(300));
  assert.equal(h.notices.length, 1);
  h.output("bash-1", "b".repeat(300));
  assert.equal(h.notices.length, 1);
  h.claim(h.notices[0].id);
  h.output("bash-1", "c".repeat(300));
  assert.equal(h.notices.length, 2);
  assert.match(h.notices[1].text, /unread: 600 chars/);
});

test("a stalled notice waits for the pending notice to be consumed", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 15_000 });
  await running(h);
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 1);
  h.output("bash-1", "still working\n");
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 1);
  h.claim(h.notices[0].id);
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 2);
  assert.match(h.notices[1].text, /trigger: silent/);
});

test("a job_output read releases a pending notice", async (t) => {
  enableClock(t);
  const h = harness({ minChars: 300, minLines: 20 });
  await running(h);
  h.output("bash-1", "a".repeat(300));
  assert.equal(h.notices.length, 1);
  await h.post("job_output", { job_id: "bash-1" }, { text: "", job: { id: "bash-1" } });
  h.output("bash-1", "b".repeat(300));
  assert.equal(h.notices.length, 2);
});

test("the deadline fires once at 10 minutes by default", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 60 * 60_000 });
  await running(h);
  mock.timers.tick(600_000);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /trigger: deadline/);
  assert.match(h.notices[0].text, /expected 10m/);
  mock.timers.tick(60 * 60_000);
  assert.equal(h.notices.length, 1, "the deadline is one-shot per job");
});

test("progress fires at most once per ten-minute floor while output continues", async (t) => {
  enableClock(t);
  // Duration and the progress floor are both capped at ten minutes: the first
  // tick belongs to the deadline, and progress reports the work after it.
  const h = harness({ quietMs: 60 * 60_000, deadlineMs: 600_000 });
  const progress = () => h.notices.filter((notice) => /trigger: progress/.test(notice.text));
  await running(h);
  h.output("bash-1", "working\n");
  mock.timers.tick(600_000);
  assert.match(h.notices[0].text, /trigger: deadline/);
  h.claim(h.notices[0].id);
  h.output("bash-1", "still going\n");
  mock.timers.tick(600_000);
  assert.equal(progress().length, 1);
  // Nothing new was produced, so the next floor has nothing to report.
  for (const notice of h.notices) h.claim(notice.id);
  mock.timers.tick(600_000);
  assert.equal(progress().length, 1);
  for (const notice of h.notices) h.claim(notice.id);
  h.output("bash-1", "more\n");
  mock.timers.tick(600_000);
  assert.equal(progress().length, 2);
});

test("a settled job nobody read reports uncollected once", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 60 * 60_000, deadlineMs: 10 * 60 * 60_000 });
  const job = await running(h);
  job.status = "completed";
  h.fire({ type: "settled", job, cause: "producer" });
  mock.timers.tick(299_000);
  assert.equal(h.notices.length, 0);
  mock.timers.tick(1_000);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /trigger: uncollected/);
  mock.timers.tick(60 * 60_000);
  assert.equal(h.notices.length, 1, "uncollected is the last notice for a job");
});

test("reading a settled job suppresses the uncollected notice", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 60 * 60_000, deadlineMs: 10 * 60 * 60_000 });
  const job = await running(h);
  job.status = "completed";
  h.fire({ type: "settled", job, cause: "producer" });
  await h.post(
    "job_output",
    { job_id: "bash-1" },
    { text: "", job: { id: "bash-1", output: { total: 0 } } },
  );
  mock.timers.tick(10 * 60_000);
  assert.equal(h.notices.length, 0);
});
