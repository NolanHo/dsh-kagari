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

function harness(jobs) {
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
      writeText: async (target, content) => {
        writes.push({ path: target.displayPath, content });
      },
    },
    shellEnv: { collect: () => ({}) },
    get: (name) => (name === "jobs" ? jobs : undefined),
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
  const out = await tools.get("python").execute({ code: "print(1)" }, exec());
  assert.equal(out.kind, "foreground");
  assert.equal(out.stdout.text, "hello");
  assert.equal(out.exitCode, 0);
  assert.match(out.path, /\/scratch\/session-1\/call-1\.py$/);
  assert.doesNotMatch(out.path, /\/work\//, "the script must not land in the working directory");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].content, "print(1)");
  assert.match(tools.get("python").output.render({}, out)[0].text, /exit code: 0/);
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
  const out = await tools.get("node").execute({ code: "console.log(1)", background: true }, exec());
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
    tools.get("node").output.render({}, out)[0].text,
    /started background job kagari-abc/,
  );
});

test("rejects empty code and missing background jobs", async () => {
  const { tools } = harness();
  await assert.rejects(tools.get("python").execute({ code: "   " }, exec()), /non-empty/);
  await assert.rejects(
    tools.get("python").execute({ code: "print(1)", background: true }, exec()),
    /background jobs are unavailable/,
  );
});

test("python and node have call and result cards", () => {
  const { tools } = harness();
  assert.deepEqual(tools.get("python").presentCall({ code: "print(1)" }), {
    card: "generic",
    title: "Run python",
    content: [{ type: "text", text: "print(1)" }],
  });
  const result = { content: [{ type: "text", text: "exit code: 0" }], isError: false };
  assert.deepEqual(tools.get("node").presentResult({}, result), {
    card: "generic",
    title: "node finished",
    content: result.content,
  });
});
