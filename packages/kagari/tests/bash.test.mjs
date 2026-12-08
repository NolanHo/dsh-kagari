import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply, resolveInterpreter } from "../lib/plugins/bash/index.js";

const agent = { id: "agent-1", session: { header: { id: "session-1" } } };
const exec = (overrides = {}) => ({
  agent,
  callId: "call-1",
  rootCallId: "root-1",
  signal: new AbortController().signal,
  ...overrides,
});

/** A process handle with the observed-stream readers the tool consumes. */
function proc({
  stdout = "hello",
  stderr = "",
  exitCode = 0,
  signal = null,
  status = "completed",
  pid = 4242,
  settle = true,
} = {}) {
  let finish = () => {};
  const done = settle
    ? Promise.resolve()
    : new Promise((resolve) => {
        finish = resolve;
      });
  return {
    status,
    exitCode,
    signal,
    pid,
    done,
    finish: () => finish(),
    observed: {
      stdout: {
        readFrom: (from) => ({ text: stdout, nextOffset: from + stdout.length, lossy: false }),
      },
      stderr: {
        readFrom: (from) => ({ text: stderr, nextOffset: from + stderr.length, lossy: false }),
      },
    },
    async result() {
      return {
        exitCode,
        signal,
        timedOut: false,
        aborted: false,
        timeoutMs: 60_000,
        stdout: { text: stdout, truncated: false },
        stderr: { text: stderr, truncated: false },
      };
    },
    kill() {
      return true;
    },
  };
}

/**
 * Fake `ctx.jobs`. `start` runs the producer immediately, like the real
 * registry; `wait` is scripted per test.
 */
function jobs({
  wait = async () => ({ status: "completed" }),
  chunks = [{ text: "partial" }],
} = {}) {
  const seen = {
    starts: [],
    waits: [],
    reads: [],
    removes: [],
    progress: [],
    hooks: undefined,
    spec: undefined,
  };
  return {
    seen,
    start(spec) {
      seen.starts.push(spec);
      seen.spec = spec;
      const handle = {
        id: "bash-1",
        append() {},
        updateProgress(line) {
          seen.progress.push(line);
        },
      };
      seen.hooks = spec.run(handle);
      return "bash-1";
    },
    async wait(id, timeoutMs, owner, signal) {
      seen.waits.push({ id, timeoutMs, owner });
      await new Promise((resolve) => setImmediate(resolve));
      return wait({ id, timeoutMs, owner, signal });
    },
    read(id) {
      seen.reads.push(id);
      return { chunks, lossy: false, job: { output: { spillPaths: [] } } };
    },
    remove(id) {
      seen.removes.push(id);
    },
  };
}

function harness({ job, process, ensure, config, services } = {}) {
  const tools = new Map();
  const specs = [];
  const ctx = {
    get(key) {
      return services?.[key];
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
    },
    workingDirectory: {
      ensure: ensure ?? (async () => "/work"),
    },
    shellEnv: { collect: () => ({ DSH_SESSION_ID: "session-1" }) },
    jobs: job ?? jobs(),
    shell: {
      resolve(request) {
        specs.push(request);
        return {
          ...request,
          workdir: request.workdir ?? "/work",
          timeoutMs: request.timeoutMs ?? 120_000,
        };
      },
      async execute() {
        return process ?? proc();
      },
    },
  };
  apply(ctx, config);
  return { tool: tools.get("bash"), specs, ctx };
}

test("registers one unified bash tool covering shell, remote host, and python/node code", () => {
  const { tool } = harness();
  assert.equal(tool.name, "bash");
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
    "args",
    "code",
    "command",
    "description",
    "host",
    "language",
    "run_in_background",
    "script",
    "tmux",
    "workdir",
  ]);
  assert.match(tool.description, /60 seconds/);
  assert.match(tool.description, /run_in_background/);
  assert.match(tool.description, /host/);
  assert.match(tool.description, /language/);
});

test("output schema stays inside the enforced JSON Schema subset", () => {
  const { tool } = harness();
  const check = (node, path) => {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return;
    if (Object.hasOwn(node, "required")) {
      assert.ok(Array.isArray(node.required), `${path}.required must be an array`);
      for (const key of node.required) {
        assert.ok(Object.hasOwn(node.properties ?? {}, key), `${path}.required names ${key}`);
      }
    }
    for (const key of ["oneOf"]) {
      node[key]?.forEach((child, index) => check(child, `${path}.${key}[${index}]`));
    }
    for (const [key, child] of Object.entries(node.properties ?? {}))
      check(child, `${path}.properties.${key}`);
  };
  check(tool.output.schema, "output.schema");
});

test("foreground run settles inside the budget and leaves the registry", async () => {
  const job = jobs({ wait: async () => ({ status: "completed" }) });
  const { tool, specs } = harness({ job });
  const out = await tool.execute({ command: "echo hi", description: "say hi" }, exec());

  assert.equal(out.kind, "foreground");
  assert.equal(out.cwd, "/work");
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout.text, "hello");
  assert.deepEqual(job.seen.removes, ["bash-1"]);
  assert.equal(job.seen.starts[0].kind, "bash");
  assert.equal(job.seen.starts[0].owner, "agent-1");
  assert.equal(job.seen.starts[0].label, "say hi");
  assert.deepEqual(job.seen.starts[0].toolCall, { callId: "call-1", rootCallId: "root-1" });
  // The budget is ours, not the caller's.
  assert.equal(specs[0].timeoutMs, 60_000);
  assert.equal(specs[0].onExpiry, "none");
  assert.match(tool.output.render({}, out)[0].text, /hello/);
});

test("run_in_background returns the job id and registers it as a job", async () => {
  const job = jobs();
  const { tool } = harness({ job });
  const out = await tool.execute(
    { command: "make -j8", description: "build", run_in_background: true },
    exec(),
  );
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(out.kind, "background");
  assert.equal(out.jobId, "bash-1");
  assert.equal(out.cwd, "/work");
  assert.equal(job.seen.waits.length, 0, "a background call never waits");
  assert.deepEqual(await job.seen.hooks.done, { status: "completed", detail: "exit code: 0" });
  assert.match(tool.output.render({}, out)[0].text, /started background job bash-1/);
});

test("a command still running at the budget is promoted, not killed", async () => {
  const job = jobs({ wait: async () => ({ status: "running" }) });
  const running = proc({ settle: false, status: "running" });
  let killed = false;
  running.kill = () => {
    killed = true;
    return true;
  };
  const { tool } = harness({ job, process: running });
  const out = await tool.execute({ command: "cargo test", description: "test" }, exec());

  assert.equal(out.kind, "promoted");
  assert.equal(out.jobId, "bash-1");
  assert.equal(out.timeoutMs, 60_000);
  assert.equal(out.output, "partial");
  assert.deepEqual(job.seen.removes, [], "a promoted job stays in the registry");
  assert.equal(killed, false, "promotion must not kill the command");
  assert.match(tool.output.render({}, out)[0].text, /kept as job bash-1/);
  running.finish();
  await job.seen.hooks.done;
});

test("the surface has no parameter that could raise the budget", async () => {
  const { tool, specs } = harness();
  await tool.execute({ command: "sleep 1", description: "wait" }, exec());
  assert.equal(specs[0].timeoutMs, 60_000, "the executor always gets the fixed budget");
  assert.equal(tool.parameters.properties.timeoutMs, undefined);
  assert.match(tool.description, /cannot be raised/);
});

test("a deadline during preparation reports a timed-out foreground", async () => {
  const job = jobs({ wait: async () => ({ status: "running" }) });
  const tools = new Map();
  const ctx = {
    tools: { register: (definition) => tools.set(definition.name, definition) },
    workingDirectory: { ensure: async () => "/work" },
    shellEnv: { collect: () => ({}) },
    jobs: job,
    shell: {
      resolve: (request) => ({
        ...request,
        workdir: "/work",
        timeoutMs: request.timeoutMs ?? 120_000,
      }),
      execute: () => new Promise(() => {}),
    },
  };
  apply(ctx);
  const out = await tools.get("bash").execute({ command: "echo hi", description: "hi" }, exec());
  assert.equal(out.kind, "foreground");
  assert.equal(out.timedOut, true);
  assert.equal(out.exitCode, null);
  assert.equal(out.stdout.text, "");
});

test("surfaces the real shell.execute startup error instead of TypeError on undefined proc", async () => {
  const job = jobs({ wait: async () => ({ status: "failed", detail: "ENOENT: bad workdir" }) });
  const tools = new Map();
  apply({
    tools: { register: (definition) => tools.set(definition.name, definition) },
    workingDirectory: { ensure: async () => "/work" },
    shellEnv: { collect: () => ({}) },
    jobs: job,
    shell: {
      resolve: (request) => ({ ...request, workdir: "/work", timeoutMs: 60_000 }),
      execute: async () => {
        throw new Error("ENOENT: bad workdir");
      },
    },
  });
  await assert.rejects(
    tools.get("bash").execute({ command: "echo hi", description: "hi" }, exec()),
    /bash: ENOENT: bad workdir/,
  );
});

test("the job writes a progress line while it runs", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  const job = jobs();
  const running = proc({ settle: false, status: "running" });
  const { tool } = harness({ job, process: running });
  await tool.execute({ command: "make", description: "build", run_in_background: true }, exec());
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  assert.equal(job.seen.progress.length, 1);
  assert.match(job.seen.progress[0], /^running \d+s · \d+ (B|KB|MB) · pid 4242$/);
  running.finish();
  await job.seen.hooks.done;
});

test("an aborted call stops the command", async () => {
  const job = jobs({
    wait: async () => {
      throw new Error("aborted");
    },
  });
  let killed = false;
  const running = proc({ settle: false, status: "running" });
  running.kill = () => {
    killed = true;
    return true;
  };
  const { tool } = harness({ job, process: running });
  await assert.rejects(
    () => tool.execute({ command: "sleep 100", description: "wait" }, exec()),
    /aborted/,
  );
  assert.equal(killed, true);
  running.finish();
});

test("resolves configured, env-overridden, and $DSH_HOME/runtime python/node interpreters", () => {
  assert.deepEqual(resolveInterpreter("python", {}, {}), ["python3"]);
  assert.deepEqual(resolveInterpreter("node", {}, {}), ["node"]);
  assert.deepEqual(
    resolveInterpreter("python", {}, { KAGARI_PYTHON_BIN: "/opt/venv/bin/python" }),
    ["/opt/venv/bin/python"],
  );
  assert.deepEqual(
    resolveInterpreter(
      "python",
      { interpreters: { python: ["uv", "run", "--python", "3.12", "python"] } },
      { KAGARI_PYTHON_BIN: "/ignored" },
    ),
    ["uv", "run", "--python", "3.12", "python"],
  );
  const fakeHome = mkdtempSync(join(tmpdir(), "kagari-runtime-detect-"));
  try {
    const pyBin = join(fakeHome, "runtime", "python", "bin", "python");
    const nodeBin = join(fakeHome, "runtime", "node", "bin", "node");
    mkdirSync(join(fakeHome, "runtime", "python", "bin"), { recursive: true });
    mkdirSync(join(fakeHome, "runtime", "node", "bin"), { recursive: true });
    writeFileSync(pyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(nodeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    assert.deepEqual(resolveInterpreter("python", {}, { DSH_HOME: fakeHome }), [pyBin]);
    assert.deepEqual(resolveInterpreter("node", {}, { DSH_HOME: fakeHome }), [nodeBin]);
    // Explicit env override still beats auto-detected runtime.
    assert.deepEqual(
      resolveInterpreter("python", {}, { DSH_HOME: fakeHome, KAGARI_PYTHON_BIN: "/custom/py" }),
      ["/custom/py"],
    );
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("inline code writes a scratch file and runs with the configured interpreter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-bash-scratch-"));
  const savedHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  try {
    const job = jobs({ wait: async () => ({ status: "completed" }) });
    const { tool, specs } = harness({
      job,
      config: { interpreters: { python: "/opt/kagari-py/bin/python" } },
    });
    const out = await tool.execute(
      {
        language: "python",
        code: "print('from scratch')\n",
        args: ["--flag", "1"],
        description: "run inline python",
      },
      exec(),
    );
    assert.equal(out.kind, "foreground");
    assert.ok(out.path.endsWith(".py"));
    assert.equal(readFileSync(out.path, "utf8"), "print('from scratch')\n");
    assert.match(specs[0].command, /^'\/opt\/kagari-py\/bin\/python' '.*\.py' '--flag' '1'$/);
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validates mutually exclusive sources and rejects invalid combinations", async () => {
  const { tool } = harness();
  await assert.rejects(
    () => tool.execute({ description: "empty" }, exec()),
    /exactly one of "command", "code", or "script"/,
  );
  await assert.rejects(
    () =>
      tool.execute({ command: "ls", code: "1+1", language: "python", description: "both" }, exec()),
    /exactly one of "command", "code", or "script"/,
  );
  await assert.rejects(
    () => tool.execute({ code: "print(1)", description: "missing lang" }, exec()),
    /"code" requires "language"/,
  );
  await assert.rejects(
    () => tool.execute({ command: "ls", args: ["-la"], description: "bad args" }, exec()),
    /"args" requires "script" or "code"/,
  );
});

test("remote host executes through shelloutHosts with unified foreground and promoted lifecycle", async () => {
  const startedCalls = [];
  const hosts = {
    maxTimeoutMs: 600_000,
    entryFor: () => ({ cwd: "/srv/app" }),
    async startOn(host, req, meta) {
      startedCalls.push({ host, req, meta });
      return {
        runId: req.runId,
        state: "running",
        carrier: "sup",
        tmux: false,
        timeoutMs: req.timeoutMs,
      };
    },
    async *watchRun() {
      yield {
        stream: "stdout",
        nextOffset: 6,
        dataBase64: Buffer.from("ok-rem").toString("base64"),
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
    async killRun() {
      return true;
    },
  };

  // Remote inline python code
  const job = jobs({ wait: async () => ({ status: "completed" }) });
  const { tool } = harness({ job, services: { shelloutHosts: hosts } });
  const out = await tool.execute(
    {
      host: "gpu-1",
      language: "python",
      code: "print('hi')\n",
      description: "remote python",
    },
    exec(),
  );
  assert.equal(out.kind, "foreground");
  assert.equal(out.host, "gpu-1");
  assert.equal(out.cwd, "/srv/app");
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout.text, "ok-rem");
  assert.equal(startedCalls[0].host, "gpu-1");
  assert.match(startedCalls[0].req.script, /^#!\/usr\/bin\/env python3\nprint\('hi'\)/);
  assert.match(tool.output.render({}, out)[0].text, /host: gpu-1/);

  // Remote single local script upload + background
  const dir = mkdtempSync(join(tmpdir(), "kagari-bash-script-"));
  try {
    const file = join(dir, "check.sh");
    writeFileSync(file, "#!/bin/bash\necho uploaded\n");
    const bgJob = jobs();
    const { tool: bgTool } = harness({ job: bgJob, services: { shelloutHosts: hosts } });
    const bg = await bgTool.execute(
      {
        host: "gpu-1",
        script: file,
        args: ["--verbose"],
        run_in_background: true,
        description: "remote script",
      },
      exec(),
    );
    assert.equal(bg.kind, "background");
    assert.equal(bg.host, "gpu-1");
    assert.equal(startedCalls[1].req.script, "#!/bin/bash\necho uploaded\n");
    assert.deepEqual(startedCalls[1].req.args, ["--verbose"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("remote shellout execution bounds stdout/stderr buffers and preserves the tail", async () => {
  const { MAX_STREAM_BUFFER_CHARS } = await import("../lib/plugins/lib/stream-buffer.js");
  const chunkSize = 300_000;
  const tailMarker = "FINAL-TAIL-MARKER";
  const hosts = {
    maxTimeoutMs: 600_000,
    entryFor: () => ({ cwd: "/srv/app" }),
    async startOn(host, req) {
      return { runId: req.runId, host };
    },
    async *watchRun() {
      let offset = 0;
      for (let i = 0; i < 4; i += 1) {
        const text = `${String(i).repeat(chunkSize)}`;
        offset += text.length;
        yield {
          stream: "stdout",
          nextOffset: offset,
          dataBase64: Buffer.from(text).toString("base64"),
          settled: false,
          exitCode: null,
          signal: null,
          timedOut: false,
        };
      }
      offset += tailMarker.length;
      yield {
        stream: "stdout",
        nextOffset: offset,
        dataBase64: Buffer.from(tailMarker).toString("base64"),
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
    async killRun() {
      return true;
    },
  };

  const job = jobs({ wait: async () => ({ status: "completed" }) });
  const { tool } = harness({ job, services: { shelloutHosts: hosts } });
  const out = await tool.execute(
    { host: "gpu-1", command: "yes", description: "noisy remote" },
    exec(),
  );
  assert.equal(out.kind, "foreground");
  assert.equal(out.stdout.truncated, true);
  assert.equal(out.stdout.text.length, MAX_STREAM_BUFFER_CHARS);
  assert.ok(out.stdout.text.endsWith(tailMarker));
  const streamRead = job.seen.spec.output[0].read(0);
  assert.equal(streamRead.lossy, true);
  assert.equal(streamRead.text.length, MAX_STREAM_BUFFER_CHARS);
  assert.equal(streamRead.nextOffset, chunkSize * 4 + tailMarker.length);
});
