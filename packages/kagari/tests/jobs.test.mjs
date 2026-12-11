import assert from "node:assert/strict";
import test from "node:test";
import {
  apply,
  compileMatch,
  jobTimingNote,
  name,
  resolveTimeout,
} from "../lib/plugins/jobs/index.js";
import { assertToolOutputContract } from "./tool-output-contract.mjs";

function createHarness(config = {}) {
  const tools = new Map();
  const sections = [];
  const controllers = [];
  const jobSubscribers = new Set();
  const eventHandlers = new Map();
  const inboxMessages = [];
  const followups = [];
  const injects = [];

  const agent = {
    id: "agent-1",
    status: "idle",
    inbox: {
      nextStep: [],
      remove(messageId) {
        const idx = inboxMessages.findIndex((m) => m.id === messageId);
        if (idx >= 0) inboxMessages.splice(idx, 1);
      },
    },
    followup(msg) {
      followups.push(msg);
      inboxMessages.push(msg);
    },
    inject(msg) {
      injects.push(msg);
      inboxMessages.push(msg);
    },
  };

  /** In-memory job records mirroring dsh-jobs semantics (read cursor vs readAt). */
  const records = new Map();
  const waiters = new Map();

  const emitJobEvent = (event) => {
    for (const listener of Array.from(jobSubscribers)) listener(event);
  };

  const addJob = (
    id,
    { status = "running", label = "cmd", startedAt = Date.now(), finishedAt, kind = "bash" } = {},
  ) => {
    const rec = {
      id,
      kind,
      label,
      owner: agent.id,
      status,
      startedAt,
      finishedAt: status === "running" ? undefined : (finishedAt ?? Date.now()),
      detail: status === "running" ? undefined : "exit code: 0",
      chunks: [],
      readCursor: 0,
      outputLimitBytes: undefined,
      result: undefined,
    };
    records.set(id, rec);
    return rec;
  };

  const pushOutput = (id, text, channel = "stdout") => {
    const rec = records.get(id);
    rec.chunks.push({ channel, text });
    emitJobEvent({ type: "output", id, job: snapshot(rec) });
  };

  const settleJob = (id, status = "completed", detail = "exit code: 0") => {
    const rec = records.get(id);
    rec.status = status;
    rec.detail = detail;
    rec.finishedAt = Date.now();
    const pendingWaiters = waiters.get(id) ?? [];
    const awaited = pendingWaiters.length > 0;
    waiters.delete(id);
    for (const resolve of pendingWaiters) resolve(snapshot(rec));
    emitJobEvent({ type: "settled", job: snapshot(rec), cause: "producer", awaited });
  };

  const snapshot = (rec) => ({
    id: rec.id,
    kind: rec.kind,
    label: rec.label,
    owner: rec.owner,
    status: rec.status,
    detail: rec.detail,
    startedAt: rec.startedAt,
    finishedAt: rec.finishedAt,
    outputLimitBytes: rec.outputLimitBytes,
    output: {
      total: rec.chunks.reduce((sum, c) => sum + Buffer.byteLength(c.text), 0),
      spillPaths: [],
    },
  });

  const jobs = {
    attachController(label) {
      controllers.push(label);
      return () => {};
    },
    events: {
      subscribe(_filter, listener) {
        jobSubscribers.add(listener);
        return () => jobSubscribers.delete(listener);
      },
    },
    list() {
      return [...records.values()].map(snapshot);
    },
    get(id) {
      const rec = records.get(id);
      if (rec === undefined) throw new Error(`unknown job ${id}`);
      return snapshot(rec);
    },
    readAt(id, from) {
      const rec = records.get(id);
      if (rec === undefined) throw new Error(`unknown job ${id}`);
      const slice = rec.chunks.slice(from);
      return { chunks: slice, next: rec.chunks.length, lossy: false };
    },
    read(id) {
      const rec = records.get(id);
      if (rec === undefined) throw new Error(`unknown job ${id}`);
      const slice = rec.chunks.slice(rec.readCursor);
      rec.readCursor = rec.chunks.length;
      const result = rec.result;
      rec.result = undefined;
      return { chunks: slice, lossy: false, result, job: snapshot(rec) };
    },
    wait(id, timeoutMs, _owner, signal) {
      const rec = records.get(id);
      if (rec === undefined) return Promise.reject(new Error(`unknown job ${id}`));
      if (rec.status !== "running" && rec.status !== "stopping") {
        return Promise.resolve(snapshot(rec));
      }
      return new Promise((resolve, reject) => {
        const list = waiters.get(id) ?? [];
        const onResolve = (value) => {
          clearTimeout(timer);
          signal?.removeEventListener?.("abort", onAbort);
          resolve(value);
        };
        const onAbort = () => {
          clearTimeout(timer);
          const idx = list.indexOf(onResolve);
          if (idx >= 0) list.splice(idx, 1);
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        };
        const timer = setTimeout(() => {
          const idx = list.indexOf(onResolve);
          if (idx >= 0) list.splice(idx, 1);
          signal?.removeEventListener?.("abort", onAbort);
          resolve(snapshot(rec));
        }, timeoutMs);
        list.push(onResolve);
        waiters.set(id, list);
        if (signal?.aborted) onAbort();
        else signal?.addEventListener?.("abort", onAbort, { once: true });
      });
    },
    kill(id) {
      const rec = records.get(id);
      if (rec === undefined) throw new Error(`unknown job ${id}`);
      if (rec.status !== "running" && rec.status !== "stopping") return "already-finished";
      rec.status = "stopping";
      return "requested";
    },
  };

  const ctx = {
    jobs,
    tools: {
      register(def) {
        tools.set(def.name, def);
      },
    },
    systemPrompt: {
      getSectionOrder: () => 1600,
      section(sec) {
        sections.push(sec);
        return () => {};
      },
    },
    get(key) {
      if (key === "agents") return { get: (id) => (id === agent.id ? agent : undefined) };
      return undefined;
    },
    on(event, handler) {
      const list = eventHandlers.get(event) ?? [];
      list.push(handler);
      eventHandlers.set(event, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    effect(fn) {
      fn();
      return () => {};
    },
  };

  apply(ctx, config);
  const exec = (overrides = {}) => ({
    agent,
    signal: new AbortController().signal,
    ...overrides,
  });

  return {
    tools,
    sections,
    controllers,
    agent,
    addJob,
    pushOutput,
    settleJob,
    followups,
    injects,
    inboxMessages,
    emitHostEvent(event, payload) {
      for (const h of eventHandlers.get(event) ?? []) h(payload);
    },
    exec,
  };
}

test("registers job_output, job_list, job_kill and attaches controller", () => {
  const h = createHarness();
  assert.equal(name, "kagari-jobs");
  assert.deepEqual(
    [...h.tools.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ["job_kill", "job_list", "job_output"],
  );
  assert.deepEqual(h.controllers, ["kagari-jobs"]);
  assert.equal(h.sections[0].name, "tool:jobs");
});

test("resolveTimeout enforces explicit bounds and refuses out-of-range values", () => {
  assert.equal(resolveTimeout(undefined), 120_000);
  assert.equal(resolveTimeout(1_000), 1_000);
  assert.equal(resolveTimeout(600_000), 600_000);
  assert.throws(() => resolveTimeout(500), /below the 1000ms floor/);
  assert.throws(() => resolveTimeout(600_001), /exceeds the 600000ms cap/);
  assert.throws(() => resolveTimeout(Number.NaN), /must be a number/);
});

test("compileMatch supports literal substrings, safe regexes (including IPv4/timestamp/MAC), and rejects invalid or ReDoS inputs", () => {
  assert.equal(compileMatch(undefined, false), undefined);
  assert.throws(() => compileMatch(undefined, true), /requires "match"/);
  assert.throws(() => compileMatch("", false), /non-empty string/);
  assert.equal(compileMatch("ready.").test("ready!"), false);
  assert.equal(compileMatch("ready.", true).test("ready!"), true);
  assert.equal(compileMatch("(READY|LISTENING) on :\\d+", true).test("READY on :8080"), true);
  // Safe fixed/small-bounded log regexes must be accepted.
  assert.equal(compileMatch("(\\d{2}:){2}\\d{2}", true).test("12:34:56"), true);
  assert.equal(compileMatch("(\\d{1,3}\\.){3}\\d{1,3}", true).test("192.168.1.42"), true);
  assert.equal(compileMatch("([0-9a-f]{2}:){5}[0-9a-f]{2}", true).test("aa:bb:cc:dd:ee:ff"), true);
  assert.throws(() => compileMatch("[unclosed", true), /invalid regex/);
  assert.throws(() => compileMatch("a".repeat(257), true), /exceeds 256 chars/);
  assert.throws(() => compileMatch("(a+)+", true), /unsafe regex/);
  assert.throws(() => compileMatch("([a-z]+)*", true), /unsafe regex/);
  assert.throws(() => compileMatch("(a*){2,}", true), /unsafe regex/);
  assert.throws(() => compileMatch("((foo)+)+", true), /unsafe regex/);
  assert.throws(() => compileMatch("(a?){25}", true), /unsafe regex/);
  assert.throws(() => compileMatch("(a|a)+", true), /unsafe regex/);
  assert.throws(() => compileMatch("(a|aa)+", true), /unsafe regex/);
  assert.throws(() => compileMatch("(\\w|\\d)+", true), /unsafe regex/);
});

test("job_output immediate read consumes unread delta once", async () => {
  const h = createHarness();
  h.addJob("bash-1");
  h.pushOutput("bash-1", "line 1\n");
  const out1 = await h.tools.get("job_output").execute({ job_id: "bash-1" }, h.exec());
  assert.equal(out1.text, "line 1\n");
  assert.equal(out1.waitState, undefined);

  const out2 = await h.tools.get("job_output").execute({ job_id: "bash-1" }, h.exec());
  assert.equal(out2.text, "");
});

test("job_output with match wakes event-driven and atomically advances the read cursor", async () => {
  const h = createHarness();
  h.addJob("bash-1");
  const tool = h.tools.get("job_output");

  const pending = tool.execute({ job_id: "bash-1", match: "READY", timeout_ms: 5_000 }, h.exec());
  setTimeout(() => {
    h.pushOutput("bash-1", "booting...\n");
    h.pushOutput("bash-1", "server READY on :8080\n");
  }, 15);

  const matched = await pending;
  assert.equal(matched.waitState, "matched");
  assert.match(matched.text, /server READY on :8080/);
  assert.equal(matched.job.status, "running");

  // Cursor was atomically advanced: a subsequent read must NOT replay the matched output.
  const follow = await tool.execute({ job_id: "bash-1" }, h.exec());
  assert.equal(follow.text, "");
});

test("job_output with match fails fast on settlement without emitting a duplicate completion notice", async () => {
  const h = createHarness();
  h.addJob("bash-1");
  const tool = h.tools.get("job_output");

  const pending = tool.execute(
    { job_id: "bash-1", match: "NEVER_APPEARS", timeout_ms: 5_000 },
    h.exec(),
  );
  setTimeout(() => {
    h.pushOutput("bash-1", "fatal error\n");
    h.settleJob("bash-1", "failed", "exit code: 1");
  }, 15);

  const settled = await pending;
  assert.equal(settled.waitState, "settled");
  assert.equal(settled.job.status, "failed");
  assert.match(settled.text, /fatal error/);
  assert.equal(h.followups.length, 0, "awaited settlement must not send a duplicate notice");
  assert.equal(h.injects.length, 0);

  // Subsequent read sees nothing left to replay.
  const after = await tool.execute({ job_id: "bash-1" }, h.exec());
  assert.equal(after.text, "");
});

test("job_output wait returns early when the user steers the agent", async () => {
  const h = createHarness();
  h.addJob("bash-1");
  const tool = h.tools.get("job_output");

  const pending = tool.execute({ job_id: "bash-1", wait: true, timeout_ms: 5_000 }, h.exec());
  setTimeout(() => {
    h.agent.inbox.nextStep.push({ id: "u-1", source: { kind: "user" } });
    h.emitHostEvent("agent/inbox/inserted", { agent: h.agent });
  }, 15);

  const result = await pending;
  assert.equal(result.waitState, "steered");
  assert.match(result.job.detail, /user steered/);
});

test("completion notice delivers inline for small outputs and withdraws if job_output reads first", async () => {
  const h = createHarness();
  h.addJob("bash-1", { label: "pytest" });
  h.pushOutput("bash-1", "3 passed\n");
  h.settleJob("bash-1", "completed", "exit code: 0");

  assert.equal(h.followups.length, 1);
  assert.match(h.followups[0].content[0].text, /3 passed/);

  // Reading before the notice is logged withdraws it and preserves the held output.
  const out = await h.tools.get("job_output").execute({ job_id: "bash-1" }, h.exec());
  assert.match(out.text, /3 passed/);
  assert.equal(h.inboxMessages.length, 0);
});

test("jobTimingNote annotates long-running jobs after wait", async () => {
  assert.equal(jobTimingNote({ startedAt: 1_000 }, 30_000), undefined);
  assert.equal(jobTimingNote({ startedAt: 0 }, 90_000), "job running 1m 30s");
  assert.equal(jobTimingNote({ startedAt: 0, finishedAt: 120_000 }), "job ran 2m 0s");

  const h = createHarness();
  h.addJob("bash-long", { status: "completed", startedAt: Date.now() - 95_000 });
  const out = await h.tools
    .get("job_output")
    .execute({ job_id: "bash-long", wait: true, timeout_ms: 5_000 }, h.exec());
  assert.match(out.text, /\[job ran /);
});

test("job_list and job_kill suppress duplicate notices on model-requested kills", async () => {
  const h = createHarness();
  h.addJob("bash-1", { label: "build" });
  const jobList = h.tools.get("job_list");
  const list = await jobList.execute({}, h.exec());
  assert.equal(list.jobs.length, 1);
  assert.equal(list.jobs[0].id, "bash-1");
  assert.equal(list.total, 1);
  assert.equal(list.omittedFinished, 0);
  assert.equal(list.status, "all");
  assertToolOutputContract(jobList, {}, list);

  const jobKill = h.tools.get("job_kill");
  const killed = await jobKill.execute({ job_id: "bash-1" }, h.exec());
  assert.equal(killed.outcome, "cancellation-requested");
  assertToolOutputContract(jobKill, { job_id: "bash-1" }, killed);
  h.settleJob("bash-1", "killed", "signal SIGTERM");
  assert.equal(h.followups.length, 0);
});

test("job_output({ tail }) keeps only the last N unread lines and advances cursor atomically", async () => {
  const h = createHarness();
  h.addJob("bash-noisy", { label: "build" });
  h.pushOutput("bash-noisy", "line-1\nline-2\nline-3\nline-4\nline-5\n");

  const trimmed = await h.tools
    .get("job_output")
    .execute({ job_id: "bash-noisy", tail: 2 }, h.exec());
  assert.equal(trimmed.text, "[... omitted 3 earlier lines ...]\nline-4\nline-5\n");

  // Cursor advanced past all 5 lines, so a follow-up read returns empty.
  const next = await h.tools.get("job_output").execute({ job_id: "bash-noisy" }, h.exec());
  assert.equal(next.text, "");

  // Invalid tail bounds fail loud.
  await assert.rejects(
    h.tools.get("job_output").execute({ job_id: "bash-noisy", tail: 0 }, h.exec()),
    /"tail" must be an integer within 1-2000/,
  );
  await assert.rejects(
    h.tools.get("job_output").execute({ job_id: "bash-noisy", tail: 5000 }, h.exec()),
    /"tail" must be an integer within 1-2000/,
  );
});

test("job_list caps finished jobs by default while keeping all active jobs and supports status/limit filters", async () => {
  const h = createHarness();
  const jobList = h.tools.get("job_list");

  // Empty states survive DSH snapshotJsonValue() cloning and render filter-specific labels.
  for (const [args, expectedText] of [
    [{}, "(no background jobs)"],
    [{ status: "active" }, "(no active background jobs)"],
    [{ status: "finished" }, "(no finished background jobs)"],
  ]) {
    const emptyValue = await jobList.execute(args, h.exec());
    const { content } = assertToolOutputContract(jobList, args, emptyValue);
    assert.equal(content[0].text, expectedText);
  }

  for (let i = 1; i <= 30; i += 1) {
    h.addJob(`done-${i}`, { label: `task-${i}`, status: "completed" });
  }
  h.addJob("live-1", { label: "long-train", status: "running" });
  h.addJob("live-2", { label: "watcher", status: "stopping" });

  // Default returns all active (2) + 25 most recent finished (27 total), omitting 5 oldest finished.
  const def = await jobList.execute({}, h.exec());
  assert.equal(def.jobs.length, 27);
  assert.equal(def.total, 32);
  assert.equal(def.omittedFinished, 5);
  assert.equal(def.status, "all");
  assert.equal(def.jobs[0].id, "live-1");
  assert.equal(def.jobs[1].id, "live-2");
  assert.equal(def.jobs[2].id, "done-6");
  assert.equal(def.jobs[26].id, "done-30");
  // assertToolOutputContract clones & freezes `def` before calling output.render (mirroring DSH snapshotJsonValue).
  const { content: defContent } = assertToolOutputContract(jobList, {}, def);
  assert.match(defContent[0].text, /5 earlier finished job\(s\) omitted; total 32/);

  // status: "active" returns only running/stopping jobs.
  const activeOnly = await jobList.execute({ status: "active" }, h.exec());
  assert.deepEqual(
    activeOnly.jobs.map((j) => j.id),
    ["live-1", "live-2"],
  );
  assert.equal(activeOnly.omittedFinished, 0);
  assert.equal(activeOnly.status, "active");
  assertToolOutputContract(jobList, { status: "active" }, activeOnly);

  // status: "finished" with explicit limit=3 returns last 3 finished jobs and prints omission banner after cloning.
  const recentFinished = await jobList.execute({ status: "finished", limit: 3 }, h.exec());
  assert.deepEqual(
    recentFinished.jobs.map((j) => j.id),
    ["done-28", "done-29", "done-30"],
  );
  assert.equal(recentFinished.omittedFinished, 27);
  assert.equal(recentFinished.status, "finished");
  const { content: finContent } = assertToolOutputContract(
    jobList,
    { status: "finished", limit: 3 },
    recentFinished,
  );
  assert.match(finContent[0].text, /27 earlier finished job\(s\) omitted; total 32/);
});

test("job_output wait aborts cleanly via try/finally without leaking inbox or job-event listeners", async () => {
  const jobSubscribers = new Set();
  const inboxListeners = new Set();
  const tools = new Map();
  const agent = { id: "agent-leak", status: "running", inbox: { nextStep: [] } };
  const rec = {
    id: "j-leak",
    kind: "bash",
    label: "long",
    owner: agent.id,
    status: "running",
    startedAt: Date.now(),
    output: { total: 0, spillPaths: [] },
  };
  const ctx = {
    jobs: {
      attachController: () => () => {},
      events: {
        subscribe(_filter, listener) {
          jobSubscribers.add(listener);
          return () => jobSubscribers.delete(listener);
        },
      },
      list: () => [rec],
      get: () => rec,
      readAt: () => ({ chunks: [], next: 0, lossy: false }),
      read: () => ({ chunks: [], lossy: false, job: rec }),
      wait(_id, _timeoutMs, _owner, signal) {
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener?.("abort", onAbort, { once: true });
        });
      },
      kill: () => "requested",
    },
    tools: { register: (def) => tools.set(def.name, def) },
    systemPrompt: { getSectionOrder: () => 1600, section: () => () => {} },
    get: () => undefined,
    on(event, handler) {
      if (event === "agent/inbox/inserted") {
        inboxListeners.add(handler);
        return () => inboxListeners.delete(handler);
      }
      return () => {};
    },
    effect(fn) {
      fn();
      return () => {};
    },
  };

  apply(ctx);
  // Settlement coordinator holds 1 persistent subscriber.
  const baseJobSubs = jobSubscribers.size;
  const ac = new AbortController();
  const pending = tools
    .get("job_output")
    .execute({ job_id: "j-leak", match: "DONE", timeout_ms: 5_000 }, { agent, signal: ac.signal });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inboxListeners.size, 1);
  assert.equal(jobSubscribers.size, baseJobSubs + 1);

  ac.abort();
  await assert.rejects(pending, /aborted/);
  assert.equal(inboxListeners.size, 0, "inbox listener must be disposed on abort");
  assert.equal(jobSubscribers.size, baseJobSubs, "jobs.events listener must be disposed on abort");
});

test("job_output with match scans from consumed ring offset and never rematches already-consumed output", async () => {
  const h = createHarness();
  h.addJob("bash-cursor");
  const tool = h.tools.get("job_output");

  // Emit initial READY and consume it with a regular job_output read.
  h.pushOutput("bash-cursor", "phase 1 READY\n");
  const first = await tool.execute({ job_id: "bash-cursor" }, h.exec());
  assert.equal(first.text, "phase 1 READY\n");

  // Now wait for a NEW "READY" — must NOT immediately rematch the already-consumed "phase 1 READY".
  let resolvedEarly = false;
  const waiting = tool
    .execute({ job_id: "bash-cursor", match: "READY", timeout_ms: 5_000 }, h.exec())
    .then((value) => {
      resolvedEarly = true;
      return value;
    });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(resolvedEarly, false, "match must not rematch already-consumed output");

  // Push fresh output containing READY -> now it matches and consumes only the new output.
  h.pushOutput("bash-cursor", "phase 2 READY\n");
  const matched = await waiting;
  assert.equal(matched.waitState, "matched");
  assert.equal(matched.text, "phase 2 READY\n");
});

test("job_output with match respects byte-offset ring cursors (matching DSH jobs-local) and clears cursor on removed", async () => {
  const subscribers = new Set();
  const tools = new Map();
  const agent = { id: "agent-ring", status: "running", inbox: { nextStep: [] } };
  const ring = [];
  let totalBytes = 0;
  let modelCursor = 0;
  const snapshot = () => ({
    id: "j-ring",
    kind: "bash",
    label: "server",
    owner: agent.id,
    status: "running",
    startedAt: Date.now(),
    output: { total: totalBytes, spillPaths: [] },
  });
  const push = (text) => {
    const bytes = Buffer.byteLength(text);
    ring.push({ at: totalBytes, bytes, channel: "stdout", text });
    totalBytes += bytes;
    for (const sub of subscribers) sub({ type: "output", id: "j-ring", job: snapshot() });
  };

  apply({
    jobs: {
      attachController: () => () => {},
      events: {
        subscribe(_f, fn) {
          subscribers.add(fn);
          return () => subscribers.delete(fn);
        },
      },
      list: () => [snapshot()],
      get: () => snapshot(),
      readAt(_id, from) {
        return {
          chunks: ring.filter((c) => c.at + c.bytes > from),
          next: totalBytes,
          lossy: false,
        };
      },
      read() {
        const chunks = ring.filter((c) => c.at + c.bytes > modelCursor);
        modelCursor = totalBytes;
        return { chunks, lossy: false, job: snapshot() };
      },
      wait(_id, timeoutMs, _owner, signal) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(snapshot()), timeoutMs);
          signal?.addEventListener?.(
            "abort",
            () => {
              clearTimeout(timer);
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true },
          );
        });
      },
      kill: () => "requested",
    },
    tools: { register: (def) => tools.set(def.name, def) },
    systemPrompt: { getSectionOrder: () => 1600, section: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    effect(fn) {
      fn();
      return () => {};
    },
  });

  const tool = tools.get("job_output");
  push("epoch 1 DONE\n");
  const r1 = await tool.execute(
    { job_id: "j-ring" },
    { agent, signal: new AbortController().signal },
  );
  assert.equal(r1.text, "epoch 1 DONE\n");

  const pending = tool.execute(
    { job_id: "j-ring", match: "DONE", timeout_ms: 5_000 },
    { agent, signal: new AbortController().signal },
  );
  setTimeout(() => push("epoch 2 DONE\n"), 20);
  const r2 = await pending;
  assert.equal(r2.waitState, "matched");
  assert.equal(r2.text, "epoch 2 DONE\n");

  // Simulate job removal clearing cursor state cleanly.
  for (const sub of subscribers) sub({ type: "removed", job: snapshot() });
});

test("registers job_output with betterPtc synchronously via ctx.get and disposes on unload", () => {
  const registered = [];
  let disposed = 0;
  const cleanups = [];
  apply({
    jobs: {
      attachController: () => () => {},
      events: { subscribe: () => () => {} },
      list: () => [],
      get: () => undefined,
      read: () => ({ chunks: [] }),
      wait: async () => ({ status: "completed" }),
      kill: () => "requested",
      start: () => "j-1",
      remove: () => {},
    },
    tools: { register() {} },
    systemPrompt: { getSectionOrder: () => 1600, section: () => () => {} },
    get(key) {
      if (key === "betterPtc") {
        return {
          register(toolName) {
            registered.push(toolName);
            return () => {
              disposed += 1;
            };
          },
        };
      }
      return undefined;
    },
    on: () => () => {},
    effect(run) {
      const cleanup = run();
      if (typeof cleanup === "function") cleanups.push(cleanup);
      return () => {};
    },
  });
  assert.deepEqual(registered, ["job_output"]);
  assert.equal(disposed, 0);
  for (const fn of cleanups) fn();
  assert.equal(disposed, 1);
});

test("registers job_output reactively via ctx.inject when betterPtc mounts later and disposes on unload", () => {
  const registered = [];
  let disposed = 0;
  const pendingInjects = [];
  const scopeCleanups = [];
  apply({
    jobs: {
      attachController: () => () => {},
      events: { subscribe: () => () => {} },
      list: () => [],
      get: () => undefined,
      read: () => ({ chunks: [] }),
      wait: async () => ({ status: "completed" }),
      kill: () => "requested",
      start: () => "j-1",
      remove: () => {},
    },
    tools: { register() {} },
    systemPrompt: { getSectionOrder: () => 1600, section: () => () => {} },
    get: () => undefined,
    inject(deps, callback) {
      pendingInjects.push({ deps, callback });
    },
    on: () => () => {},
    effect(run) {
      run();
      return () => {};
    },
  });

  assert.equal(registered.length, 0);
  assert.equal(pendingInjects.length, 1);
  assert.deepEqual(pendingInjects[0].deps, ["betterPtc"]);

  pendingInjects[0].callback({
    betterPtc: {
      register(toolName) {
        registered.push(toolName);
        return () => {
          disposed += 1;
        };
      },
    },
    effect(run) {
      const cleanup = run();
      if (typeof cleanup === "function") scopeCleanups.push(cleanup);
      return () => {};
    },
  });
  assert.deepEqual(registered, ["job_output"]);
  assert.equal(disposed, 0);

  for (const fn of scopeCleanups) fn();
  assert.equal(disposed, 1);
});

test("mounts kagari-jobs cleanly without errors when betterPtc is absent", () => {
  const tools = new Map();
  apply({
    jobs: {
      attachController: () => () => {},
      events: { subscribe: () => () => {} },
      list: () => [],
      get: () => undefined,
      read: () => ({ chunks: [] }),
      wait: async () => ({ status: "completed" }),
      kill: () => "requested",
      start: () => "j-1",
      remove: () => {},
    },
    tools: { register: (def) => tools.set(def.name, def) },
    systemPrompt: { getSectionOrder: () => 1600, section: () => () => {} },
    get: () => undefined,
    inject() {},
    on: () => () => {},
    effect(run) {
      run();
      return () => {};
    },
  });
  assert.ok(tools.has("job_output"));
  assert.ok(tools.has("job_list"));
  assert.ok(tools.has("job_kill"));
});
