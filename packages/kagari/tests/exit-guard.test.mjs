/**
 * Unit tests for `kagari-exit-guard` — single-owner premature-exit guard for
 * running direct subagents and local background jobs + PTC deadline exemption.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { apply, inject, name, NOTICE_SOURCE_KIND } from "../lib/plugins/exit-guard/index.js";

function createHarness(options = {}) {
  const listeners = new Map();
  const ptcExempted = [];
  const warnings = [];
  const cleanups = [];
  let runningJobs = options.jobs ?? [];
  let armedGoal = options.armedGoal ?? false;

  const ctx = {
    logger: {
      warn(msg) {
        warnings.push(String(msg));
      },
    },
    get(service) {
      if (service === "jobs") {
        if (options.throwOnJobs) {
          return {
            list() {
              throw new Error("jobs registry unavailable");
            },
          };
        }
        return {
          list(callerId) {
            return runningJobs.filter((j) => j.owner === undefined || j.owner === callerId);
          },
        };
      }
      if (service === "goals") {
        return {
          get() {
            return armedGoal ? { phase: "active", activation: "armed" } : undefined;
          },
        };
      }
      if (service === "betterPtc") {
        return {
          register(toolName) {
            ptcExempted.push(toolName);
            return () => {
              const idx = ptcExempted.indexOf(toolName);
              if (idx >= 0) ptcExempted.splice(idx, 1);
            };
          },
        };
      }
      return undefined;
    },
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    effect(run) {
      const cleanup = run();
      if (typeof cleanup === "function") cleanups.push(cleanup);
      return () => cleanup?.();
    },
  };

  apply(ctx, options.config);

  const emit = (event, ...args) => {
    const snapshot = [...(listeners.get(event) ?? [])];
    for (const handler of snapshot) {
      handler(...args);
    }
  };

  return {
    ctx,
    emit,
    ptcExempted,
    warnings,
    setJobs(next) {
      runningJobs = next;
    },
    setArmedGoal(next) {
      armedGoal = next;
    },
    dispose() {
      for (const cleanup of cleanups) cleanup();
    },
  };
}

test("kagari-exit-guard declares empty inject and registers wait_agent + job_output PTC exemptions", () => {
  assert.equal(name, "kagari-exit-guard");
  assert.deepEqual(inject, []);
  const h = createHarness();
  assert.deepEqual(
    h.ptcExempted.sort((a, b) => a.localeCompare(b)),
    ["job_output", "wait_agent"],
  );
  h.dispose();
  assert.deepEqual(h.ptcExempted, []);
});

test("kagari-exit-guard defaults to guarding subagents only (not background bash jobs) and opts into guardJobs: true", () => {
  const h = createHarness({
    jobs: [{ id: "job-1", owner: "parent-1", label: "pytest", status: "running" }],
  });
  const steered = [];
  const parent = {
    id: "parent-1",
    steer(msg) {
      steered.push(msg);
    },
  };

  // Running background job alone does NOT block exit by default (Wave 10 ablation).
  h.emit("agent/turn-stopping", { agent: parent });
  assert.equal(steered.length, 0);

  // Start a direct subagent -> blocked.
  h.emit(
    "subagent/start",
    { id: "child-1", parentSessionId: "parent-1", name: "worker-a" },
    parent,
  );
  h.emit("agent/turn-stopping", { agent: parent });

  assert.equal(steered.length, 1);
  assert.equal(steered[0].source.kind, NOTICE_SOURCE_KIND);
  assert.equal(steered[0].source.form, "notice");
  assert.match(steered[0].content[0].text, /subagent worker-a \(child-1\)/);

  // Settle subagent -> turn closes cleanly without steering.
  h.emit("subagent/end", { id: "child-1", parentSessionId: "parent-1" }, parent);
  h.emit("agent/turn-stopping", { agent: parent });
  assert.equal(steered.length, 1);
  h.dispose();

  // Opt-in guardJobs: true also blocks on running background jobs.
  const hJobs = createHarness({
    jobs: [{ id: "job-1", owner: "parent-1", label: "pytest", status: "running" }],
    config: { guardJobs: true },
  });
  const steeredJobs = [];
  hJobs.emit("agent/turn-stopping", {
    agent: { id: "parent-1", steer: (m) => steeredJobs.push(m) },
  });
  assert.equal(steeredJobs.length, 1);
  assert.match(steeredJobs[0].content[0].text, /background job job-1 \(pytest\)/);
  hJobs.dispose();
});

test("kagari-exit-guard yields to armed dsh-better-goal, respects aborted signal, and fails open on errors", () => {
  const h = createHarness({
    armedGoal: true,
    jobs: [{ id: "job-1", owner: "p-1", status: "running" }],
    config: { guardJobs: true },
  });
  const steered = [];
  const agent = { id: "p-1", steer: (m) => steered.push(m) };

  // Armed goal yields to dsh-better-goal driver.
  h.emit("agent/turn-stopping", { agent });
  assert.equal(steered.length, 0);

  // Aborted turn signal always escapes even without armed goal.
  h.setArmedGoal(false);
  const controller = new AbortController();
  controller.abort();
  h.emit("agent/turn-stopping", { agent, signal: controller.signal });
  assert.equal(steered.length, 0);

  // Fail-open when jobs registry throws (with guardJobs: true).
  const hFail = createHarness({ throwOnJobs: true, config: { guardJobs: true } });
  hFail.emit("agent/turn-stopping", { agent });
  assert.equal(steered.length, 0);
  assert.ok(hFail.warnings.some((w) => w.includes("jobs registry unavailable")));
  h.dispose();
  hFail.dispose();
});

test("kagari-exit-guard releases turn once maxWaitMs elapses and respects enabled: false", async () => {
  const h = createHarness({
    jobs: [{ id: "job-1", owner: "p-2", status: "running" }],
    config: { enabled: true, guardJobs: true, maxWaitMs: 25 },
  });
  const steered = [];
  const agent = { id: "p-2", steer: (m) => steered.push(m) };

  h.emit("agent/turn-stopping", { agent });
  assert.equal(steered.length, 1);

  await new Promise((r) => setTimeout(r, 35));
  h.emit("agent/turn-stopping", { agent });
  assert.equal(steered.length, 1, "turn released after maxWaitMs elapsed");
  assert.ok(h.warnings.some((w) => w.includes("released turn")));
  h.dispose();

  // Disabled guard still registers PTC exemptions but never blocks turn exit.
  const hOff = createHarness({
    jobs: [{ id: "job-1", owner: "p-3", status: "running" }],
    config: { enabled: false },
  });
  const steeredOff = [];
  hOff.emit("agent/turn-stopping", { agent: { id: "p-3", steer: (m) => steeredOff.push(m) } });
  assert.equal(steeredOff.length, 0);
  assert.deepEqual(
    hOff.ptcExempted.sort((a, b) => a.localeCompare(b)),
    ["job_output", "wait_agent"],
  );
  hOff.dispose();
});
