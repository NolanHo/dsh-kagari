import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../presets/kagari/plugins/bash/index.js";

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

function harness({ job, process, ensure } = {}) {
  const tools = new Map();
  const specs = [];
  const ctx = {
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
  apply(ctx);
  return { tool: tools.get("bash"), specs, ctx };
}

test("registers one bash tool with the host's argument names", () => {
  const { tool } = harness();
  assert.equal(tool.name, "bash");
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
    "command",
    "description",
    "run_in_background",
    "workdir",
  ]);
  assert.match(tool.description, /60 seconds/);
  assert.match(tool.description, /run_in_background/);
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
