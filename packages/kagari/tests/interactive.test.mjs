import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../presets/kagari/plugins/interactive/index.js";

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
  const ctx = {
    effect: () => {},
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
  return { tools, started, jobs, written, handle };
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
