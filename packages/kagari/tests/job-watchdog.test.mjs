import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { apply, inject } from "../lib/plugins/job-watchdog/index.js";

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
  const removedNoticeIds = [];
  const agent = {
    id: "owner",
    status: "idle",
    inbox: {
      remove(id) {
        removedNoticeIds.push(id);
        return true;
      },
    },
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
  const handle = apply(ctx, config);
  return {
    tools,
    notices,
    removedNoticeIds,
    agent,
    handle,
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
    async preExecute(name, args, decision = { kind: "allow" }) {
      const handler = handlers.get("tools/pre-execute");
      assert.ok(handler, "job-watchdog registered a tools/pre-execute hook");
      const execObj = { name, arguments: args, agent: { id: "owner" } };
      await handler(execObj, async () => decision);
      return execObj;
    },
    async post(name, args, value, { isError = false, exec: execOverride } = {}) {
      const handler = handlers.get("tools/result");
      assert.ok(handler, "job-watchdog registered a tools/result observer");
      return handler(execOverride ?? { name, arguments: args, agent: { id: "owner" } }, {
        isError,
        content: [{ type: "text", text: "tool result" }],
        value,
      });
    },
    claim(id) {
      const handler = handlers.get("agent/inbox/claimed");
      assert.ok(handler, "job-watchdog registered an inbox-claimed hook");
      handler({ agent, message: { id } });
    },
    discard(id) {
      const handler = handlers.get("agent/inbox/discarded");
      assert.ok(handler, "job-watchdog registered an inbox-discarded hook");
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
async function running(h, id = "bash-1", overrides = {}, value) {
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
  assert.match(textOf(added), /trigger: output threshold/);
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

test("periodic progress heartbeats without output do not defeat silent detection", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 60_000 });
  const job = await running(h);
  // Simulate kagari-bash's 10s elapsed progress ticks while the process hangs
  // with zero output.
  for (let tick = 0; tick < 6; tick += 1) {
    h.fire({ type: "progress", job });
    mock.timers.tick(10_000);
  }
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /trigger: silent/);
});

test("declares tools in inject so DSH delivers Scoped<ToolsService> tools/result events", () => {
  assert.ok(inject.includes("tools"), "tools must be injected for tools/result delivery");
  assert.ok(inject.includes("jobs"));
  assert.ok(inject.includes("agents"));
});

test("job_output match wait counts as attention and resets the silent clock", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 30_000 });
  await running(h);
  mock.timers.tick(15_000);
  await h.post(
    "job_output",
    { job_id: "bash-1", match: "ready" },
    { job: { id: "bash-1", status: "running" }, text: "" },
  );
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 0, "silent window restarted when job_output inspected the job");
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /trigger: silent/);
});

test("a held decision stays unarmed until job_bypass", async (t) => {
  enableClock(t);
  const h = harness();
  h.register(h.addJob("bash-1"));
  await h.post(
    "bash",
    { command: "rm -r /tmp/x", description: "x" },
    { kind: "held", jobId: "bash-1" },
  );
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

test("after wakeBudget is spent, silent does not re-arm refreshOnStep every 15s tick or via output dribbles", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 15_000, wakeBudget: 1, minChars: 100, minLines: 20 });
  await running(h);

  // Spend the single wake budget via output threshold.
  h.output("bash-1", "a".repeat(100));
  assert.equal(h.notices.length, 1);
  h.claim(h.notices[0].id);

  // Job goes quiet: wakeBudget is spent, so silent arms one step-boundary notice
  // and marks silent announced so subsequent 15s ticks do NOT re-arm it.
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 1);
  const firstStep = await h.preStep("owner");
  assert.equal(firstStep.messages.length, 1);
  assert.match(textOf(firstStep.messages[0]), /trigger: silent/);

  // Multiple 15s ticks later: no infinite step-boundary alert loop.
  mock.timers.tick(60_000);
  const secondStep = await h.preStep("owner");
  assert.equal(secondStep.messages.length, 0, "must not re-arm refreshOnStep every tick");

  // Small output dribble after wakeBudget is spent does NOT re-arm silent without job_output attention.
  h.output("bash-1", "tick\n");
  mock.timers.tick(30_000);
  const thirdStep = await h.preStep("owner");
  assert.equal(
    thirdStep.messages.length,
    0,
    "output dribble must not re-arm silent after budget spent",
  );

  // Explicit job_output attention resets wakes and re-enables silent detection cleanly.
  await h.post("job_output", { job_id: "bash-1" }, { text: "", job: { id: "bash-1" } });
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 2);
  assert.match(h.notices[1].text, /trigger: silent/);
});

test("interactive jobs do not auto-arm silent alerts but still enforce deadline", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 15_000, deadlineMs: 60_000 });
  const job = h.addJob("pty-1", { kind: "interactive" });
  h.register(job);

  // Interactive PTYs legitimately sit idle waiting for job_input.
  mock.timers.tick(45_000);
  assert.equal(h.notices.length, 0, "interactive job must not fire silent alerts");

  // Deadline still fires once at 60s.
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].text, /trigger: deadline/);
});

test("in-flight job_output wait suppresses silent notices, onRead removes queued notice, and discarded clears pending", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 15_000 });
  await running(h);

  // Start an in-flight blocking job_output wait.
  const execObj = await h.preExecute("job_output", { job_id: "bash-1", wait: true });
  mock.timers.tick(45_000);
  assert.equal(h.notices.length, 0, "silent alerts suppressed while job_output wait is in flight");

  // Even an errored job_output wait must release the in-flight counter.
  await h.post("job_output", { job_id: "bash-1", wait: true }, undefined, {
    isError: true,
    exec: execObj,
  });
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 1, "silent fires once wait finishes");
  const firstId = h.notices[0].id;

  // Reading the job via job_output removes the still-queued pending notice from inbox.
  await h.post("job_output", { job_id: "bash-1" }, { text: "", job: { id: "bash-1" } });
  assert.deepEqual(h.removedNoticeIds, [firstId]);

  // Next silent alert; discarding it from inbox unlocks pendingNoticeId.
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 2);
  h.discard(h.notices[1].id);
  h.output("bash-1", "resumed\n");
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 3, "discarded notice must clear pendingNoticeId");
});

test("deduplicates multi-scope mounts across Cordis traceable proxies and hands off leadership on dispose", async (t) => {
  enableClock(t);
  const origSym = Symbol.for("cordis.original");
  const scopeSym = Symbol("dsh.scope");
  const delivered = [];
  const owner = {
    id: "owner",
    status: "idle",
    followup(m) {
      delivered.push(m);
    },
    inject(m) {
      delivered.push(m);
    },
  };
  const jobsMap = new Map();
  const jobListeners = new Set();
  const rawAgents = { get: (id) => (id === "owner" ? owner : undefined) };
  const rawJobs = {
    events: {
      subscribe(_filter, cb) {
        jobListeners.add(cb);
        return () => jobListeners.delete(cb);
      },
    },
    get: (id) => jobsMap.get(id),
    readAt: () => ({ chunks: [], next: 0, lossy: false }),
  };
  const wrap = (raw) =>
    new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === origSym) return target;
        return Reflect.get(target, prop, receiver);
      },
    });
  const makeScoped = () => {
    const scopeKey = {};
    const handlers = new Map();
    const cleanups = [];
    const ctx = {
      [scopeSym]: scopeKey,
      get agents() {
        return wrap(rawAgents);
      },
      get jobs() {
        return wrap(rawJobs);
      },
      on(ev, fn) {
        handlers.set(ev, fn);
        return () => handlers.delete(ev);
      },
      effect(run) {
        const off = run();
        if (typeof off === "function") cleanups.push(off);
        return () => {};
      },
    };
    return {
      ctx,
      handlers,
      dispose() {
        for (const fn of cleanups.splice(0)) fn();
      },
    };
  };

  const s1 = makeScoped();
  const s2 = makeScoped();
  const h1 = apply(s1.ctx, { quietMs: 15_000, managedTimer: false });
  const h2 = apply(s2.ctx, { quietMs: 15_000, managedTimer: false });

  const job = { id: "j1", kind: "bash", owner: "owner", status: "running", startedAt: Date.now() };
  jobsMap.set("j1", job);
  for (const cb of jobListeners) cb({ type: "registered", job });
  s2.handlers.get("tools/result")(
    { name: "bash", arguments: { run_in_background: true }, agent: owner },
    { isError: false, value: { kind: "background", jobId: "j1" } },
  );

  mock.timers.tick(15_000);
  h1.check();
  h2.check();
  assert.equal(delivered.length, 1, "only host leader must emit silent notice");

  // Dispose leader and verify handoff to second mount.
  s2.handlers.get("agent/inbox/claimed")({ agent: owner, message: delivered[0] });
  s1.dispose();
  for (const cb of jobListeners) cb({ type: "output", id: "j1" });
  mock.timers.tick(15_000);
  h2.check();
  assert.equal(delivered.length, 2, "surviving mount takes over leadership");
  s2.dispose();
});

test("backs off silent intervals after repeated alerts and caps lifetime alerts even across job_output reads", async (t) => {
  enableClock(t);
  const h = harness({ quietMs: 15_000, wakeBudget: 2, deadlineMs: 10 * 60_000 });
  await running(h);

  // First 3 silent alerts fire at 1x quietMs (15s) when explicitly read between alerts.
  for (let i = 1; i <= 3; i += 1) {
    mock.timers.tick(15_000);
    assert.equal(h.notices.length, i, `alert #${i} fires at 1x quietMs`);
    h.claim(h.notices[i - 1].id);
    await h.post("job_output", { job_id: "bash-1" }, { text: "", job: { id: "bash-1" } });
  }

  // 4th silent alert backs off to 2x quietMs (30s): silent at 15s, fires at 30s.
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 3, "4th silent alert must back off past 1x quietMs");
  mock.timers.tick(15_000);
  assert.equal(h.notices.length, 4, "4th silent alert fires at 2x quietMs");
  assert.match(h.notices[3].text, /quiet 30s/);
  h.claim(h.notices[3].id);
  await h.post("job_output", { job_id: "bash-1" }, { text: "", job: { id: "bash-1" } });

  // Continue driving alerts until lifetime cap (10); beyond the cap, neither job_output nor output dribbles re-arm silent.
  for (let i = 5; i <= 10; i += 1) {
    mock.timers.tick(60_000);
    assert.equal(h.notices.length, i);
    h.claim(h.notices[i - 1].id);
    await h.post("job_output", { job_id: "bash-1" }, { text: "", job: { id: "bash-1" } });
  }
  const silentCount = () => h.notices.filter((n) => /trigger: silent/.test(n.text)).length;
  mock.timers.tick(120_000);
  assert.equal(silentCount(), 10, "lifetime silent cap prevents alert storms");
  h.output("bash-1", "periodic dribble\n");
  mock.timers.tick(120_000);
  assert.equal(
    silentCount(),
    10,
    "output dribbles must not re-arm silent once lifetime cap is reached",
  );
});

test("uses activeSettings().watchInteractiveSilent after leadership handoff", async (t) => {
  enableClock(t);
  const origSym = Symbol.for("cordis.original");
  const scopeSym = Symbol("dsh.scope");
  const delivered = [];
  const owner = {
    id: "owner",
    status: "idle",
    followup(m) {
      delivered.push(m);
    },
    inject(m) {
      delivered.push(m);
    },
  };
  const jobsMap = new Map();
  const jobListeners = new Set();
  const rawAgents = { get: (id) => (id === "owner" ? owner : undefined) };
  const rawJobs = {
    events: {
      subscribe(_filter, cb) {
        jobListeners.add(cb);
        return () => jobListeners.delete(cb);
      },
    },
    get: (id) => jobsMap.get(id),
    readAt: () => ({ chunks: [], next: 0, lossy: false }),
  };
  const wrap = (raw) =>
    new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === origSym) return target;
        return Reflect.get(target, prop, receiver);
      },
    });
  const makeScoped = () => {
    const scopeKey = {};
    const cleanups = [];
    const ctx = {
      [scopeSym]: scopeKey,
      get agents() {
        return wrap(rawAgents);
      },
      get jobs() {
        return wrap(rawJobs);
      },
      on() {
        return () => {};
      },
      effect(run) {
        const off = run();
        if (typeof off === "function") cleanups.push(off);
        return () => {};
      },
    };
    return {
      ctx,
      dispose() {
        for (const fn of cleanups.splice(0)) fn();
      },
    };
  };

  const s1 = makeScoped();
  const s2 = makeScoped();
  const h1 = apply(s1.ctx, { quietMs: 15_000, watchInteractiveSilent: false, managedTimer: false });
  const h2 = apply(s2.ctx, { quietMs: 15_000, watchInteractiveSilent: true, managedTimer: false });

  const job = {
    id: "pty-handoff",
    kind: "interactive",
    owner: "owner",
    status: "running",
    startedAt: Date.now(),
  };
  jobsMap.set("pty-handoff", job);
  for (const cb of jobListeners) cb({ type: "registered", job });

  // Leader s1 has watchInteractiveSilent: false -> no alert.
  mock.timers.tick(15_000);
  h1.check();
  assert.equal(delivered.length, 0);

  // Hand off leadership to s2 (watchInteractiveSilent: true) -> interactive silent fires!
  s1.dispose();
  h2.check();
  assert.equal(delivered.length, 1);
  assert.match(textOf(delivered[0]), /trigger: silent/);
  s2.dispose();
});
