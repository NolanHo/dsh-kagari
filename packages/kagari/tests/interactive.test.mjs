import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../lib/plugins/interactive/index.js";

const agent = { id: "owner" };
const exec = () => ({
  agent,
  callId: "call-1",
  rootCallId: "call-1",
  signal: new AbortController().signal,
});

function harness(options = {}) {
  const tools = new Map();
  const started = [];
  const jobs = [];
  const written = [];
  const handle = {
    stdin: {
      write(text) {
        written.push(text);
      },
      end() {
        written.push("<eof>");
      },
    },
    collected: {
      stdout: {
        readFrom: (from) => ({
          text: (options.output ?? "").slice(from),
          nextOffset: (options.output ?? "").length,
          lossy: false,
        }),
      },
      stderr: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
    },
    done: Promise.resolve({ exitCode: 0, signal: null }),
    terminated: false,
    terminate() {
      handle.terminated = true;
    },
  };
  const runStarts = [];
  const runWrites = [];
  const runKills = [];
  const ctx = {
    effect: () => {},
    // cordis resolves an optional service through ctx.get, which answers
    // undefined instead of throwing. The plugin reads shelloutHosts that way so
    // a composition without dsh-shellout keeps the local subprocess carrier.
    get(name) {
      return this[name];
    },
    // The local subprocess is the fallback carrier, so the default harness has
    // no shellout service; a test that wants the pty path passes `hosts: true`.
    shelloutHosts:
      options.hosts !== true
        ? undefined
        : {
            async startOn(alias, request, meta) {
              runStarts.push({ alias, ...request, owner: meta?.owner });
              return {
                runId: "run-1",
                state: "running",
                carrier: "sup",
                tmux: false,
                timeoutMs: 0,
              };
            },
            async readRun() {
              return { nextOffset: 0, dataBase64: "", settled: false };
            },
            async writeRun(request) {
              runWrites.push(request);
              return Buffer.from(request.dataBase64, "base64").length;
            },
            async listRuns() {
              return [{ id: "run-1", state: "exited", exitCode: 0 }];
            },
            async killRun(runId) {
              runKills.push(runId);
              return true;
            },
          },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
    },
    workingDirectory: { ensure: async () => "/work" },
    kagariAdmission: options.verdict === undefined ? undefined : { judge: () => options.verdict },
    subprocess: {
      spawn(spec) {
        started.push(spec);
        if (options.spawnThrows === true) throw new Error("spawn refused");
        return handle;
      },
    },
    jobs: {
      start(spec) {
        jobs.push(spec);
        spec.run({ id: "job-1" });
        return "job-1";
      },
    },
  };
  apply(ctx);
  return { tools, started, jobs, written, handle, runStarts, runWrites, runKills };
}

test("spawns a command with piped stdin and registers a job", async () => {
  const h = harness({ output: "prompt> " });
  const out = await h.tools.get("job_spawn").execute({ command: "python3 -i" }, exec());
  assert.equal(out.jobId, "job-1");
  assert.equal(out.cwd, "/work");
  assert.deepEqual(h.started[0].argv, ["/bin/bash", "-lc", "python3 -i"]);
  assert.equal(h.started[0].stdio.stdin, "pipe");
  // The job is an ordinary one: the host job_output reads these readers.
  const read = h.jobs[0].output[0].read(0);
  assert.equal(read.text, "prompt> ");
});

test("writes to the running job's stdin and adds a newline", async () => {
  const h = harness();
  await h.tools.get("job_spawn").execute({ command: "python3 -i" }, exec());
  const out = await h.tools.get("job_input").execute({ job_id: "job-1", text: "print(1)" }, exec());
  assert.equal(out.written, 9);
  assert.deepEqual(h.written, ["print(1)\n"]);
  assert.equal(out.closed, false);
});

test("close sends EOF and forgets the handle", async () => {
  const h = harness();
  await h.tools.get("job_spawn").execute({ command: "cat" }, exec());
  const out = await h.tools
    .get("job_input")
    .execute({ job_id: "job-1", text: "", close: true }, exec());
  assert.equal(out.closed, true);
  assert.deepEqual(h.written, ["<eof>"]);
  await assert.rejects(
    h.tools.get("job_input").execute({ job_id: "job-1", text: "x" }, exec()),
    /not an interactive job/,
  );
});

test("a forbidden command never spawns", async () => {
  const h = harness({ verdict: { policy: "forbidden", reason: "recursive delete of the root" } });
  await assert.rejects(
    h.tools.get("job_spawn").execute({ command: "cleanup the whole disk" }, exec()),
    /forbidden command/,
  );
  assert.equal(h.started.length, 0);
});

test("a held verdict is allowed through: spawning is the explicit request", async () => {
  const h = harness({ verdict: { policy: "held", reason: "recursive delete" } });
  await h.tools.get("job_spawn").execute({ command: "make clean" }, exec());
  assert.equal(h.started.length, 1);
});

test("input rejects a job that has no stdin", async () => {
  const h = harness();
  await assert.rejects(
    h.tools.get("job_input").execute({ job_id: "bash-1", text: "x" }, exec()),
    /not an interactive job/,
  );
});

test("an empty command is rejected by name", async () => {
  const h = harness();
  await assert.rejects(h.tools.get("job_spawn").execute({ command: "  " }, exec()), /job_spawn/);
});

test("a named host routes job_spawn through a pty run instead of a local child", async () => {
  const h = harness({ hosts: true });
  const out = await h.tools
    .get("job_spawn")
    .execute({ command: "python3 -i", workdir: "/w", host: "mac" }, exec());
  assert.equal(out.jobId, "job-1");
  assert.equal(h.started.length, 0, "no local subprocess when a host alias is given");
  assert.equal(h.runStarts[0].alias, "mac");
  assert.equal(h.runStarts[0].pty, true);
  assert.equal(h.runStarts[0].command, "python3 -i");
  // Input follows the run, not a local handle; PTY appends CR unless raw: true.
  await h.tools.get("job_input").execute({ job_id: "job-1", text: "print(1)" }, exec());
  const written = Buffer.from(h.runWrites[0].dataBase64, "base64").toString("utf8");
  assert.equal(written, "print(1)\r");
});

test("close on a pty run sends Ctrl-D instead of closing a stream", async () => {
  const h = harness({ hosts: true });
  await h.tools.get("job_spawn").execute({ command: "cat", host: "mac" }, exec());
  await h.tools.get("job_input").execute({ job_id: "job-1", text: "", close: true }, exec());
  const written = Buffer.from(h.runWrites[0].dataBase64, "base64").toString("utf8");
  assert.equal(written, "\u0004");
});

test("a host alias needs the shellout service", async () => {
  const h = harness();
  await assert.rejects(
    h.tools.get("job_spawn").execute({ command: "cat", host: "prod" }, exec()),
    /mount dsh-shellout/,
  );
});

test("without shellout the local subprocess carrier still works", async () => {
  const h = harness();
  await h.tools.get("job_spawn").execute({ command: "cat" }, exec());
  assert.equal(h.started.length, 1, "local fallback spawns a child");
});

test("two mounted instances do not wipe each other's handles", async () => {
  const first = harness();
  await first.tools.get("job_spawn").execute({ command: "python3 -i" }, exec());
  const second = harness();
  await second.tools.get("job_spawn").execute({ command: "cat" }, exec());
  const out = await first.tools.get("job_input").execute({ job_id: "job-1", text: "ok" }, exec());
  assert.equal(out.written, 3);
  assert.deepEqual(first.written, ["ok\n"]);
});

test("pty run reads multibyte UTF-8 chunks by byte offset without corruption", async () => {
  const full = Buffer.from("你好世界\n第二行\n", "utf8");
  const seenOffsets = [];
  let listCount = 0;
  const tools = new Map();
  const startedJobs = [];
  const ctx = {
    effect: () => {},
    get(name) {
      return this[name];
    },
    shelloutHosts: {
      async startOn() {
        return { runId: "run-utf8", state: "running", carrier: "sup", tmux: false, timeoutMs: 0 };
      },
      async readRun(req) {
        if (req.stream !== "stdout") return { nextOffset: 0, dataBase64: "", settled: true };
        seenOffsets.push(req.offset);
        const slice =
          req.offset === 0 ? full.subarray(0, 7) : full.subarray(req.offset, full.length);
        const nextOffset = req.offset + slice.length;
        return {
          nextOffset,
          dataBase64: slice.toString("base64"),
          settled: nextOffset >= full.length,
        };
      },
      async listRuns() {
        listCount += 1;
        return [{ id: "run-utf8", state: listCount >= 2 ? "exited" : "running", exitCode: 0 }];
      },
      async writeRun() {
        return 0;
      },
      async killRun() {
        return true;
      },
    },
    tools: { register: (def) => tools.set(def.name, def) },
    workingDirectory: { ensure: async () => "/work" },
    subprocess: { spawn: () => assert.fail("should use pty run") },
    jobs: {
      start(spec) {
        const hooks = spec.run({ id: "job-utf8" });
        startedJobs.push({ spec, hooks });
        return "job-utf8";
      },
    },
  };
  apply(ctx);
  await tools.get("job_spawn").execute({ command: "echo hi", host: "mac" }, exec());
  await startedJobs[0].hooks.done;
  assert.deepEqual(seenOffsets.slice(0, 2), [0, 7]);
  const read = startedJobs[0].spec.output[0].read(0);
  assert.equal(read.text, "你好世界\n第二行\n");
  assert.equal(read.lossy, false);
});

test("local job_spawn uses shelloutHosts.startLocal with pty: true when connected", async () => {
  const localStarts = [];
  const resizes = [];
  const writes = [];
  const tools = new Map();
  const ctx = {
    effect: () => {},
    get(key) {
      return this[key];
    },
    shelloutHosts: {
      maxTimeoutMs: 600_000,
      isConnected: () => true,
      async startLocal(req, meta) {
        localStarts.push({ ...req, owner: meta?.owner });
        return {
          runId: "local-pty-1",
          state: "running",
          carrier: "sup",
          tmux: false,
          timeoutMs: req.timeoutMs,
        };
      },
      async resizeRun(req) {
        resizes.push(req);
        return req;
      },
      async *watchRun() {
        yield {
          stream: "stdout",
          nextOffset: 3,
          dataBase64: Buffer.from("pts").toString("base64"),
          settled: true,
          exitCode: 0,
          signal: null,
          timedOut: false,
        };
        yield {
          stream: "stderr",
          nextOffset: 0,
          dataBase64: "",
          settled: true,
          exitCode: 0,
          signal: null,
          timedOut: false,
        };
      },
      async writeRun(req) {
        writes.push(req);
        return Buffer.from(req.dataBase64, "base64").length;
      },
      async killRun() {
        return true;
      },
    },
    tools: { register: (def) => tools.set(def.name, def) },
    workingDirectory: { ensure: async () => "/work" },
    subprocess: { spawn: () => assert.fail("should use local PTY, not pipe subprocess") },
    jobs: {
      start(spec) {
        spec.run({ id: "job-local-pty" });
        return "job-local-pty";
      },
    },
  };
  apply(ctx);
  const out = await tools
    .get("job_spawn")
    .execute({ command: "bash -i", cols: 120, rows: 36 }, exec());
  assert.equal(out.jobId, "job-local-pty");
  assert.equal(out.pty, true);
  assert.equal(localStarts.length, 1);
  assert.equal(localStarts[0].pty, true);
  assert.equal(localStarts[0].command, "bash -i");
  assert.deepEqual(resizes, [{ runId: "local-pty-1", cols: 120, rows: 36 }]);
  assert.match(tools.get("job_spawn").output.render({}, out)[0].text, /\(pty\)/);

  await tools.get("job_input").execute({ job_id: "job-local-pty", text: "\u0003" }, exec());
  assert.equal(Buffer.from(writes[0].dataBase64, "base64").toString("utf8"), "\u0003");

  // Regular text appends \r on PTY unless raw: true; close: true sends \u0004 without forgetting run.
  await tools.get("job_input").execute({ job_id: "job-local-pty", text: "echo hi" }, exec());
  assert.equal(Buffer.from(writes[1].dataBase64, "base64").toString("utf8"), "echo hi\r");

  await tools
    .get("job_input")
    .execute({ job_id: "job-local-pty", text: "raw", raw: true, close: true }, exec());
  assert.equal(Buffer.from(writes[2].dataBase64, "base64").toString("utf8"), "raw\u0004");

  // Unknown job_id fails loud instead of writing blindly to an arbitrary runId.
  await assert.rejects(
    tools.get("job_input").execute({ job_id: "unknown-job", text: "hi" }, exec()),
    /not an interactive job/,
  );
});

test("local pipe fallback explicitly reports pty: false and sends control chars without newline", async () => {
  const h = harness();
  const out = await h.tools.get("job_spawn").execute({ command: "cat" }, exec());
  assert.equal(out.pty, false);
  assert.match(h.tools.get("job_spawn").output.render({}, out)[0].text, /pipe fallback: no PTY/);
  await h.tools.get("job_input").execute({ job_id: "job-1", text: "\u0003" }, exec());
  assert.deepEqual(h.written, ["\u0003"]);
});

test("job_input rejects missing exec.agent and cross-session writes/EOF on both pipe and PTY branches", async () => {
  // 1. Local pipe branch with owner-enforcing jobs.get
  const pipeTools = new Map();
  const pipeWritten = [];
  const pipeOwners = new Map();
  const pipeCtx = {
    effect: () => {},
    get(key) {
      return this[key];
    },
    tools: { register: (def, opts) => pipeTools.set(def.name, { def, opts }) },
    workingDirectory: { ensure: async () => "/work" },
    subprocess: {
      spawn: () => ({
        stdin: {
          write: (text) => pipeWritten.push(text),
          end: () => pipeWritten.push("<eof>"),
        },
        collected: {
          stdout: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
          stderr: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
        },
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() {},
      }),
    },
    jobs: {
      start(spec) {
        pipeOwners.set("job-pipe-1", spec.owner);
        spec.run({ id: "job-pipe-1" });
        return "job-pipe-1";
      },
      get(id, caller) {
        if (pipeOwners.get(id) !== caller) throw new Error(`unknown job ${id}`);
        return { id, owner: pipeOwners.get(id) };
      },
    },
  };
  apply(pipeCtx);
  await pipeTools.get("job_spawn").def.execute({ command: "cat" }, exec());

  await assert.rejects(
    pipeTools.get("job_input").def.execute({ job_id: "job-pipe-1", text: "hi" }, {}),
    /requires a calling agent/,
  );
  await assert.rejects(
    pipeTools
      .get("job_input")
      .def.execute(
        { job_id: "job-pipe-1", text: "pwned", close: true },
        { agent: { id: "other" } },
      ),
    /unknown job job-pipe-1/,
  );
  assert.deepEqual(pipeWritten, [], "cross-session caller must not write or close pipe stdin");

  // 2. Shellout PTY branch with owner-enforcing jobs.get
  const ptyTools = new Map();
  const ptyWrites = [];
  const ptyOwners = new Map();
  const ptyCtx = {
    effect: () => {},
    get(key) {
      return this[key];
    },
    shelloutHosts: {
      isConnected: () => true,
      async startLocal() {
        return {
          runId: "run-pty-sec",
          state: "running",
          carrier: "sup",
          tmux: false,
          timeoutMs: 0,
        };
      },
      async readRun() {
        return { nextOffset: 0, dataBase64: "", settled: false };
      },
      async listRuns() {
        return [{ id: "run-pty-sec", state: "running", exitCode: null }];
      },
      async writeRun(req) {
        ptyWrites.push(req);
        return 1;
      },
      async killRun() {
        return true;
      },
    },
    tools: { register: (def, opts) => ptyTools.set(def.name, { def, opts }) },
    workingDirectory: { ensure: async () => "/work" },
    subprocess: { spawn: () => assert.fail("expected PTY carrier") },
    jobs: {
      start(spec) {
        ptyOwners.set("job-pty-1", spec.owner);
        spec.run({ id: "job-pty-1" });
        return "job-pty-1";
      },
      get(id, caller) {
        if (ptyOwners.get(id) !== caller) throw new Error(`unknown job ${id}`);
        return { id, owner: ptyOwners.get(id) };
      },
    },
  };
  apply(ptyCtx);
  await ptyTools.get("job_spawn").def.execute({ command: "bash -i" }, exec());

  await assert.rejects(
    ptyTools.get("job_input").def.execute({ job_id: "job-pty-1", text: "hi" }, {}),
    /requires a calling agent/,
  );
  await assert.rejects(
    ptyTools
      .get("job_input")
      .def.execute({ job_id: "job-pty-1", text: "pwned", close: true }, { agent: { id: "other" } }),
    /unknown job job-pty-1/,
  );
  assert.deepEqual(ptyWrites, [], "cross-session caller must not write or send Ctrl-D to PTY");
});

test("job_input activation is scoped per agent and mirrors parent onto sidecar:inspector", async () => {
  const { markReviewChild, clearReviewChild } =
    await import("../lib/plugins/lib/review-children.js");
  const { rememberRun, forgetRun } = await import("../lib/plugins/lib/pty-runs.js");
  const registered = new Map();
  const listeners = new Map();
  const jobsService = {
    start(spec) {
      spec.run({ id: "job-scoped-1" });
      return "job-scoped-1";
    },
  };
  const ctx = {
    effect: (run) => {
      const dispose = run();
      return typeof dispose === "function" ? dispose : () => {};
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
    get(key) {
      return this[key];
    },
    tools: {
      register(def, opts) {
        registered.set(def.name, { def, opts });
      },
    },
    workingDirectory: { ensure: async () => "/work" },
    subprocess: {
      spawn: () => ({
        stdin: { write() {}, end() {} },
        collected: {
          stdout: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
          stderr: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
        },
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() {},
      }),
    },
    jobs: jobsService,
  };
  apply(ctx);
  assert.equal(registered.get("job_input").opts, undefined);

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

  async function emit(event, payload) {
    for (const fn of listeners.get(event) ?? []) {
      await fn(payload, async () => ({ kind: "enter" }));
    }
  }

  const recA = makeScopedAgent("agent-a");
  const recB = makeScopedAgent("agent-b");
  const recInspectorA = makeScopedAgent("inspector-a", {
    id: "inspector-a",
    origin: "subagent",
    parentSession: "agent-a",
  });
  const recInspectorB = makeScopedAgent("inspector-b", {
    id: "inspector-b",
    origin: "subagent",
    parentSession: "agent-b",
  });

  markReviewChild("inspector-a", "complete");
  markReviewChild("inspector-b", "complete");
  try {
    await emit("agent/created", { agent: recA.agent });
    await emit("agent/created", { agent: recB.agent });
    await emit("agent/created", { agent: recInspectorA.agent });
    await emit("agent/created", { agent: recInspectorB.agent });
    assert.equal(recA.denied.has("job_input"), true);
    assert.equal(recB.denied.has("job_input"), true);
    assert.equal(recInspectorA.denied.has("job_input"), true);
    assert.equal(recInspectorB.denied.has("job_input"), true);

    // Spawning a local pipe job for agentA activates job_input only for agentA and its inspector.
    await registered.get("job_spawn").def.execute({ command: "cat" }, { agent: recA.agent });
    assert.equal(recA.denied.has("job_input"), false);
    assert.equal(recInspectorA.denied.has("job_input"), false);
    assert.equal(recB.denied.has("job_input"), true);
    assert.equal(recInspectorB.denied.has("job_input"), true);

    // An adopted PTY run owned by agentB activates job_input on pre-step for agentB and its inspector.
    rememberRun("job-adopted-b", "run-adopted-b", "mint", jobsService, "agent-b");
    await emit("agent/pre-step", { agent: recB.agent });
    await emit("agent/pre-step", { agent: recInspectorB.agent });
    assert.equal(recB.denied.has("job_input"), false);
    assert.equal(recInspectorB.denied.has("job_input"), false);
    forgetRun("job-adopted-b", jobsService);
    await emit("agent/pre-step", { agent: recB.agent });
    await emit("agent/pre-step", { agent: recInspectorB.agent });
    assert.equal(recB.denied.has("job_input"), true);
    assert.equal(recInspectorB.denied.has("job_input"), true);
  } finally {
    clearReviewChild("inspector-a");
    clearReviewChild("inspector-b");
  }
});

test("cancelling a PTY job aborts backoff sleep promptly and swallows rejected killRun", async () => {
  const registered = new Map();
  let jobHooks;
  let watchAttempt = 0;
  let killCalled = 0;
  const ctx = {
    effect: () => {},
    get(key) {
      return this[key];
    },
    shelloutHosts: {
      isConnected: () => true,
      async startLocal() {
        return {
          runId: "run-cancel-sleep",
          state: "running",
          carrier: "sup",
          tmux: false,
          timeoutMs: 0,
        };
      },
      watchRun() {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                watchAttempt += 1;
                throw new Error("transient disconnect");
              },
            };
          },
        };
      },
      async readRun() {
        return { nextOffset: 0, dataBase64: "", settled: false };
      },
      async listRuns() {
        return [];
      },
      async writeRun() {
        return 0;
      },
      async killRun() {
        killCalled += 1;
        throw new Error("runner offline");
      },
    },
    tools: {
      register(def) {
        registered.set(def.name, def);
      },
    },
    workingDirectory: { ensure: async () => "/work" },
    subprocess: { spawn: () => assert.fail("expected PTY carrier") },
    jobs: {
      start(spec) {
        jobHooks = spec.run({ id: "job-cancel-sleep" });
        return "job-cancel-sleep";
      },
    },
  };
  apply(ctx);
  await registered.get("job_spawn").execute({ command: "bash -i" }, exec());
  // Give watchRun a tick to fail and enter the 1000ms backoff sleep.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(watchAttempt >= 1);
  const startedAt = Date.now();
  jobHooks.cancel();
  const outcome = await jobHooks.done;
  assert.equal(outcome.status, "killed");
  assert.ok(Date.now() - startedAt < 500, "cancel should wake abortable sleep immediately");
  assert.equal(killCalled, 1);
});
