import assert from "node:assert/strict";
import test from "node:test";
import { heldCommandPreview } from "../lib/plugins/admission/held-jobs.js";
import { apply } from "../lib/plugins/admission/index.js";
import { DEFAULT_RULES } from "../lib/plugins/admission/rules.js";
import { clearReviewChild, markReviewChild } from "../lib/plugins/lib/review-children.js";
import {
  getMarkedAgentTier,
  markAgentTier,
  registerPendingAgentTier,
  resolvePromptTier,
} from "../lib/plugins/lib/tier.js";
import { assertToolOutputContract } from "./tool-output-contract.mjs";

const agent = { id: "agent-1", session: { header: { id: "session-1" } } };
const execution = (command) => ({
  name: "bash",
  arguments: { command },
  agent,
  callId: "call-1",
  rootCallId: "root-1",
  signal: new AbortController().signal,
});

function harness(config = {}, heldSupported = true, heldJobsSupported = true, options = {}) {
  const { includeJobsGet = true } = options;
  const handlers = new Map();
  const tools = new Map();
  const toolOptions = new Map();
  const services = new Map();
  const hooksByJob = new Map();
  let jobSpec;
  let hooks;
  // The real registry calls `spec.run` *before* it commits the record, so a
  // `wait` from inside `run` hits JOB_NOT_FOUND. The fake reproduces that
  // ordering: a harness that allowed the wait would pass while the silence
  // silently never armed in production.
  let committed = false;
  const releaseCalls = [];
  const getCalls = [];
  const waits = [];
  const cleanups = [];
  let nextJobSeq = 0;
  const jobs = {
    supportsHeldJobs: heldJobsSupported,
    ...(includeJobsGet
      ? {
          get(id, caller) {
            getCalls.push({ id, caller });
            if (!committed || !hooksByJob.has(id)) throw new Error(`unknown job ${id}`);
            if (caller !== undefined && jobSpec?.owner !== undefined && caller !== jobSpec.owner) {
              throw new Error(`job ${id} belongs to another session`);
            }
            return { id, owner: jobSpec?.owner };
          },
        }
      : {}),
    wait(id, timeoutMs, owner, signal) {
      if (!committed) return Promise.reject(new Error(`unknown job ${id}`));
      const record = { id, timeoutMs, owner, aborted: false };
      waits.push(record);
      signal?.addEventListener?.("abort", () => {
        record.aborted = true;
      });
      return new Promise(() => {});
    },
    start(spec) {
      jobSpec = spec;
      const id = nextJobSeq === 0 ? "bash-held" : `bash-held-${nextJobSeq + 1}`;
      nextJobSeq += 1;
      hooks = spec.run({ id });
      hooksByJob.set(id, hooks);
      committed = true;
      return id;
    },
    release(id, caller) {
      releaseCalls.push(caller);
      if (!heldJobsSupported) throw new Error("held jobs are not supported");
      const jobHooks = hooksByJob.get(id);
      if (jobHooks === undefined) return "not-held";
      jobHooks.start?.();
      return "released";
    },
  };
  const ctx = {
    tools: {
      register(definition, registerOptions) {
        tools.set(definition.name, definition);
        toolOptions.set(definition.name, registerOptions);
      },
      supportsHeldDecision: heldSupported,
    },
    provide(name, value) {
      services.set(name, value);
    },
    on(name, handler) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    effect(run) {
      const cleanup = run();
      if (typeof cleanup === "function") cleanups.push(cleanup);
      return () => {};
    },
    jobs,
    get(name) {
      return name === "jobs" ? jobs : undefined;
    },
    workingDirectory: { ensure: async () => "/work" },
    shellEnv: { collect: () => ({}) },
    shell: {
      resolve: (request) => ({ ...request, timeoutMs: request.timeoutMs ?? 120_000 }),
      execute: async () => ({
        done: Promise.resolve(),
        status: "completed",
        exitCode: 0,
        signal: null,
        observed: {
          stdout: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
          stderr: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
        },
        kill: () => true,
      }),
    },
  };
  apply(ctx, config);
  return {
    handlers,
    tools,
    toolOptions,
    getJobSpec: () => jobSpec,
    getHooks: (id) => (id === undefined ? hooks : hooksByJob.get(id)),
    getReleaseCalls: () => releaseCalls,
    getGetCalls: () => getCalls,
    getWaits: () => waits,
    getAdmission: () => services.get("kagariAdmission"),
    dispose: () => {
      while (cleanups.length > 0) {
        const fn = cleanups.pop();
        fn?.();
      }
    },
  };
}

test("publishes the compiled rules as the kagariAdmission service", () => {
  const h = harness({
    rules: [
      { id: "no-marker", pattern: "printf marker", policy: "forbidden", reason: "test rule" },
      { id: "slow-scan", pattern: "scan /slow", policy: "held", reason: "slow scan" },
    ],
  });
  const admission = h.getAdmission();
  assert.equal(typeof admission.judge, "function");
  assert.equal(admission.judge("ls -la"), undefined);
  assert.equal(admission.judge(""), undefined);
  assert.deepEqual(admission.judge("printf marker"), {
    policy: "forbidden",
    id: "no-marker",
    reason: "test rule",
  });
  assert.deepEqual(admission.judge("scan /slow now"), {
    policy: "held",
    id: "slow-scan",
    reason: "slow scan",
  });
});

test("a long timeout wrapper around a poll loop is held with the job_output match advice", () => {
  const { getAdmission } = harness();
  const admission = getAdmission();
  const verdict = admission.judge(
    "timeout 3600 bash -c 'while ! grep -q ready run.log; do sleep 10; done'",
  );
  assert.equal(verdict?.policy, "held");
  assert.equal(verdict?.id, "poll-loop");
  assert.match(verdict?.reason ?? "", /job_output\(\{ job_id, match \}\)/);
  // A short wait, or a loop without a wrapper, is not this rule's business.
  assert.equal(admission.judge("timeout 5 bash -c 'sleep 1'"), undefined);
  assert.equal(admission.judge("bash -c 'while read -r l; do echo $l; done'"), undefined);
});

test("denies forbidden commands before dispatch", async () => {
  const { handlers } = harness();
  const decision = await handlers.get("tools/pre-execute")(execution("rm -rf /"), async () => ({
    kind: "allow",
  }));
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /KAGARI_FORBIDDEN/);
  assert.equal(decision.info.code, "KAGARI_FORBIDDEN");
});

test("a pattern kill is refused before dispatch", async () => {
  const { handlers } = harness();
  const decision = await handlers.get("tools/pre-execute")(
    execution('pkill -9 -f "verl.trainer"'),
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /KAGARI_FORBIDDEN/);
  // The refusal names the replacement: an exact PID, not a pattern.
  assert.match(decision.reason, /pgrep -a/);
});

test("kill for an exact pid stays allowed", async () => {
  const { handlers } = harness();
  const decision = await handlers.get("tools/pre-execute")(
    execution("kill -TERM 41233"),
    async () => ({ kind: "allow" }),
  );
  assert.deepEqual(decision, { kind: "allow" });
});

test("a long silent sleep is held and names what to use instead", async () => {
  const { handlers } = harness();
  const decision = await handlers.get("tools/pre-execute")(
    execution("curl -s -m 300 .../create_model; sleep 120; curl -s .../retrieve_future"),
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "held");
  assert.equal(decision.meta.rule, "silent-wait");
  // The result must say which replacement covers the wait, not just refuse.
  assert.match(decision.content[0].text, /background job/);
  assert.match(decision.content[0].text, /start it as a background job/);
});

test("a long sleep expressed in minutes is held too", async () => {
  const { handlers } = harness();
  const decision = await handlers.get("tools/pre-execute")(
    execution("sleep 2m && echo done"),
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "held");
});

test("a short sleep stays allowed", async () => {
  const { handlers } = harness();
  for (const command of ["sleep 5", "sleep 30; echo tick", "sleep 0.5"]) {
    const decision = await handlers.get("tools/pre-execute")(execution(command), async () => ({
      kind: "allow",
    }));
    assert.deepEqual(decision, { kind: "allow" }, command);
  }
});

test("a local detach is refused, not merely held", async () => {
  const { handlers } = harness();
  const decision = await handlers.get("tools/pre-execute")(
    execution("nohup bash /tmp/launch.sh > /tmp/out.log 2>&1 &"),
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "deny");
  assert.equal(decision.info.code, "KAGARI_FORBIDDEN");
  assert.match(decision.reason, /detached-process/);
  assert.match(decision.reason, /use run_in_background/);
});

test("a detach inside a remote invocation is left alone", async () => {
  // A DSH job cannot manage a process on another machine, so the managed
  // alternative the rule points at does not exist there.
  const remote = [
    "ssh build-host 'nohup ./serve > /tmp/out.log 2>&1 &'",
    "kubectl exec pod-1 -- sh -c 'nohup ./serve > /tmp/out.log 2>&1 &'",
    "srun --nodes=1 -- sh -c 'nohup setsid sh run.sh 1 > /tmp/cp.log 2>&1 & sleep 5; echo up'",
  ];
  const { handlers } = harness();
  for (const command of remote) {
    const decision = await handlers.get("tools/pre-execute")(execution(command), async () => ({
      kind: "allow",
    }));
    assert.deepEqual(decision, { kind: "allow" }, command);
  }
});

test("a detach on a remote host via bash({ host }) is exempt from detached-process", async () => {
  const { handlers } = harness();
  const decision = await handlers.get("tools/pre-execute")(
    {
      ...execution("nohup ./serve > /tmp/out.log 2>&1 &"),
      arguments: { command: "nohup ./serve > /tmp/out.log 2>&1 &", host: "gpu-1" },
    },
    async () => ({ kind: "allow" }),
  );
  assert.deepEqual(decision, { kind: "allow" });
});

test("mentioning the word is not detaching it", async () => {
  // A forbidden rule has no release, so the match must be the act, not the text:
  // searching for the word, or quoting it inside a heredoc, stays allowed.
  const mentions = [
    'grep -rn "nohup" docs/',
    "rg 'disown' packages/",
    "cat <<'EOF' > /tmp/note.md\nrun it under nohup when the host restarts\nEOF",
  ];
  const { handlers } = harness();
  for (const command of mentions) {
    const decision = await handlers.get("tools/pre-execute")(execution(command), async () => ({
      kind: "allow",
    }));
    assert.deepEqual(decision, { kind: "allow" }, command);
  }
});

test("passes ordinary commands through to next", async () => {
  const { handlers } = harness();
  const decision = await handlers.get("tools/pre-execute")(execution("ls -la"), async () => ({
    kind: "allow",
  }));
  assert.deepEqual(decision, { kind: "allow" });
});

test("registers a held job and returns a successful held result", async () => {
  const h = harness();
  const decision = await h.handlers.get("tools/pre-execute")(
    execution("find / -name x"),
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "held");
  assert.match(decision.content[0].text, /job bash-held is held/);
  assert.match(decision.content[0].text, /job_bypass\(\{ job_id: "bash-held", reason:/);
  assert.equal(decision.value.jobId, "bash-held");
  assert.equal(decision.value.kind, "held");
  assert.deepEqual(decision.meta, { kind: "held", jobId: "bash-held", rule: "unbounded-scan" });
  assert.equal(h.getJobSpec().kind, "bash");
  assert.equal(h.getJobSpec().owner, "agent-1");
  assert.equal(h.getJobSpec().held, true);

  const bypass = await h.tools
    .get("job_bypass")
    .execute(
      { job_id: "bash-held", reason: "the manager needs the built artifact before the next step" },
      { agent },
    );
  assert.deepEqual(bypass, {
    accepted: true,
    jobId: "bash-held",
    justification: "the manager needs the built artifact before the next step",
  });
  assert.deepEqual(h.getReleaseCalls(), ["agent-1"]);
  assert.deepEqual(await h.getHooks().done, { status: "completed", detail: "exit code: 0" });
});

test("falls back to a counted job when the host lacks held jobs", async () => {
  const h = harness({}, true, false);
  const decision = await h.handlers.get("tools/pre-execute")(
    execution("find / -name x"),
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "held");
  assert.equal(h.getJobSpec().held, undefined);

  const bypass = await h.tools.get("job_bypass").execute(
    {
      job_id: "bash-held",
      reason: "the manager needs the built artifact before the next step",
    },
    { agent },
  );
  assert.equal(bypass.accepted, true);
  assert.deepEqual(h.getGetCalls(), [{ id: "bash-held", caller: "agent-1" }]);
  assert.deepEqual(await h.getHooks().done, { status: "completed", detail: "exit code: 0" });
});

test("falls back to deny when the host lacks the held decision", async () => {
  const h = harness({}, false);
  const decision = await h.handlers.get("tools/pre-execute")(
    execution("find / -name x"),
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "deny");
  assert.equal(decision.info.code, "KAGARI_HELD");
  assert.match(decision.reason, /job bash-held is held/);
});

test("held jobs expire and settle killed", async () => {
  const h = harness({ heldTtlMs: 10 });
  await h.handlers.get("tools/pre-execute")(execution("rm -r ./important-data"), async () => ({
    kind: "allow",
  }));
  assert.deepEqual(await h.getHooks().done, { status: "killed", detail: "held-expired" });
});

test("reports unknown bypass ids without releasing anything", async () => {
  const h = harness();
  const bypass = await h.tools.get("job_bypass").execute(
    {
      job_id: "bash-missing",
      reason: "checking that an unknown id is reported instead of thrown",
    },
    { agent },
  );
  assert.deepEqual(bypass, {
    accepted: false,
    jobId: "bash-missing",
    reason: "no held job bash-missing",
  });
});

test("rewrites the native promotion warning", async () => {
  const { handlers } = harness();
  const decision = await handlers.get("tools/post-execute")(
    { name: "bash" },
    {
      isError: false,
      value: { kind: "promoted", jobId: "bash-7", timeoutMs: 120_000, output: "tail" },
    },
    async () => ({ kind: "accept" }),
  );
  assert.equal(decision.kind, "accept");
  const text = decision.content[0].text;
  assert.match(text, /background job bash-7/);
  assert.match(text, /job_output\("bash-7"\)/);
  assert.match(text, /tmux\/systemd/);
});

test("job_bypass has call and result cards", () => {
  const h = harness();
  const tool = h.tools.get("job_bypass");
  assert.deepEqual(tool.presentCall({ job_id: "bash-held" }), {
    card: "generic",
    title: "Release bash-held",
  });
  const result = {
    content: [{ type: "text", text: "job bash-held released" }],
    isError: false,
    meta: { accepted: true, jobId: "bash-held" },
  };
  assert.deepEqual(tool.presentResult({}, result), {
    card: "generic",
    title: "Held job released",
    content: result.content,
  });
});

test("a held command keeps its settlement silent until the model releases it", async () => {
  const h = harness();
  await h.handlers.get("tools/pre-execute")(execution("find / -name x"), async () => ({
    kind: "allow",
  }));
  // The waiter is what tells the host the completion was already delivered, so
  // an ignored hold expires without a "finished [killed, held-expired]" notice.
  const [waiter] = h.getWaits();
  assert.ok(waiter, "a held job registers a waiter");
  assert.equal(waiter.id, "bash-held");
  assert.equal(waiter.owner, "agent-1");
  assert.equal(waiter.aborted, false);

  // Releasing hands the notice back before the command runs.
  await h.tools
    .get("job_bypass")
    .execute(
      { job_id: "bash-held", reason: "the manager needs the built artifact before the next step" },
      { agent },
    );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.getWaits()[0].aborted, true);
});

test("a held command that nobody releases stays awaited", async () => {
  const h = harness();
  await h.handlers.get("tools/pre-execute")(execution("find / -name x"), async () => ({
    kind: "allow",
  }));
  // No bypass: the waiter must still be live, so expiry cannot wake the model.
  assert.equal(h.getWaits()[0].aborted, false);
});

test("releasing a held job demands a justification", async () => {
  const h = harness();
  await h.handlers.get("tools/pre-execute")(execution("find / -name x"), async () => ({
    kind: "allow",
  }));
  const tool = h.tools.get("job_bypass");
  // The reflex release is what the reason requirement exists to stop.
  await assert.rejects(tool.execute({ job_id: "bash-held" }), /"reason" must state why/);
  await assert.rejects(tool.execute({ job_id: "bash-held", reason: "needed" }), /must state why/);
  const released = await tool.execute(
    {
      job_id: "bash-held",
      reason: "the deployment script reads this artifact before the next stage starts",
    },
    { agent },
  );
  assert.equal(released.accepted, true);
  assert.match(
    tool.output.render({}, released)[0].text,
    /released: the deployment script reads this artifact/,
  );
});

test("gates job_bypass via restrict({ deny }) and evicts sawHeldAgent entry when an agent is disposed", async () => {
  const h = harness();
  assert.equal(h.toolOptions.get("job_bypass"), undefined);

  function makeScopedAgent(id) {
    const denied = new Set();
    return {
      agent: {
        id,
        session: { header: { id } },
        ctx: {
          tools: {
            restrict({ deny = [] }) {
              for (const name of deny) denied.add(name);
              return () => {
                for (const name of deny) denied.delete(name);
              };
            },
          },
        },
      },
      denied,
    };
  }

  const first = makeScopedAgent(agent.id);
  h.handlers.get("agent/created")({ agent: first.agent });
  assert.equal(first.denied.has("job_bypass"), true);

  await h.handlers.get("tools/pre-execute")(
    { ...execution("find / -name x"), agent: first.agent },
    async () => ({ kind: "allow" }),
  );
  assert.equal(first.denied.has("job_bypass"), false);

  h.handlers.get("agent/disposed")({ agent: first.agent });
  // Recreating an agent with the same id starts restricted again because sawHeldAgent was evicted.
  const recreated = makeScopedAgent(agent.id);
  h.handlers.get("agent/created")({ agent: recreated.agent });
  assert.equal(recreated.denied.has("job_bypass"), true);
});

test("held job_bypass preserves workdir and dispatches remote host via shelloutHosts instead of running locally", async () => {
  const localResolves = [];
  const localExecutes = [];
  const remoteStarts = [];
  const handlers = new Map();
  const tools = new Map();
  const hooksByJob = new Map();

  const shelloutHosts = {
    async startOn(host, payload, opts) {
      remoteStarts.push({ host, payload, opts });
    },
    async readRun({ stream }) {
      return {
        stream,
        dataBase64: Buffer.from(stream === "stdout" ? "remote ok\n" : "").toString("base64"),
        nextOffset: stream === "stdout" ? 10 : 0,
        settled: true,
        exitCode: 0,
      };
    },
    killRun() {},
  };

  let jobCounter = 0;
  const jobs = {
    supportsHeldJobs: true,
    wait: () => new Promise(() => {}),
    start(spec) {
      jobCounter += 1;
      const id = `bash-held-${jobCounter}`;
      hooksByJob.set(id, spec.run({ id }));
      return id;
    },
    release(id) {
      hooksByJob.get(id)?.start?.();
      return "released";
    },
  };

  apply({
    tools: {
      supportsHeldDecision: true,
      register(def) {
        tools.set(def.name, def);
      },
    },
    provide() {},
    on(name, fn) {
      handlers.set(name, fn);
      return () => handlers.delete(name);
    },
    effect(run) {
      run();
      return () => {};
    },
    jobs,
    get(name) {
      if (name === "jobs") return jobs;
      if (name === "shelloutHosts") return shelloutHosts;
      return undefined;
    },
    workingDirectory: { ensure: async () => "/controller-root" },
    shellEnv: { collect: () => ({}) },
    shell: {
      resolve(req) {
        localResolves.push(req);
        return { ...req };
      },
      async execute(spec) {
        localExecutes.push(spec);
        return {
          done: Promise.resolve(),
          status: "completed",
          exitCode: 0,
          signal: null,
          observed: {
            stdout: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
            stderr: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
          },
          kill() {},
        };
      },
    },
  });

  // 1. Local held command with relative workdir preserves resolved workdir.
  const localDecision = await handlers.get("tools/pre-execute")(
    {
      name: "bash",
      arguments: { command: "rm -rf important-data", workdir: "sub/pkg" },
      agent,
      callId: "c-local",
      signal: new AbortController().signal,
    },
    async () => ({ kind: "allow" }),
  );
  assert.equal(localDecision.kind, "held");
  assert.match(localDecision.content[0].text, /workdir=\/controller-root\/sub\/pkg/);
  await tools.get("job_bypass").execute(
    {
      job_id: "bash-held-1",
      reason: "cleaning stale local subpackage data directory before rebuild",
    },
    { agent },
  );
  await hooksByJob.get("bash-held-1").done;
  assert.equal(localResolves.length, 1);
  assert.equal(localResolves[0].workdir, "/controller-root/sub/pkg");
  assert.equal(localExecutes.length, 1);

  // 2. Remote held command dispatches via shelloutHosts.startOn and NEVER calls local shell.execute.
  const remoteDecision = await handlers.get("tools/pre-execute")(
    {
      name: "bash",
      arguments: { host: "gpu-01", workdir: "/tmp/exp", command: "rm -rf important-data" },
      agent,
      callId: "c-remote",
      signal: new AbortController().signal,
    },
    async () => ({ kind: "allow" }),
  );
  assert.equal(remoteDecision.kind, "held");
  assert.match(remoteDecision.content[0].text, /host=gpu-01/);
  assert.match(remoteDecision.content[0].text, /workdir=\/tmp\/exp/);
  await tools.get("job_bypass").execute(
    {
      job_id: "bash-held-2",
      reason: "cleaning stale data directory on remote gpu-01 before fresh training run",
    },
    { agent },
  );
  const outcome = await hooksByJob.get("bash-held-2").done;
  assert.equal(outcome.status, "completed");
  assert.equal(localExecutes.length, 1);
  assert.equal(remoteStarts.length, 1);
  assert.equal(remoteStarts[0].host, "gpu-01");
  assert.equal(remoteStarts[0].payload.cwd, "/tmp/exp");
  assert.equal(remoteStarts[0].payload.command, "rm -rf important-data");
});

test("kagariAdmission.judge respects remoteHost option for detached-process and silent-wait exemptions", () => {
  const { getAdmission } = harness();
  const admission = getAdmission();
  assert.equal(admission.judge("nohup ./worker &")?.id, "detached-process");
  assert.equal(admission.judge("nohup ./worker &", { remoteHost: true }), undefined);
  assert.equal(admission.judge("sleep 120")?.id, "silent-wait");
  assert.equal(admission.judge("sleep 120", { remoteHost: true }), undefined);
});

test("recursive-rm exempts safe disposable temp/build dirs while still holding source or glob/traversal paths", () => {
  const { getAdmission } = harness();
  const admission = getAdmission();
  // Safe disposable targets pass without a held round-trip.
  assert.equal(admission.judge("rm -rf dist"), undefined);
  assert.equal(admission.judge("rm -rf packages/foo/lib node_modules"), undefined);
  assert.equal(admission.judge("rm -rf /tmp/kagari-test-123"), undefined);
  // Non-disposable, root /tmp, glob, variable, or traversal paths remain held/forbidden.
  assert.equal(admission.judge("rm -rf src")?.id, "recursive-rm");
  assert.equal(admission.judge("rm -rf /tmp")?.id, "recursive-rm");
  assert.equal(admission.judge("rm -rf /tmp/*")?.id, "recursive-rm");
  assert.equal(admission.judge("rm -rf ../dist")?.id, "recursive-rm");
  assert.equal(admission.judge("rm -rf $BUILD_DIR")?.id, "recursive-rm");
  assert.equal(admission.judge("rm -rf /")?.policy, "forbidden");
});

test("job_bypass mirrors parent L0 sawHeldAgent visibility onto sidecar:inspector for KV-Cache parity", async () => {
  const h = harness();
  function makeScopedAgent(id, header = { id }) {
    const denied = new Set();
    return {
      agent: {
        id,
        session: { header },
        ctx: {
          tools: {
            restrict({ deny = [] }) {
              for (const name of deny) denied.add(name);
              return () => {
                for (const name of deny) denied.delete(name);
              };
            },
          },
        },
      },
      denied,
    };
  }

  const parentRec = makeScopedAgent(agent.id, { id: "session-1" });
  const inspectorRec = makeScopedAgent("inspector-bypass-1", {
    id: "inspector-bypass-1",
    parentSession: agent.id,
    origin: "subagent",
  });
  const normalChildRec = makeScopedAgent("worker-bypass-1", {
    id: "worker-bypass-1",
    parentSession: agent.id,
    origin: "subagent",
  });

  markReviewChild("inspector-bypass-1", "complete");
  try {
    // Before parent L0 has any held job, parent, inspector, and worker all deny job_bypass.
    h.handlers.get("agent/created")({ agent: parentRec.agent });
    h.handlers.get("agent/created")({ agent: inspectorRec.agent });
    h.handlers.get("agent/created")({ agent: normalChildRec.agent });
    assert.equal(parentRec.denied.has("job_bypass"), true);
    assert.equal(inspectorRec.denied.has("job_bypass"), true);
    assert.equal(normalChildRec.denied.has("job_bypass"), true);

    // Trigger one held command on parent L0.
    const decision = await h.handlers.get("tools/pre-execute")(
      { ...execution("rm -rf important-data"), agent: parentRec.agent },
      async () => ({ kind: "allow" }),
    );
    assert.equal(decision.kind, "held");

    // Now parent L0 AND its forked sidecar:inspector both expose job_bypass (identical tool schema),
    // while regular L2 children still hide it.
    assert.equal(parentRec.denied.has("job_bypass"), false);
    assert.equal(inspectorRec.denied.has("job_bypass"), false);
    assert.equal(normalChildRec.denied.has("job_bypass"), true);
  } finally {
    clearReviewChild("inspector-bypass-1");
  }
});

test("job_bypass enforces cross-session ownership fence whether heldByJobs is false or true", async () => {
  const validReason = "the manager needs the built artifact before the next step";
  const otherAgent = { id: "agent-2", session: { header: { id: "session-2" } } };
  const subagent = {
    id: "child-agent-1",
    session: { header: { id: "child-session-1", parentSession: agent.id, origin: "subagent" } },
  };

  for (const heldJobsSupported of [false, true]) {
    for (const includeJobsGet of [true, false]) {
      const h = harness({}, true, heldJobsSupported, { includeJobsGet });
      const decision = await h.handlers.get("tools/pre-execute")(
        execution("find / -name x"),
        async () => ({ kind: "allow" }),
      );
      assert.equal(decision.kind, "held");
      const bypassTool = h.tools.get("job_bypass");

      // Missing exec.agent is rejected.
      await assert.rejects(
        bypassTool.execute({ job_id: "bash-held", reason: validReason }, {}),
        /requires a calling agent/,
      );
      await assert.rejects(
        bypassTool.execute({ job_id: "bash-held", reason: validReason }),
        /requires a calling agent/,
      );

      // Another session and a subagent cannot bypass the held job.
      for (const foreign of [otherAgent, subagent]) {
        const denied = await bypassTool.execute(
          { job_id: "bash-held", reason: validReason },
          { agent: foreign },
        );
        assert.equal(denied.accepted, false);
        assert.equal(denied.jobId, "bash-held");
        assert.match(denied.reason ?? "", /belongs to another session/);
      }
      assert.deepEqual(h.getReleaseCalls(), []);
      assert.equal(h.getWaits()[0].aborted, false);

      // The owning agent still succeeds and releases the job.
      const allowed = await bypassTool.execute(
        { job_id: "bash-held", reason: validReason },
        { agent },
      );
      assert.equal(allowed.accepted, true);
      if (includeJobsGet) {
        assert.deepEqual(h.getGetCalls(), [{ id: "bash-held", caller: "agent-1" }]);
      }
      if (heldJobsSupported) {
        assert.deepEqual(h.getReleaseCalls(), ["agent-1"]);
      }
      assert.deepEqual(await h.getHooks().done, { status: "completed", detail: "exit code: 0" });
    }
  }
});

test("job_bypass rejects when ctx.jobs.get denies access even if heldByJobs is false", async () => {
  const validReason = "the manager needs the built artifact before the next step";
  const h = harness({}, true, false, { includeJobsGet: true });
  await h.handlers.get("tools/pre-execute")(execution("find / -name x"), async () => ({
    kind: "allow",
  }));

  // Simulate ctx.jobs.get rejecting the job (e.g. already purged or fenced by registry).
  const originalStart = h.getJobSpec();
  assert.equal(originalStart.owner, "agent-1");
  const handlers = new Map();
  const tools = new Map();
  const getCalls = [];
  let hooks;
  const jobs = {
    supportsHeldJobs: false,
    get(id, caller) {
      getCalls.push({ id, caller });
      throw new Error(`job ${id} belongs to another session`);
    },
    wait: () => new Promise(() => {}),
    start(spec) {
      hooks = spec.run({ id: "bash-fenced" });
      return "bash-fenced";
    },
  };
  apply({
    tools: {
      supportsHeldDecision: true,
      register(def) {
        tools.set(def.name, def);
      },
    },
    provide() {},
    on(name, fn) {
      handlers.set(name, fn);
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
    workingDirectory: { ensure: async () => "/work" },
    shellEnv: { collect: () => ({}) },
    shell: {
      resolve: (req) => ({ ...req }),
      execute: async () => {
        throw new Error("must not execute when jobs.get denies");
      },
    },
  });

  await handlers.get("tools/pre-execute")(execution("find / -name x"), async () => ({
    kind: "allow",
  }));
  const denied = await tools
    .get("job_bypass")
    .execute({ job_id: "bash-fenced", reason: validReason }, { agent });
  assert.deepEqual(denied, {
    accepted: false,
    jobId: "bash-fenced",
    reason: "job bash-fenced belongs to another session",
  });
  assert.deepEqual(getCalls, [{ id: "bash-fenced", caller: "agent-1" }]);
  hooks.cancel("cleanup");
  await hooks.done;
});

test("job_bypass output validates against its closed schema and rejects duplicate release while running", async () => {
  const handlers = new Map();
  const tools = new Map();
  const releaseCalls = [];
  let finishExec;
  let hooks;
  const jobs = {
    supportsHeldJobs: true,
    get(id) {
      return { id, owner: agent.id };
    },
    wait: () => new Promise(() => {}),
    start(spec) {
      hooks = spec.run({ id: "bash-held" });
      return "bash-held";
    },
    release(id, caller) {
      releaseCalls.push({ id, caller });
      hooks.start?.();
      return "released";
    },
  };
  apply({
    tools: {
      supportsHeldDecision: true,
      register(def) {
        tools.set(def.name, def);
      },
    },
    provide() {},
    on(name, fn) {
      handlers.set(name, fn);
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
    workingDirectory: { ensure: async () => "/work" },
    shellEnv: { collect: () => ({}) },
    shell: {
      resolve: (req) => ({ ...req }),
      execute: async () => ({
        done: new Promise((resolve) => {
          finishExec = resolve;
        }),
        status: "completed",
        exitCode: 0,
        signal: null,
        observed: {
          stdout: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
          stderr: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
        },
        kill: () => true,
      }),
    },
  });

  await handlers.get("tools/pre-execute")(execution("find / -name x"), async () => ({
    kind: "allow",
  }));
  const bypassTool = tools.get("job_bypass");
  const args = {
    job_id: "bash-held",
    reason: "the release pipeline needs this exact scan before archiving",
  };

  // First release succeeds, satisfies closed output.schema (including `justification`), and renders cleanly after cloning.
  const first = await bypassTool.execute(args, { agent });
  assert.deepEqual(first, {
    accepted: true,
    jobId: "bash-held",
    justification: args.reason,
  });
  const firstContract = assertToolOutputContract(bypassTool, args, first);
  assert.match(firstContract.content[0].text, /job bash-held released: the release pipeline/);
  assert.deepEqual(releaseCalls, [{ id: "bash-held", caller: agent.id }]);

  // Second release while the command is still running must reject cleanly and never call jobs.release again.
  const second = await bypassTool.execute(args, { agent });
  assert.deepEqual(second, {
    accepted: false,
    jobId: "bash-held",
    reason: "no held job bash-held",
  });
  const secondContract = assertToolOutputContract(bypassTool, args, second);
  assert.equal(secondContract.content[0].text, "no held job bash-held");
  assert.equal(releaseCalls.length, 1);

  finishExec();
  await hooks.done;
});

test("rewriting promoted bash results preserves additionalContexts and other decision fields", async () => {
  const { handlers } = harness();
  const injectedContext = [{ type: "text", text: "thrash-guard: stop repeating failing command" }];
  const decision = await handlers.get("tools/post-execute")(
    { name: "bash" },
    {
      isError: false,
      value: { kind: "promoted", jobId: "bash-9", timeoutMs: 120_000, output: "partial out" },
    },
    async () => ({
      kind: "accept",
      additionalContexts: injectedContext,
      extraTag: "keep-me",
    }),
  );
  assert.equal(decision.kind, "accept");
  assert.deepEqual(decision.additionalContexts, injectedContext);
  assert.equal(decision.extraTag, "keep-me");
  assert.match(decision.content[0].text, /background job bash-9/);
  assert.match(decision.content[0].text, /partial out/);
});

test("heldCommandPreview falls back to a bounded inline code preview when command is absent", () => {
  assert.equal(heldCommandPreview("rm -rf data", "ignored", "python"), "rm -rf data");
  assert.equal(
    heldCommandPreview(undefined, "import os\n  os.system('ls')\n", "python"),
    "[python] import os os.system('ls')",
  );
  assert.equal(heldCommandPreview("", "console.log(1)"), "console.log(1)");
  const longCode = `print("${"a".repeat(200)}")`;
  const preview = heldCommandPreview(undefined, longCode, "python");
  assert.ok(preview.startsWith('[python] print("'));
  assert.ok(preview.endsWith("..."));
  assert.equal(preview.slice("[python] ".length).length, 120);
  assert.equal(heldCommandPreview(undefined, undefined), "");
});

test("DEFAULT_RULES silent-wait fallback allows short sleeps with s suffix and holds >= 60s", () => {
  const { getAdmission } = harness({ rules: DEFAULT_RULES });
  const admission = getAdmission();
  for (const allowed of [
    "sleep 1s",
    "sleep 5s",
    "sleep 005s",
    "sleep 059s",
    "sleep 30s",
    "sleep 0m",
    "sleep 0.5m",
    "sleep 0.0h",
    "sleep 0.01h",
    "sleep 0.0d",
    "sleep 0.5",
  ]) {
    assert.equal(admission.judge(allowed), undefined, `expected allowed: ${allowed}`);
  }
  for (const held of [
    "sleep 60",
    "sleep 60s",
    "sleep 060s",
    "sleep 00120s",
    "sleep 90s",
    "sleep 120.5s",
    "sleep 01m",
    "sleep 1m",
    "sleep 2m",
    "sleep 0.02h",
    "sleep 0.1h",
    "sleep 0.5h",
    "sleep 1h",
    "sleep 0.01d",
    "sleep 0.5d",
    "sleep 1d",
  ]) {
    const verdict = admission.judge(held);
    assert.equal(verdict?.id, "silent-wait", `expected held: ${held}`);
    assert.equal(verdict?.policy, "held", `expected held policy: ${held}`);
  }
});

test("held job expiry, agent/disposed, and plugin dispose abort quiet waiters and clear held map and agent tiers", async () => {
  // 1. Expiry aborts the 7-day quiet waiter cleanly.
  const hExpire = harness({ heldTtlMs: 10 });
  await hExpire.handlers.get("tools/pre-execute")(
    execution("rm -r ./important-data"),
    async () => ({ kind: "allow" }),
  );
  assert.deepEqual(await hExpire.getHooks().done, { status: "killed", detail: "held-expired" });
  assert.equal(hExpire.getWaits()[0].aborted, true);

  // 2. agent/disposed aborts only the disposed agent's held jobs, clears held entries, and disposes agent tiers.
  const h = harness();
  const otherAgent = { id: "agent-2", session: { header: { id: "session-2" } } };
  const firstHeld = await h.handlers.get("tools/pre-execute")(
    execution("find / -name a"),
    async () => ({ kind: "allow" }),
  );
  const secondHeld = await h.handlers.get("tools/pre-execute")(
    { ...execution("find / -name b"), agent: otherAgent },
    async () => ({ kind: "allow" }),
  );
  assert.equal(firstHeld.kind, "held");
  assert.equal(secondHeld.kind, "held");
  assert.equal(h.getWaits().length, 2);
  assert.equal(h.getWaits()[0].aborted, false);
  assert.equal(h.getWaits()[1].aborted, false);

  markAgentTier(agent.id, "coordinator");
  registerPendingAgentTier(agent.id, "pending-child", "coordinator");
  assert.equal(getMarkedAgentTier(agent.id), "coordinator");

  h.handlers.get("agent/disposed")({ agent });
  assert.equal(h.getWaits()[0].aborted, true);
  assert.equal(h.getWaits()[1].aborted, false);
  assert.deepEqual(await h.getHooks(firstHeld.value.jobId).done, {
    status: "killed",
    detail: "agent-disposed",
  });
  // Disposed agent's tier and pending child spawn tier are cleared.
  assert.equal(getMarkedAgentTier(agent.id), undefined);
  assert.equal(
    resolvePromptTier({
      agent: {
        id: "child-after-dispose",
        session: {
          header: { id: "child-after-dispose", parentSession: agent.id, label: "pending-child" },
        },
      },
    }),
    "worker",
  );
  // Disposed held job is no longer releasable via job_bypass.
  const afterDisposeBypass = await h.tools.get("job_bypass").execute(
    {
      job_id: firstHeld.value.jobId,
      reason: "attempting to release a held job after owner disposal",
    },
    { agent },
  );
  assert.equal(afterDisposeBypass.accepted, false);

  // 3. Plugin dispose aborts remaining held-job waiters and clears the held map cleanly.
  h.dispose();
  assert.equal(h.getWaits()[1].aborted, true);
  assert.deepEqual(await h.getHooks(secondHeld.value.jobId).done, {
    status: "killed",
    detail: "plugin-disposed",
  });
  const afterPluginDisposeBypass = await h.tools.get("job_bypass").execute(
    {
      job_id: secondHeld.value.jobId,
      reason: "attempting to release a held job after plugin disposal",
    },
    { agent: otherAgent },
  );
  assert.equal(afterPluginDisposeBypass.accepted, false);
});

test("wires strictRlHygiene and closedBookMode through AdmissionPluginConfig", async () => {
  // Default config: xargs -P 0 is held, unquoted pip redirect is forbidden, closed-book rules are off.
  const defaultHarness = harness();
  const defaultXargs = await defaultHarness.handlers.get("tools/pre-execute")(
    execution("xargs -P 0 echo"),
    async () => ({ kind: "allow" }),
  );
  assert.equal(defaultXargs.kind, "held");
  assert.equal(defaultXargs.meta.rule, "unbounded-parallelism");

  const defaultPip = await defaultHarness.handlers.get("tools/pre-execute")(
    execution("pip install fastapi>=0.100"),
    async () => ({ kind: "allow" }),
  );
  assert.equal(defaultPip.kind, "deny");
  assert.match(defaultPip.reason, /unquoted-version-redirect/);

  const defaultReflog = await defaultHarness.handlers.get("tools/pre-execute")(
    execution("git reflog"),
    async () => ({ kind: "allow" }),
  );
  assert.deepEqual(defaultReflog, { kind: "allow" });
  defaultHarness.dispose();

  // Strict RL hygiene + closed-book mode: both are forbidden through both pre-execute and kagariAdmission.judge.
  const strictHarness = harness({ strictRlHygiene: true, closedBookMode: true });
  const strictXargs = await strictHarness.handlers.get("tools/pre-execute")(
    execution("xargs --max-procs=16 grep foo"),
    async () => ({ kind: "allow" }),
  );
  assert.equal(strictXargs.kind, "deny");
  assert.equal(strictXargs.info.code, "KAGARI_FORBIDDEN");
  assert.match(strictXargs.reason, /unbounded-parallelism/);

  for (const blocked of [
    "git log --all",
    "git reflog",
    "cat /tmp/setup_patch.diff",
    "cat /app/.oracle/solution.patch",
  ]) {
    const decision = await strictHarness.handlers.get("tools/pre-execute")(
      execution(blocked),
      async () => ({ kind: "allow" }),
    );
    assert.equal(decision.kind, "deny", `expected deny for ${blocked}`);
    assert.match(decision.reason, /closed-book-leak-probe/);
    assert.equal(strictHarness.getAdmission().judge(blocked)?.id, "closed-book-leak-probe");
  }

  for (const allowed of [
    "git status",
    "git diff",
    "git log -n 5",
    'pip install "fastapi>=0.100"',
  ]) {
    const decision = await strictHarness.handlers.get("tools/pre-execute")(
      execution(allowed),
      async () => ({ kind: "allow" }),
    );
    assert.deepEqual(decision, { kind: "allow" }, `expected allow for ${allowed}`);
  }
  strictHarness.dispose();
});
