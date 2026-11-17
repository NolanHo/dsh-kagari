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
    watchdog(args) {
      return tools.get("job_watchdog").execute(args, { agent: { id: "owner" } });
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
  mock.timers.tick(4 * 60_000);
  assert.equal(h.notices.length, 0);
  mock.timers.tick(60_000);
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].kind, "followup");
  assert.match(h.notices[0].text, /trigger: stalled/);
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
  mock.timers.tick(5 * 60_000);
  assert.equal(h.notices.length, 1);
  await h.post(
    "job_output",
    { job_id: "bash-1" },
    { text: "", job: { id: "bash-1", output: { total: 0 } } },
  );
  mock.timers.tick(4 * 60_000);
  assert.equal(h.notices.length, 1);
  mock.timers.tick(60_000);
  assert.equal(h.notices.length, 2);
  assert.match(h.notices[1].text, /trigger: stalled/);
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
  // job_watchdog likewise must not arm the held policy early.
  await h.watchdog({ job_id: "bash-1" });
  mock.timers.tick(60_000);
  assert.equal(h.notices.length, 0);
  await h.post("job_bypass", { job_id: "bash-1" }, { accepted: true, jobId: "bash-1" });
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /trigger: stalled/);
  assert.match(h.notices[0].text, /quiet 15s/);
});

test("overdue is one-shot until the duration is extended", async (t) => {
  enableClock(t);
  const h = harness({ durationMs: 60_000, quietMs: 30_000 });
  await running(h);
  const tick = (ms) => {
    for (let left = ms; left > 0; left -= 15_000) mock.timers.tick(Math.min(15_000, left));
  };
  tick(30_000);
  assert.equal(h.notices.filter((notice) => /trigger: stalled/.test(notice.text)).length, 1);
  h.claim(h.notices[0].id);
  tick(30_000);
  const overdue = () => h.notices.filter((notice) => /trigger: overdue/.test(notice.text));
  assert.equal(overdue().length, 1);
  tick(60_000);
  assert.equal(overdue().length, 1);
  const out = await h.watchdog({ job_id: "bash-1", expect: { duration: "2m" } });
  assert.equal(out.expect.durationMs, 120_000);
  // The read keeps this assertion about the overdue state machine.
  await h.post("job_output", { job_id: "bash-1" }, { text: "", job: { id: "bash-1" } });
  tick(15_000);
  assert.equal(overdue().length, 2);
  h.claim(overdue()[1].id);
  // Re-declaring the same value is not an extension and must not re-arm.
  await h.watchdog({ job_id: "bash-1", expect: { duration: "2m" } });
  tick(15_000);
  assert.equal(overdue().length, 2);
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
  assert.match(h.notices[0].text, /trigger: stalled/);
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

test("the wake budget degrades repeated notices to injection", async (t) => {
  enableClock(t);
  const h = harness({ wakeBudget: 2, minChars: 300, minLines: 20 });
  await running(h);
  for (let index = 0; index < 3; index += 1) {
    h.output("bash-1", "x".repeat(300));
    h.claim(h.notices[index].id);
  }
  assert.deepEqual(
    h.notices.map((notice) => notice.kind),
    ["followup", "followup", "inject"],
  );
});

test("job_watchdog adds keywords and expects without replacing the policy", async (t) => {
  enableClock(t);
  const h = harness();
  await running(h);
  const out = await h.watchdog({ job_id: "bash-1", keywords: ["ERROR"] });
  assert.equal(out.accepted, true);
  h.output("bash-1", "ERROR: failed");
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /keyword "ERROR"/);
});

test("job_watchdog clamps an extension to 2x and reports it", async (t) => {
  enableClock(t);
  const h = harness();
  await running(h);
  const out = await h.watchdog({ job_id: "bash-1", expect: { duration: "8h", quiet: "5s" } });
  assert.equal(out.expect.durationMs, 60 * 60_000);
  assert.equal(out.expect.quietMs, 15_000);
  assert.ok(out.expect.notes.some((note) => note.includes("duration clamped from 8h to 1h")));
  assert.ok(out.expect.notes.some((note) => note.includes("quiet clamped from 5s to 15s")));
  const rendered = h.tools.get("job_watchdog").output.render({}, out)[0].text;
  assert.match(rendered, /expect: duration clamped/);
  // Each extension may not exceed 2x the previous value; the hard cap is 4h.
  const second = await h.watchdog({ job_id: "bash-1", expect: { duration: "3h" } });
  assert.equal(second.expect.durationMs, 2 * 60 * 60_000);
  const third = await h.watchdog({ job_id: "bash-1", expect: { duration: "10h" } });
  assert.equal(third.expect.durationMs, 4 * 60 * 60_000);
});

test("a duration-only change still clamps quiet and reports it", async (t) => {
  enableClock(t);
  const h = harness();
  await running(h);
  const out = await h.watchdog({ job_id: "bash-1", expect: { duration: "1m" } });
  assert.equal(out.expect.durationMs, 60_000);
  assert.equal(out.expect.quietMs, 60_000);
  assert.ok(
    out.expect.notes.some((note) => note.includes("quiet clamped from 5m to 1m (job duration)")),
  );
});

test("an initial declaration is capped at 10 minutes even when observation is disabled", async (t) => {
  enableClock(t);
  const h = harness({ enabled: false });
  h.addJob("bash-1");
  const out = await h.watchdog({ job_id: "bash-1", expect: { duration: "2h" } });
  assert.equal(out.accepted, true);
  assert.equal(out.expect.durationMs, 10 * 60_000);
  assert.ok(out.expect.notes.some((note) => note.includes("duration clamped from 2h to 10m")));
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

test("an explicit policy owns the settlement notice", async (t) => {
  enableClock(t);
  const h = harness();
  const job = await running(h);
  await h.watchdog({ job_id: "bash-1" });
  h.fire({
    type: "settled",
    job: { ...job, status: "completed", detail: "exit code: 3" },
    cause: "producer",
    awaited: false,
  });
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /trigger: settled/);
  assert.match(h.notices[0].text, /bash-1.*completed/);
  assert.match(h.notices[0].text, /detail: exit code: 3/);
  assert.doesNotMatch(h.notices[0].text, /job_kill/);
});

test("redirection and unknown jobs are handled", async (t) => {
  enableClock(t);
  const h = harness();
  await running(h);
  const out = await h.watchdog({ job_id: "bash-1", watch_target: "monitor" });
  assert.equal(out.target, "monitor");
  const missing = await h.watchdog({ job_id: "bash-404" });
  assert.deepEqual(missing, { accepted: false, jobId: "bash-404", target: "" });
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
  assert.match(text, /\[expect\] quiet clamped from 1h to 30m \(job duration\)/);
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
  assert.match(text, /\[expect\] quiet clamped from 5m to 1m \(job duration\)/);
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
  assert.match(text, /\[expect\] quiet clamped from 1h to 30m \(job duration\)/);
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
  assert.match(h.notices[1].text, /trigger: stalled/);
});

test("a settlement notice bypasses displacement suppression", async (t) => {
  enableClock(t);
  const h = harness({ minChars: 300, minLines: 20 });
  const job = await running(h);
  await h.watchdog({ job_id: "bash-1" });
  h.output("bash-1", "a".repeat(300));
  assert.equal(h.notices.length, 1);
  h.fire({
    type: "settled",
    job: { ...job, status: "completed" },
    cause: "producer",
    awaited: false,
  });
  assert.equal(h.notices.length, 2);
  assert.match(h.notices[1].text, /trigger: settled/);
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

test("the old every_ms parameter is gone", async (t) => {
  enableClock(t);
  const h = harness();
  const parameters = h.tools.get("job_watchdog").parameters.properties;
  assert.equal("every_ms" in parameters, false);
  assert.equal("expect" in parameters, true);
  assert.deepEqual(parameters.expect.properties.duration.oneOf, [
    { type: "string" },
    { type: "number" },
  ]);
  assert.deepEqual(parameters.expect.properties.quiet.oneOf, [
    { type: "string" },
    { type: "number" },
  ]);
});

test("job_watchdog has call and result cards", () => {
  const h = harness();
  const tool = h.tools.get("job_watchdog");
  assert.deepEqual(tool.presentCall({ job_id: "bash-1" }), {
    card: "generic",
    title: "Observe bash-1",
  });
  const result = {
    content: [{ type: "text", text: "notifications for bash-1 -> owner" }],
    isError: false,
    meta: { accepted: true, jobId: "bash-1", target: "owner" },
  };
  assert.deepEqual(tool.presentResult({}, result), {
    card: "generic",
    title: "Job notifications configured",
    content: result.content,
  });
});
