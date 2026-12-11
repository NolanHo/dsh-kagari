#!/usr/bin/env node
/**
 * L2 driver for the per-command supervisor (`supRun` / `supKill`).
 *
 * Speaks the runner wire protocol directly: unix socket, frames shaped
 * `[u32 big-endian length][UTF-8 JSON envelope]`. Every scenario installs the
 * real `dsh-runner-sup` artifact through a stub ssh (so no network is used),
 * then exercises the service and asserts the settled facts plus a bounded
 * number of ssh invocations read from the stub's log.
 *
 * Scenarios:
 *   short      one fast command; exact stdout/stderr/exit and bounded calls.
 *   fail       transport that cannot start; a `sup` error envelope, no leak.
 *   long-kill  `sleep 30` on one connection, `supKill` on a second; the blocked
 *              `supRun` settles promptly after the kill.
 *
 * Usage: node l2-driver.mjs --socket <path> --host-root <dir>
 *        --stub-ssh <path> --log <path> --scenario <short|fail|long-kill>
 */

import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";

const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 10_000;

/** Failure raised before the wire: bad flags or an unmeetable assertion. */
class CheckError extends Error {}

function expect(condition, message) {
  if (!condition) throw new CheckError(message);
}

/** Parse `--flag value` pairs, rejecting anything unknown or missing. */
function parseArgs(argv) {
  const known = new Map([
    ["--socket", "socket"],
    ["--host-root", "hostRoot"],
    ["--stub-ssh", "stubSsh"],
    ["--log", "log"],
    ["--scenario", "scenario"],
  ]);
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index];
    expect(known.has(word), `unknown argument: ${word}`);
    const value = argv[index + 1];
    expect(value !== undefined && !value.startsWith("--"), `${word} needs a value`);
    options[known.get(word)] = value;
    index += 1;
  }
  for (const [flag, name] of known) {
    expect(options[name] !== undefined, `missing required ${flag}`);
  }
  const scenario = options.scenario;
  expect(
    [
      "short",
      "fail",
      "long-kill",
      "env",
      "stream",
      "stream-large",
      "raw-bytes",
      "install-fail",
      "old-fmt",
      "concurrent-control",
    ].includes(scenario),
    `unknown scenario: ${scenario}`,
  );
  return options;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One framed client connection. */
class Rpc {
  static async connect(path, attempts = 50) {
    let last;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const socket = net.createConnection({ path });
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            socket.removeListener("connect", onConnect);
            reject(error);
          };
          const onConnect = () => {
            socket.removeListener("error", onError);
            resolve();
          };
          socket.once("connect", onConnect);
          socket.once("error", onError);
        });
        return new Rpc(socket);
      } catch (error) {
        last = error;
        await sleep(100);
      }
    }
    throw last ?? new Error(`cannot connect to ${path}`);
  }

  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.sequence = 0;
    this.pending = new Map();
    this.closed = null;
    socket.on("data", (chunk) => this.#onData(chunk));
    socket.on("error", (error) => this.#onClose(error));
    socket.on("close", () => this.#onClose(new Error("connection closed")));
  }

  close() {
    this.socket.destroy();
  }

  #onClose(error) {
    if (this.closed !== null) return;
    this.closed = error;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  #onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 4) return;
      const length = this.buffer.readUInt32BE(0);
      if (length > MAX_FRAME_BYTES) {
        this.#onClose(new Error(`frame of ${length} bytes exceeds the limit`));
        this.socket.destroy();
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let frame;
      try {
        frame = JSON.parse(body.toString("utf8"));
      } catch (error) {
        this.#onClose(new Error(`malformed frame: ${error.message}`));
        this.socket.destroy();
        return;
      }
      if (frame.kind === "evt") continue;
      const entry = this.pending.get(frame.id);
      if (entry === undefined) continue;
      this.pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.kind === "err") {
        const error = new Error(frame.payload?.message ?? "remote error");
        error.remote = frame.payload;
        entry.reject(error);
      } else if (frame.kind !== "res" || frame.method !== entry.method) {
        entry.reject(new Error(`bad reply correlation for ${entry.method}`));
      } else {
        entry.resolve(frame.payload);
      }
    }
  }

  request(method, payload = {}, timeoutMs = 15_000) {
    if (this.closed !== null) return Promise.reject(this.closed);
    const id = (this.sequence += 1);
    const body = Buffer.from(JSON.stringify({ id, kind: "req", method, payload }));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`rpc timeout after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.write(Buffer.concat([header, body]));
    });
  }
}

/** Complete `hello`; returns the service descriptor. */
async function handshake(client, tag) {
  const reply = await client.request(
    "hello",
    {
      protocol: "2.0",
      bootId: `l2-${tag}-${randomUUID()}`,
      maxFrameBytes: 8 * 1024 * 1024,
    },
    HANDSHAKE_TIMEOUT_MS,
  );
  expect(reply.protocol === "2.0", `hello negotiated ${String(reply.protocol)}`);
  return reply;
}

/** The host entry the TypeScript plugin would send for an ssh target. */
function hostSpec(root, stubSsh) {
  return {
    target: "l2-target",
    ssh: [stubSsh],
    root,
    cwd: ".",
  };
}

/** Invocation log lines, tolerating a missing file. */
function logLines(log) {
  try {
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "");
  } catch {
    return [];
  }
}

const callCount = (log) => logLines(log).length;

/** Whether the stub recorded a `sup read` invocation for `runId`. */
function hasReadForRun(log, runId) {
  return logLines(log).some((line) => line.includes("'read'") && line.includes(`'${runId}'`));
}

/** Read a job's trimmed state file on disk, or empty string if absent. */
function jobState(hostRoot, runId) {
  try {
    return readFileSync(join(hostRoot, "jobs", runId, "state"), "utf8").trim();
  } catch {
    return "";
  }
}

/** Wait for a predicate without assuming scheduling. */
async function until(predicate, label, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(50);
  }
  throw new CheckError(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

function makeRunId(scenario) {
  return `l2-${scenario}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

/** Fast command: exact capture facts and a bounded ssh budget. */
async function shortScenario({ socket, hostRoot, stubSsh, log }) {
  const client = await Rpc.connect(socket);
  try {
    await handshake(client, "short");
    const before = callCount(log);
    const started = Date.now();
    const result = await client.request(
      "supRun",
      {
        runId: makeRunId("short"),
        host: hostSpec(hostRoot, stubSsh),
        command: "printf 'l2-ok\\n'; printf 'err\\n' >&2; exit 7",
        timeoutMs: 10_000,
      },
      30_000,
    );
    const elapsedMs = Date.now() - started;
    const calls = callCount(log) - before;
    expect(result.stdout === "l2-ok", `stdout was ${JSON.stringify(result.stdout)}`);
    expect(result.stderr === "err", `stderr was ${JSON.stringify(result.stderr)}`);
    expect(result.exitCode === 7, `exitCode was ${JSON.stringify(result.exitCode)}`);
    expect(result.signal === null, `signal was ${JSON.stringify(result.signal)}`);
    expect(result.timedOut === false, "the run reported a timeout");
    expect(result.truncated === false, "the run reported truncation");
    // install + start + one read per stream; allow one extra read slice in
    // case the command was not settled when the first read began.
    expect(calls >= 2 && calls <= 6, `short scenario used ${calls} ssh calls`);
    console.log(
      JSON.stringify({
        scenario: "short",
        calls,
        elapsedMs,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
      }),
    );
  } finally {
    client.close();
  }
}

/** An ssh program that cannot start: the service must return a sup error. */
async function failScenario({ socket, hostRoot, log }) {
  const missing = join(dirname(hostRoot), "l2-missing-ssh");
  const client = await Rpc.connect(socket);
  try {
    await handshake(client, "fail");
    const before = callCount(log);
    let error;
    try {
      await client.request(
        "supRun",
        {
          runId: makeRunId("fail"),
          host: hostSpec(hostRoot, missing),
          command: "true",
          timeoutMs: 5_000,
        },
        20_000,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error !== undefined, "supRun unexpectedly succeeded with a missing ssh program");
    const remote = error.remote;
    expect(remote !== undefined, `expected an err envelope, got: ${error.message}`);
    expect(remote.code === "sup", `error code was ${JSON.stringify(remote.code)}`);
    expect(
      typeof remote.phase === "string" && remote.phase.length > 0,
      `error phase missing: ${JSON.stringify(remote)}`,
    );
    expect(
      remote.phase === "transport" || remote.phase === "install",
      `unexpected phase ${remote.phase}`,
    );
    expect(
      typeof remote.message === "string" && remote.message.length > 0,
      "error message missing",
    );
    console.log(
      JSON.stringify({
        scenario: "fail",
        calls: callCount(log) - before,
        phase: remote.phase,
        code: remote.code,
      }),
    );
  } finally {
    client.close();
  }
}

/** A blocked supRun settled by supKill on a second connection. */
async function longKillScenario({ socket, hostRoot, stubSsh, log }) {
  const client = await Rpc.connect(socket);
  const killer = await Rpc.connect(socket);
  try {
    await handshake(client, "long-kill");
    await handshake(killer, "long-kill-killer");
    const runId = makeRunId("long-kill");
    const before = callCount(log);
    const pending = client.request(
      "supRun",
      {
        runId,
        host: hostSpec(hostRoot, stubSsh),
        command: "sleep 30",
        timeoutMs: 15_000,
      },
      45_000,
    );
    // Keep an early rejection handled while the kill is being arranged.
    pending.catch(() => {});
    await until(
      () => hasReadForRun(log, runId) || jobState(hostRoot, runId) === "running",
      `running job ${runId}`,
      10_000,
    );
    const killAt = Date.now();
    const kill = await killer.request("supKill", { runId }, 10_000);
    const result = await pending;
    const settleMs = Date.now() - killAt;
    const calls = callCount(log) - before;
    expect(kill.killed === true, "supKill reported no kill");
    const signalled = typeof result.signal === "string" && result.signal.length > 0;
    const nonzeroExit = typeof result.exitCode === "number" && result.exitCode !== 0;
    expect(signalled || nonzeroExit, "the killed run reported neither a signal nor a failing exit");
    expect(result.timedOut === false, "the killed run reported the deadline instead");
    expect(settleMs < 5_000, `supRun took ${settleMs}ms to settle after supKill`);
    expect(calls >= 3 && calls <= 10, `long-kill scenario used ${calls} ssh calls`);
    console.log(
      JSON.stringify({
        scenario: "long-kill",
        calls,
        settleMs,
        signal: result.signal,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        killed: kill.killed,
      }),
    );
  } finally {
    killer.close();
    client.close();
  }
}

/** Decode one base64 stream response. */
function decodeRead(payload) {
  return Buffer.from(payload.dataBase64 ?? "", "base64").toString("utf8");
}

/** Drain one stream until the target reports it settled. */
async function readAll(client, runId, stream) {
  let offset = 0;
  let text = "";
  let last;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    last = await client.request("supRead", { runId, stream, offset, maxMs: 5_000 }, 20_000);
    text += decodeRead(last);
    offset = last.nextOffset;
    if (last.settled) return { text, offset, last };
  }
  throw new CheckError(`stream ${stream} did not settle`);
}

/** Environment carried by the v2 stdin must override the baseline. */
async function envScenario({ socket, hostRoot, stubSsh, log }) {
  const client = await Rpc.connect(socket);
  try {
    await handshake(client, "env");
    const runId = makeRunId("env");
    const runner = await client.request(
      "supStart",
      {
        runId,
        host: hostSpec(hostRoot, stubSsh),
        command: 'printf \'env=%s|id=%s\' "$L2_ENV" "$DSH_JOB_ID"',
        timeoutMs: 10_000,
        env: { L2_ENV: "carried", DSH_JOB_ID: "forged" },
      },
      20_000,
    );
    expect(runner.runId === runId, "supStart returned a different run id");
    const read = await readAll(client, runId, "stdout");
    expect(read.text === `env=carried|id=${runId}`, `stdout was ${JSON.stringify(read.text)}`);
    expect(read.last.exitCode === 0, `exitCode was ${JSON.stringify(read.last.exitCode)}`);
    expect(read.last.timedOut === false, "the run reported a timeout");
    let invalid;
    try {
      await client.request(
        "supStart",
        {
          runId: makeRunId("env-invalid"),
          host: hostSpec(hostRoot, stubSsh),
          command: "true",
          timeoutMs: 5_000,
          env: { "1BAD": "x" },
        },
        20_000,
      );
    } catch (error) {
      invalid = error.remote;
    }
    expect(invalid?.phase === "env", `invalid env phase was ${JSON.stringify(invalid)}`);
    console.log(
      JSON.stringify({
        scenario: "env",
        calls: callCount(log),
        runId,
        stdout: read.text,
        exitCode: read.last.exitCode,
        settled: read.last.settled,
      }),
    );
  } finally {
    client.close();
  }
}

/** Non-UTF-8 output must survive the base64 read path byte for byte. */
async function rawBytesScenario({ socket, hostRoot, stubSsh, log }) {
  const client = await Rpc.connect(socket);
  try {
    await handshake(client, "raw-bytes");
    const runId = makeRunId("raw-bytes");
    await client.request(
      "supStart",
      {
        runId,
        host: hostSpec(hostRoot, stubSsh),
        command: "printf '\\377\\376'",
        timeoutMs: 10_000,
      },
      20_000,
    );
    let offset = 0;
    const chunks = [];
    let settled = false;
    for (let attempt = 0; attempt < 50 && !settled; attempt += 1) {
      const part = await client.request(
        "supRead",
        { runId, stream: "stdout", offset, maxMs: 5_000 },
        20_000,
      );
      chunks.push(Buffer.from(part.dataBase64 ?? "", "base64"));
      offset = part.nextOffset;
      settled = part.settled;
    }
    expect(settled, "the raw-byte run did not settle");
    const bytes = Buffer.concat(chunks);
    expect(bytes.equals(Buffer.from([0xff, 0xfe])), `bytes were ${bytes.toString("hex")}`);
    console.log(
      JSON.stringify({
        scenario: "raw-bytes",
        calls: callCount(log),
        runId,
        bytes: bytes.toString("hex"),
        settled,
      }),
    );
  } finally {
    client.close();
  }
}

/** supStart + supRead must expose the same bytes as the blocking supRun path. */
async function streamScenario({ socket, hostRoot, stubSsh, log }) {
  const command = "printf 'first\\n'; sleep 0.2; printf 'second\\n'; printf 'err\\n' >&2";
  const client = await Rpc.connect(socket);
  try {
    await handshake(client, "stream");
    const runId = makeRunId("stream");
    await client.request(
      "supStart",
      {
        runId,
        host: hostSpec(hostRoot, stubSsh),
        command,
        timeoutMs: 10_000,
      },
      20_000,
    );
    const read = await readAll(client, runId, "stdout");
    const repeated = await client.request(
      "supRead",
      { runId, stream: "stdout", offset: 0, maxMs: 0 },
      20_000,
    );
    expect(decodeRead(repeated) === read.text, "a repeated offset returned different bytes");
    const blocking = await client.request(
      "supRun",
      {
        runId: makeRunId("stream-blocking"),
        host: hostSpec(hostRoot, stubSsh),
        command,
        timeoutMs: 10_000,
      },
      30_000,
    );
    expect(read.text.trimEnd() === blocking.stdout, "supRun and supRead disagree on stdout");
    expect(
      read.last.text !== null && read.last.text !== undefined,
      "supRead did not return rendered text",
    );
    expect(read.last.text === blocking.stdout, "rendered supRead text disagrees with supRun");
    expect(blocking.stderr === "err", `supRun stderr was ${JSON.stringify(blocking.stderr)}`);
    console.log(
      JSON.stringify({
        scenario: "stream",
        calls: callCount(log),
        runId,
        stdout: read.text,
        blockingStdout: blocking.stdout,
        settled: read.last.settled,
      }),
    );
  } finally {
    client.close();
  }
}

/** A settled stream larger than one read page must remain fully addressable. */
async function largeStreamScenario({ socket, hostRoot, stubSsh, log }) {
  const client = await Rpc.connect(socket);
  try {
    await handshake(client, "stream-large");
    const runId = makeRunId("stream-large");
    await client.request(
      "supStart",
      {
        runId,
        host: hostSpec(hostRoot, stubSsh),
        command: "head -c 300000 /dev/zero | tr '\\000' x",
        timeoutMs: 10_000,
      },
      20_000,
    );
    const read = await readAll(client, runId, "stdout");
    expect(read.text.length === 300000, `stream length was ${read.text.length}`);
    const tail = await client.request(
      "supRead",
      { runId, stream: "stdout", offset: 262144, maxMs: 0 },
      20_000,
    );
    const tailText = decodeRead(tail);
    expect(tailText.length === 37856, `tail length was ${tailText.length}`);
    expect(tail.settled === true, "the terminal tail did not report settled");
    const beyond = await client.request(
      "supRead",
      { runId, stream: "stdout", offset: 400000, maxMs: 0 },
      20_000,
    );
    expect(decodeRead(beyond) === "", "an offset beyond EOF returned bytes");
    expect(beyond.settled === true, "an offset beyond EOF did not settle");
    console.log(
      JSON.stringify({
        scenario: "stream-large",
        calls: callCount(log),
        runId,
        bytes: read.text.length,
        tailBytes: tailText.length,
        settled: tail.settled,
      }),
    );
  } finally {
    client.close();
  }
}

/** A target carrying an old fmt=1 helper must be overwritten, not used blindly. */
async function oldFormatScenario({ socket, hostRoot, stubSsh, log }) {
  const bin = join(hostRoot, "bin");
  mkdirSync(bin, { recursive: true });
  const fake = join(bin, "sup");
  writeFileSync(fake, "#!/bin/sh\nif [ \"$1\" = list ]; then printf '#fmt\\t1\\n'; fi\nexit 0\n");
  chmodSync(fake, 0o755);
  const client = await Rpc.connect(socket);
  try {
    await handshake(client, "old-fmt");
    const result = await client.request(
      "supRun",
      {
        runId: makeRunId("old-fmt"),
        host: hostSpec(hostRoot, stubSsh),
        command: "printf 'old-fmt-ok\\n'",
        timeoutMs: 10_000,
      },
      30_000,
    );
    expect(result.stdout === "old-fmt-ok", `stdout was ${JSON.stringify(result.stdout)}`);
    const listed = execFileSync(fake, ["list"], {
      env: { ...process.env, DSH_SHELLOUT_ROOT: hostRoot },
      encoding: "utf8",
    });
    expect(listed.startsWith("#fmt\t2\n"), `installed list began with ${JSON.stringify(listed)}`);
    console.log(
      JSON.stringify({
        scenario: "old-fmt",
        calls: callCount(log),
        stdout: result.stdout,
        header: listed.split("\n")[0],
      }),
    );
  } finally {
    client.close();
  }
}

/**
 * A waiting read must not block a control request on the same connection.
 *
 * The old server dispatched frames serially, so the list could not be read
 * until the read's 5s window expired.
 */
async function concurrentControlScenario({ socket, hostRoot, stubSsh, log }) {
  const client = await Rpc.connect(socket);
  try {
    await handshake(client, "concurrent-control");
    const runId = makeRunId("concurrent-control");
    await client.request(
      "supStart",
      {
        runId,
        host: hostSpec(hostRoot, stubSsh),
        command: "sleep 3; printf concurrent-done",
        timeoutMs: 10_000,
      },
      20_000,
    );
    const read = client.request(
      "supRead",
      { runId, stream: "stdout", offset: 0, maxMs: 5_000 },
      10_000,
    );
    const started = Date.now();
    const listed = await client.request("supList", { state: "all" }, 2_000);
    const elapsed = Date.now() - started;
    expect(elapsed < 1_500, `supList waited ${elapsed}ms behind supRead`);
    expect(
      listed.runs.some((row) => row.id === runId),
      "the concurrent supList did not contain the started run",
    );
    // `supRead` returns as soon as stdout bytes flush, which can race ahead of
    // the shell exiting and `sup` recording the terminal status file. Drain
    // remaining chunks until `settled` so the scenario stays deterministic.
    let part = await read;
    let text = decodeRead(part);
    let offset = part.nextOffset;
    let settled = part.settled === true;
    const deadline = Date.now() + 5_000;
    while (!settled && Date.now() < deadline) {
      part = await client.request(
        "supRead",
        { runId, stream: "stdout", offset, maxMs: Math.max(100, deadline - Date.now()) },
        10_000,
      );
      text += decodeRead(part);
      offset = part.nextOffset;
      settled = part.settled === true;
    }
    expect(settled === true, "the concurrent run did not settle");
    expect(text === "concurrent-done", "stream bytes changed");
    console.log(
      JSON.stringify({
        scenario: "concurrent-control",
        calls: callCount(log),
        runId,
        listMs: elapsed,
        settled,
      }),
    );
  } finally {
    client.close();
  }
}

/** An installation that cannot replace the target binary must report phase install. */
async function installFailureScenario({ socket, hostRoot, stubSsh, log }) {
  const root = join(hostRoot, "fail-root");
  const bin = join(root, "bin");
  mkdirSync(join(bin, "sup"), { recursive: true });
  const client = await Rpc.connect(socket);
  try {
    await handshake(client, "install-fail");
    let error;
    try {
      await client.request(
        "supRun",
        {
          runId: makeRunId("install-fail"),
          host: { target: "l2-target", ssh: [stubSsh], root, cwd: "." },
          command: "true",
          timeoutMs: 5_000,
        },
        20_000,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error !== undefined, "supRun unexpectedly installed over a directory");
    expect(error.remote?.phase === "install", `phase was ${JSON.stringify(error.remote)}`);
    console.log(
      JSON.stringify({
        scenario: "install-fail",
        calls: callCount(log),
        phase: error.remote.phase,
      }),
    );
  } finally {
    client.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.scenario === "short") await shortScenario(options);
  else if (options.scenario === "fail") await failScenario(options);
  else if (options.scenario === "long-kill") await longKillScenario(options);
  else if (options.scenario === "env") await envScenario(options);
  else if (options.scenario === "stream") await streamScenario(options);
  else if (options.scenario === "stream-large") await largeStreamScenario(options);
  else if (options.scenario === "raw-bytes") await rawBytesScenario(options);
  else if (options.scenario === "concurrent-control") await concurrentControlScenario(options);
  else if (options.scenario === "install-fail") await installFailureScenario(options);
  else await oldFormatScenario(options);
  console.log(`L2 DRIVER PASS: ${options.scenario}`);
}

main().catch((error) => {
  const detail = error instanceof CheckError ? error.message : (error?.stack ?? String(error));
  console.error(`L2 DRIVER FAIL: ${detail}`);
  process.exitCode = 1;
});
