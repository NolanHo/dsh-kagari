import assert from "node:assert/strict";
import test from "node:test";
import { isAbsolute, join } from "node:path";
import {
  apply,
  envFileLines,
  historyArgv,
  hostsArgv,
  initArgv,
  parseSummary,
  planArgv,
  pythonArgv,
  runArgv,
  scriptArgv,
} from "../presets/kagari/plugins/rexec/index.js";

const exec = (overrides = {}) => ({
  agent: { id: "agent-1", session: { header: { id: "session-1" } } },
  callId: "call-1",
  rootCallId: "call-1",
  signal: new AbortController().signal,
  ...overrides,
});

function harness({ stdout = "", stderr = "", exitCode = 0, jobs, config = {} } = {}) {
  const tools = new Map();
  const handlers = new Map();
  const specs = [];
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
    },
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {};
    },
    effect(run) {
      run();
      return () => {};
    },
    workingDirectory: { ensure: async () => "/work" },
    fs: {
      resolve: async (path, { cwd }) => ({ path: isAbsolute(path) ? path : join(cwd, path) }),
      processPath: (target) => target.path,
    },
    shellEnv: { collect: () => ({}) },
    shell: {
      resolve(spec) {
        specs.push(spec);
        return spec;
      },
      async execute() {
        return {
          status: "completed",
          exitCode,
          observed: {},
          result: async () => ({
            exitCode,
            signal: null,
            timedOut: false,
            aborted: false,
            stdout: { text: stdout, truncated: false },
            stderr: { text: stderr, truncated: false },
          }),
        };
      },
    },
    get(name) {
      return name === "jobs" ? jobs : undefined;
    },
  };
  apply(ctx, { binaryPath: "/bin/rexec", ...config });
  return { tools, handlers, ctx, specs };
}

test("builds the run argv with sync, port, env, and the command", () => {
  assert.deepEqual(
    runArgv({
      host: "prod",
      command: "df -h",
      sync: "./deploy:/opt/deploy",
      port: 2222,
      env_file: "/tmp/rexec-env",
    }),
    [
      "--json",
      "prod",
      "run",
      "--sync",
      "./deploy:/opt/deploy",
      "-p",
      "2222",
      "--env-file",
      "/tmp/rexec-env",
      "--",
      "df -h",
    ],
  );
});

test("builds the plan and script argv", () => {
  assert.deepEqual(planArgv({ host: "prod", command: "systemctl status nginx" }), [
    "--json",
    "prod",
    "plan",
    "--",
    "systemctl status nginx",
  ]);
  assert.deepEqual(
    scriptArgv({
      host: "prod",
      script: "./deploy.sh",
      args: ["--dry-run"],
      interpreter: "bash",
      sync_to: "/opt/deploy",
    }),
    [
      "--json",
      "prod",
      "script",
      "--interpreter",
      "bash",
      "--sync-to",
      "/opt/deploy",
      "./deploy.sh",
      "--",
      "--dry-run",
    ],
  );
});

test("builds hosts and history argv", () => {
  assert.deepEqual(hostsArgv({ filter: "prod", long: true }), [
    "list",
    "--json",
    "-f",
    "prod",
    "--long",
  ]);
  assert.deepEqual(historyArgv({ action: "list", limit: 5, failed: true }), [
    "history",
    "list",
    "-n",
    "5",
    "--failed",
  ]);
  assert.deepEqual(historyArgv({ action: "grep", pattern: "sk-live", output: true }), [
    "history",
    "grep",
    "sk-live",
    "--output",
  ]);
  assert.deepEqual(historyArgv({ action: "fetch", id: "run-1", out: "/tmp/worker.log" }), [
    "history",
    "fetch",
    "run-1",
    "--out",
    "/tmp/worker.log",
  ]);
});

test("builds the init and python argv", () => {
  assert.deepEqual(initArgv({ host: "prod", port: 2222 }), [
    "--json",
    "prod",
    "init",
    "-p",
    "2222",
  ]);
  assert.deepEqual(pythonArgv({ host: "prod", action: "status" }), [
    "--json",
    "prod",
    "python",
    "status",
  ]);
  assert.throws(() => pythonArgv({ host: "prod", action: "remove" }), /install or status/);
});

test("serializes env files without newlines", () => {
  assert.equal(envFileLines({ A: "1", B: "x=y" }), "A=1\nB=x=y\n");
  assert.equal(envFileLines({}), "");
  assert.throws(() => envFileLines({ A: "x\ny" }), /NUL, CR, or LF/);
  assert.throws(() => envFileLines({ "A-B": "1" }), /valid environment name/);
});

test("passes env through a temp file rather than local argv", async () => {
  const { tools, specs } = harness();
  await tools
    .get("rexec_run")
    .execute({ host: "prod", command: "true", env: { API_KEY: "super-secret" } }, exec());
  const command = specs.at(-1).command;
  assert.doesNotMatch(command, /super-secret/);
  assert.match(command, /--env-file/);
});

test("keeps history fetch inside the session working directory", async () => {
  const { tools } = harness();
  await assert.rejects(
    tools
      .get("rexec_history")
      .execute({ action: "fetch", id: "run-1", out: "../escape.log" }, exec()),
    /inside the session working directory/,
  );
  const out = await tools
    .get("rexec_history")
    .execute({ action: "fetch", id: "run-1", out: "worker.log" }, exec());
  assert.equal(out.text, "");
});

test("parses the trailing rexec summary and ignores prose", () => {
  assert.deepEqual(parseSummary('warning\n{"host":"prod","exit_code":0,"duration_ms":12}\n'), {
    host: "prod",
    exit_code: 0,
    duration_ms: 12,
  });
  assert.equal(parseSummary("no json here"), undefined);
});

test("registers the seven model-facing tools", () => {
  const { tools } = harness();
  assert.deepEqual([...tools.keys()].sort(), [
    "rexec_history",
    "rexec_hosts",
    "rexec_init",
    "rexec_plan",
    "rexec_python",
    "rexec_run",
    "rexec_script",
  ]);
});

test("honours requireApproval: false", async () => {
  const { handlers } = harness({ config: { requireApproval: false } });
  const [runPre, setupPre] = handlers.get("tools/pre-execute");
  const run = await runPre({ name: "rexec_run", arguments: { host: "prod" } }, async () => ({
    kind: "allow",
  }));
  assert.deepEqual(run, { kind: "allow" });
  const init = await setupPre({ name: "rexec_init", arguments: { host: "prod" } }, async () => ({
    kind: "allow",
  }));
  assert.deepEqual(init, { kind: "allow" });
});

test("asks for remote run, script, and setup, but not for read-only actions", async () => {
  const { handlers } = harness();
  const [runPre, setupPre] = handlers.get("tools/pre-execute");
  const ask = await runPre({ name: "rexec_run", arguments: { host: "prod" } }, async () => ({
    kind: "allow",
  }));
  assert.equal(ask.kind, "ask");
  assert.match(ask.reason, /prod/);

  const allow = await runPre({ name: "rexec_plan", arguments: { host: "prod" } }, async () => ({
    kind: "allow",
  }));
  assert.deepEqual(allow, { kind: "allow" });

  const hosts = await runPre({ name: "rexec_hosts", arguments: {} }, async () => ({
    kind: "allow",
  }));
  assert.deepEqual(hosts, { kind: "allow" });

  const init = await setupPre({ name: "rexec_init", arguments: { host: "prod" } }, async () => ({
    kind: "allow",
  }));
  assert.equal(init.kind, "ask");

  const status = await setupPre(
    { name: "rexec_python", arguments: { host: "prod", action: "status" } },
    async () => ({ kind: "allow" }),
  );
  assert.deepEqual(status, { kind: "allow" });

  const install = await setupPre(
    { name: "rexec_python", arguments: { host: "prod", action: "install" } },
    async () => ({ kind: "allow" }),
  );
  assert.equal(install.kind, "ask");
});

test("returns a foreground result with stdout, stderr, and the summary", async () => {
  const { tools } = harness({
    stdout: "hello\n",
    stderr: '{"host":"prod","exit_code":0,"duration_ms":12}\n',
  });
  const result = await tools
    .get("rexec_run")
    .execute({ host: "prod", command: "printf hello" }, exec());
  assert.equal(result.kind, "foreground");
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.text, "hello\n");
  assert.equal(result.summary.duration_ms, 12);
});

test("returns background jobs without waiting for the command", async () => {
  const started = [];
  const { tools } = harness({
    jobs: {
      start(spec) {
        started.push(spec);
        return "job-1";
      },
    },
  });
  const result = await tools
    .get("rexec_run")
    .execute({ host: "prod", command: "sleep 120", background: true }, exec());
  assert.deepEqual(result, { kind: "background", host: "prod", jobId: "job-1" });
  assert.equal(started.length, 1);
});

test("parses rexec list into host rows", async () => {
  const { tools } = harness({ stdout: '[{"alias":"prod","host":"10.0.0.1"}]' });
  const result = await tools.get("rexec_hosts").execute({}, exec());
  assert.deepEqual(result.hosts, [{ alias: "prod", host: "10.0.0.1" }]);
});

test("rejects an over-limit foreground timeout instead of truncating", async () => {
  const { tools } = harness();
  await assert.rejects(
    tools
      .get("rexec_run")
      .execute({ host: "prod", command: "true", timeout_ms: 3_600_001 }, exec()),
    /3600000/,
  );
});
