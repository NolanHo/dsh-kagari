import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../presets/kagari/plugins/runner/index.js";

const agent = { id: "agent-1", session: { header: { id: "session-1" } } };
const exec = () => ({
  agent,
  callId: "call-1",
  rootCallId: "root-1",
  signal: new AbortController().signal,
});

function harness(jobs, hosts) {
  const tools = new Map();
  const writes = [];
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
    },
    workingDirectory: { ensure: async () => "/work" },
    fs: {
      resolve: async (path) => ({ targetKey: path, displayPath: path }),
      processPath: (target) => target.displayPath,
      readBytes: async () => new TextEncoder().encode("script"),
      writeText: async (target, content) => {
        writes.push({ path: target.displayPath, content });
      },
    },
    shellEnv: { collect: () => ({}) },
    get: (name) => (name === "jobs" ? jobs : name === "shelloutHosts" ? hosts : undefined),
    shell: {
      resolve: (request) => ({ ...request, timeoutMs: request.timeoutMs ?? 120_000 }),
      execute: async (spec) => {
        if (spec.onExpiry === "kill") {
          return {
            result: async () => ({
              exitCode: 0,
              signal: null,
              timedOut: false,
              aborted: false,
              timeoutMs: spec.timeoutMs,
              stdout: { text: "hello", truncated: false },
              stderr: { text: "", truncated: false },
            }),
          };
        }
        return {
          done: Promise.resolve(),
          status: "completed",
          exitCode: 0,
          signal: null,
          observed: {
            stdout: { readFrom: (from) => ({ text: "out", nextOffset: from + 3, lossy: false }) },
            stderr: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
          },
          kill: () => true,
        };
      },
    },
  };
  apply(ctx);
  return { tools, writes };
}

test("writes a scratch script and returns the foreground result", async () => {
  const { tools, writes } = harness();
  const out = await tools.get("script").execute({ language: "python", code: "print(1)" }, exec());
  assert.equal(out.kind, "foreground");
  assert.equal(out.stdout.text, "hello");
  assert.equal(out.exitCode, 0);
  assert.match(out.path, /\/scratch\/session-1\/call-1\.py$/);
  assert.doesNotMatch(out.path, /\/work\//, "the script must not land in the working directory");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].content, "print(1)");
  assert.match(tools.get("script").output.render({}, out)[0].text, /exit code: 0/);
});

test("starts a managed job for background execution", async () => {
  let spec;
  let hooks;
  const jobs = {
    start(candidate) {
      spec = candidate;
      hooks = candidate.run();
      return "kagari-abc";
    },
  };
  const { tools, writes } = harness(jobs);
  const out = await tools
    .get("script")
    .execute({ language: "node", code: "console.log(1)", background: true }, exec());
  assert.equal(out.kind, "background");
  assert.equal(out.jobId, "kagari-abc");
  assert.equal(out.cwd, "/work");
  assert.match(out.path, /\/scratch\/session-1\/call-1\.mjs$/);
  assert.doesNotMatch(out.path, /\/work\//);
  assert.equal(writes[0].content, "console.log(1)");
  assert.equal(spec.kind, "kagari");
  assert.equal(spec.owner, "agent-1");
  assert.equal(spec.toolCall.callId, "call-1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spec.output[0].read(0).text, "out");
  assert.deepEqual(await hooks.done, { status: "completed", detail: "exit code: 0" });
  assert.match(
    tools.get("script").output.render({}, out)[0].text,
    /started background job kagari-abc/,
  );
});

test("rejects a missing or unknown language", async () => {
  let started = false;
  const job = {
    start() {
      started = true;
      return "job-1";
    },
  };
  const { tools } = harness(job);
  await assert.rejects(tools.get("script").execute({ code: "print(1)" }, exec()), /"language"/);
  await assert.rejects(
    tools.get("script").execute({ language: "ruby", code: "puts 1" }, exec()),
    /"language" must be "node" or "python"/,
  );
  assert.equal(started, false, "a rejected language never starts work");
});

test("every rejection names the tool, not the interpreter", async () => {
  const { tools } = harness();
  const cases = [
    [{ language: "python" }, /script: provide exactly one of code, script, or file/],
    [{ language: "node", code: "  " }, /script: code must be a non-empty string/],
    [{ language: "node", script: 7 }, /script: script must be a string/],
  ];
  for (const [args, expected] of cases) {
    await assert.rejects(tools.get("script").execute(args, exec()), expected);
  }
});

test("rejects empty code and missing background jobs", async () => {
  const { tools } = harness();
  await assert.rejects(
    tools.get("script").execute({ language: "python", code: "   " }, exec()),
    /non-empty/,
  );
  await assert.rejects(
    tools.get("script").execute({ language: "python", code: "print(1)", background: true }, exec()),
    /background jobs are unavailable/,
  );
});

test("remote inline code goes through the host service as stdin, not scratch", async () => {
  let request;
  let cleanup = 0;
  const hosts = {
    entryFor: () => ({ target: "prod", cwd: "/srv/app" }),
    upload: async () => ({
      path: "/tmp/script.py",
      cleanup: async () => {
        cleanup += 1;
      },
    }),
    execute: async (_host, candidate) => {
      request = candidate;
      return {
        status: "completed",
        exitCode: 0,
        signal: null,
        done: Promise.resolve(),
        observed: {
          stdout: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
          stderr: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
        },
        kill: () => true,
        result: async () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: 60_000,
          stdout: { text: "remote-ok", truncated: false },
          stderr: { text: "", truncated: false },
        }),
      };
    },
  };
  const { tools, writes } = harness(undefined, hosts);
  const out = await tools
    .get("script")
    .execute({ language: "python", code: "print(1)", host: "prod" }, exec());
  assert.equal(out.stdout.text, "remote-ok");
  assert.equal(out.path, "(stdin)");
  assert.equal(writes.length, 0);
  assert.equal(request.command, "python3 -");
  assert.equal(request.stdin, "print(1)");
  assert.equal(request.workdir, "/srv/app");
  assert.equal(cleanup, 0);
});

test("remote single script is uploaded once and removed after execution", async () => {
  let uploaded;
  let cleanup = 0;
  let remoteRequest;
  const hosts = {
    entryFor: () => ({ target: "prod", cwd: "/srv/app" }),
    upload: async (_host, source) => {
      uploaded = source;
      return {
        path: "/tmp/run.py",
        cleanup: async () => {
          cleanup += 1;
        },
      };
    },
    execute: async (_host, request) => {
      remoteRequest = request;
      return {
        status: "completed",
        exitCode: 0,
        signal: null,
        done: Promise.resolve(),
        observed: {
          stdout: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
          stderr: { readFrom: (from) => ({ text: "", nextOffset: from, lossy: false }) },
        },
        kill: () => true,
        result: async () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: 60_000,
          stdout: { text: "", truncated: false },
          stderr: { text: "", truncated: false },
          command: request.command,
        }),
      };
    },
  };
  const { tools } = harness(undefined, hosts);
  const out = await tools
    .get("script")
    .execute({ language: "node", script: "/work/run.mjs", host: "prod" }, exec());
  assert.equal(uploaded, "/work/run.mjs");
  assert.equal(out.path, "/tmp/run.py");
  assert.equal(cleanup, 1);
  // The merged tool has one code path and two interpreters: pin the dispatch,
  // or an implementation that always ran python3 would still pass.
  assert.match(remoteRequest.command, /^node '/, "node dispatch, not python3");
});

test("remote execution needs the shellout host service", async () => {
  const { tools } = harness();
  await assert.rejects(
    tools.get("script").execute({ language: "python", code: "print(1)", host: "prod" }, exec()),
    /shellout host service/,
  );
});

test("renders truncation markers for foreground output", () => {
  const { tools } = harness();
  const value = {
    kind: "foreground",
    path: "/tmp/run.py",
    cwd: "/work",
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 60_000,
    stdout: { text: "out", truncated: true },
    stderr: { text: "err", truncated: true },
  };
  const rendered = tools.get("script").output.render({}, value)[0].text;
  assert.match(rendered, /stdout was truncated/);
  assert.match(rendered, /stderr was truncated/);
});

test("python and node have call and result cards", () => {
  const { tools } = harness();
  assert.deepEqual(tools.get("script").presentCall({ language: "python", code: "print(1)" }), {
    card: "generic",
    title: "Run python",
    content: [{ type: "text", text: "print(1)" }],
  });
  const result = { content: [{ type: "text", text: "exit code: 0" }], isError: false };
  assert.deepEqual(tools.get("script").presentResult({ language: "node" }, result), {
    card: "generic",
    title: "node finished",
    content: result.content,
  });
});
