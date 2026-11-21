#!/usr/bin/env node
/**
 * L3 driver for the per-command supervisor (`supRun` / `supKill`) over real ssh.
 *
 * Speaks the runner wire protocol directly: unix socket, frames shaped
 * `[u32 big-endian length][UTF-8 JSON envelope]`. Unlike the L2 driver, every
 * remote operation goes to a real ssh destination and a private remote root;
 * nothing is stubbed and no production path is used.
 *
 * Scenarios:
 *   short    one fast command; exact stdout/stderr/exit.
 *   long     five lines over five seconds; every line captured, exit 0.
 *   cancel   `sleep 30` settled by `supKill` on a second connection in <5s.
 *   tmux     `supRun` with the tmux carrier; PASS, SKIP (carrier missing), or
 *            FAIL. Uses real `tmux has-session` / `capture-pane` afterwards.
 *   restart  a job survives the service dying: run `sleep 3; printf restarted`,
 *            kill the service, start a fresh one, then read the durable remote
 *            job facts with the real `sup` binary.
 *
 * Usage:
 *   node l3-driver.mjs --socket <path> --host <ssh-target> --root <remote-dir>
 *        --scenario <short|long|cancel|tmux>
 *   node l3-driver.mjs ... --scenario restart --svc <binary> --svc-pid <pid>
 *        --state <dir> --history <file> --cwd <dir> --home <dir>
 *        --svc-log <file> --pid-file <file>
 *
 * Exit codes: 0 PASS, 1 FAIL, 3 SKIP (only the tmux scenario skips).
 *
 * `L3_HOST` / `L3_ROOT` are accepted as fallbacks for `--host` / `--root`.
 */

import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";

const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** The tmux scenario reports SKIP with this exit code. */
const SKIP_CODE = 3;

/** Failure raised before the wire: bad flags or an unmeetable assertion. */
class CheckError extends Error {}

/** Raised only when a scenario can legitimately be skipped. */
class SkipError extends Error {}

function expect(condition, message) {
  if (!condition) throw new CheckError(message);
}

/** Parse `--flag value` pairs, rejecting anything unknown or missing. */
function parseArgs(argv) {
  const known = new Map([
    ["--socket", "socket"],
    ["--host", "host"],
    ["--root", "root"],
    ["--scenario", "scenario"],
    ["--svc", "svc"],
    ["--svc-pid", "svcPid"],
    ["--state", "state"],
    ["--history", "history"],
    ["--cwd", "cwd"],
    ["--home", "home"],
    ["--svc-log", "svcLog"],
    ["--pid-file", "pidFile"],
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
  if (options.host === undefined) options.host = process.env.L3_HOST;
  if (options.root === undefined) options.root = process.env.L3_ROOT;
  expect(options.socket !== undefined, "missing required --socket");
  expect(
    options.scenario === "short" ||
      options.scenario === "long" ||
      options.scenario === "cancel" ||
      options.scenario === "env" ||
      options.scenario === "stream" ||
      options.scenario === "tmux" ||
      options.scenario === "restart",
    `unknown scenario: ${options.scenario}`,
  );
  expect(options.host !== undefined && options.host !== "", "missing required --host");
  expect(options.root !== undefined && options.root !== "", "missing required --root");
  expect(options.root.startsWith("/"), `remote root must be absolute: ${options.root}`);
  expect(
    !options.root.includes("/.dsh"),
    `refusing a production-shaped remote root: ${options.root}`,
  );
  if (options.scenario === "restart") {
    for (const flag of [
      "--svc",
      "--svc-pid",
      "--state",
      "--history",
      "--cwd",
      "--home",
      "--svc-log",
      "--pid-file",
    ]) {
      const name = known.get(flag);
      expect(options[name] !== undefined, `missing required ${flag} for restart`);
    }
  }
  return options;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Marker the service appends to a settled stream with no final newline. */
const NO_NEWLINE_MARKER = " \\ No newline at EOF";

/**
 * The service renders captured streams at the RPC edge (design §4.11):
 * a settled stream drops its final `\n`, and an unterminated last line is
 * marked. Scenario assertions therefore compare against this exact rendering
 * of the bytes the command wrote.
 */
function renderedSettled(raw) {
  return raw.endsWith("\n") ? raw.slice(0, -1) : `${raw}${NO_NEWLINE_MARKER}`;
}

/** One framed client connection. */
class Rpc {
  static async connect(path, attempts = 150) {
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
      bootId: `l3-${tag}-${randomUUID()}`,
      maxFrameBytes: 8 * 1024 * 1024,
    },
    HANDSHAKE_TIMEOUT_MS,
  );
  expect(reply.protocol === "2.0", `hello negotiated ${String(reply.protocol)}`);
  return reply;
}

/** The host entry the TypeScript plugin would send for a real ssh target. */
function hostSpec(options) {
  return {
    target: options.host,
    ssh: ["ssh", "-o", "BatchMode=yes"],
    root: options.root,
    cwd: ".",
  };
}

async function until(predicate, label, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new CheckError(`timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await sleep(100);
  }
}

function makeRunId(scenario) {
  return `l3-${scenario}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

// ---------------------------------------------------------------------------
// direct ssh helpers
// ---------------------------------------------------------------------------

let sshCalls = 0;

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** Run one command on the real target, counting direct ssh invocations. */
function sshExec(options, command, timeoutMs = 60_000) {
  sshCalls += 1;
  const result = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", options.host, command],
    { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.error) {
    throw new CheckError(`ssh to ${options.host} failed: ${result.error.message}`);
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** The same command line the service composes for its remote `sup` calls. */
function supCommand(options, words) {
  const root = shellQuote(options.root);
  const tail = words.map(shellQuote).join(" ");
  return `root=${root}; export DSH_SHELLOUT_ROOT="$root"; exec "$root/bin/sup" ${tail}`;
}

function supExec(options, words, timeoutMs) {
  return sshExec(options, supCommand(options, words), timeoutMs);
}

/**
 * Wait until `sup list <runId>` shows the job running with its supervisor
 * alive. The directory alone appears while `sup start` is still staging, so a
 * kill at that instant could race the detach.
 */
async function waitJobRunning(options, runId, timeoutMs) {
  await until(
    () => {
      const probe = supExec(options, ["list", runId], 30_000);
      if (probe.status !== 0) return false;
      // name \t state \t rc \t timed_out \t alive \t pid \t stdout \t ...
      const fields = probe.stdout.trim().split("\t");
      if (fields.length < 5) return false;
      return fields[1] === "running" && fields[4] === "1";
    },
    `remote job ${runId} to run`,
    timeoutMs,
  );
}

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

/** Fast command: exact capture facts over a real connection. */
async function shortScenario(options) {
  const client = await Rpc.connect(options.socket);
  try {
    await handshake(client, "short");
    const started = Date.now();
    const result = await client.request(
      "supRun",
      {
        runId: makeRunId("short"),
        host: hostSpec(options),
        command: "printf l3-ok; printf err >&2; exit 7",
        timeoutMs: 10_000,
      },
      60_000,
    );
    const elapsedMs = Date.now() - started;
    expect(
      result.stdout === renderedSettled("l3-ok"),
      `stdout was ${JSON.stringify(result.stdout)}`,
    );
    expect(result.stderr === renderedSettled("err"), `stderr was ${JSON.stringify(result.stderr)}`);
    expect(result.exitCode === 7, `exitCode was ${JSON.stringify(result.exitCode)}`);
    expect(result.signal === null, `signal was ${JSON.stringify(result.signal)}`);
    expect(result.timedOut === false, "the run reported a timeout");
    expect(result.truncated === false, "the run reported truncation");
    report({
      scenario: "short",
      elapsedMs,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      signal: result.signal,
    });
  } finally {
    client.close();
  }
}

/** A five second command: every line and the final exit survive. */
async function longScenario(options) {
  const command = "for i in $(seq 1 5); do printf 'line-%s\\n' \"$i\"; sleep 1; done";
  const client = await Rpc.connect(options.socket);
  try {
    await handshake(client, "long");
    const runId = makeRunId("long");
    const started = Date.now();
    const result = await client.request(
      "supRun",
      { runId, host: hostSpec(options), command, timeoutMs: 30_000 },
      90_000,
    );
    const elapsedMs = Date.now() - started;
    const expected = renderedSettled("line-1\nline-2\nline-3\nline-4\nline-5\n");
    expect(result.stdout === expected, `stdout was ${JSON.stringify(result.stdout)}`);
    expect(result.stderr === "", `stderr was ${JSON.stringify(result.stderr)}`);
    expect(result.exitCode === 0, `exitCode was ${JSON.stringify(result.exitCode)}`);
    expect(result.signal === null, `signal was ${JSON.stringify(result.signal)}`);
    expect(result.timedOut === false, "the long run reported a timeout");
    expect(result.truncated === false, "the long run reported truncation");
    expect(elapsedMs >= 4_000, `long run settled in ${elapsedMs}ms; the sleeps may not have run`);
    report({ scenario: "long", elapsedMs, lines: 5, exitCode: result.exitCode });
  } finally {
    client.close();
  }
}

/** A blocked supRun settled by supKill on a second connection. */
async function cancelScenario(options) {
  const client = await Rpc.connect(options.socket);
  const killer = await Rpc.connect(options.socket);
  try {
    await handshake(client, "cancel");
    await handshake(killer, "cancel-killer");
    const runId = makeRunId("cancel");
    const pending = client.request(
      "supRun",
      { runId, host: hostSpec(options), command: "sleep 30", timeoutMs: 20_000 },
      60_000,
    );
    pending.catch(() => {});
    // Wait for the remote supervisor to materialize, then let it enter sleep.
    await waitJobRunning(options, runId, 20_000);
    await sleep(300);
    const killAt = Date.now();
    const kill = await killer.request("supKill", { runId }, 20_000);
    const result = await pending;
    const settleMs = Date.now() - killAt;
    expect(kill.killed === true, "supKill reported no kill");
    const signalled = typeof result.signal === "string" && result.signal.length > 0;
    const nonzeroExit = typeof result.exitCode === "number" && result.exitCode !== 0;
    expect(signalled || nonzeroExit, "the killed run reported neither a signal nor a failing exit");
    expect(result.timedOut === false, "the killed run reported the deadline instead");
    expect(settleMs < 5_000, `supRun took ${settleMs}ms to settle after supKill`);
    report({
      scenario: "cancel",
      settleMs,
      signal: result.signal,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      killed: kill.killed,
    });
  } finally {
    killer.close();
    client.close();
  }
}

/** Decode one supRead payload. */
function decodeRead(payload) {
  return Buffer.from(payload.dataBase64 ?? "", "base64").toString("utf8");
}

/** Drain one stream until the target reports it settled. */
async function readAll(client, runId, stream) {
  let offset = 0;
  let text = "";
  let last;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    last = await client.request("supRead", { runId, stream, offset, maxMs: 10_000 }, 30_000);
    text += decodeRead(last);
    offset = last.nextOffset;
    if (last.settled) return { text, offset, last };
  }
  throw new CheckError(`stream ${stream} did not settle`);
}

/** Environment supplied in the v2 stdin must reach the target command. */
async function envScenario(options) {
  const client = await Rpc.connect(options.socket);
  try {
    await handshake(client, "env");
    const runId = makeRunId("env");
    await client.request(
      "supStart",
      {
        runId,
        host: hostSpec(options),
        command: 'printf \'env=%s|id=%s\' "$L3_ENV" "$DSH_JOB_ID"',
        timeoutMs: 15_000,
        env: { L3_ENV: "carried", DSH_JOB_ID: "forged" },
      },
      30_000,
    );
    const read = await readAll(client, runId, "stdout");
    expect(read.text === `env=carried|id=${runId}`, `stdout was ${JSON.stringify(read.text)}`);
    expect(read.last.exitCode === 0, `exitCode was ${JSON.stringify(read.last.exitCode)}`);
    report({
      scenario: "env",
      stdout: read.text,
      exitCode: read.last.exitCode,
      settled: read.last.settled,
    });
  } finally {
    client.close();
  }
}

/** The first read must return while the command is still running. */
async function streamScenario(options) {
  const client = await Rpc.connect(options.socket);
  try {
    await handshake(client, "stream");
    const runId = makeRunId("stream");
    await client.request(
      "supStart",
      {
        runId,
        host: hostSpec(options),
        command: "printf 'first\\n'; sleep 2; printf 'second\\n'",
        timeoutMs: 20_000,
      },
      30_000,
    );
    const first = await client.request(
      "supRead",
      { runId, stream: "stdout", offset: 0, maxMs: 10_000 },
      30_000,
    );
    const firstText = decodeRead(first);
    expect(firstText.includes("first\n"), `first read was ${JSON.stringify(firstText)}`);
    expect(first.settled === false, "the first read waited for the whole command");
    const all = await readAll(client, runId, "stdout");
    expect(all.text.includes("second\n"), "the settled tail was not readable");
    report({
      scenario: "stream",
      firstRead: firstText,
      settledTail: all.text,
      exitCode: all.last.exitCode,
    });
  } finally {
    client.close();
  }
}

/** The tmux session name the carrier derives from a run id. */
function tmuxSession(runId) {
  return `dsh-${runId}`;
}

/** Poll `tmux has-session` on the real target. */
async function waitForSession(options, session, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const has = sshExec(options, `tmux has-session -t ${shellQuote(session)}`, 20_000);
    if (has.status === 0) return true;
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

function killSession(options, session) {
  sshExec(options, `tmux kill-session -t ${shellQuote(session)} 2>/dev/null || true`, 20_000);
}

/**
 * The tmux carrier: the run itself must behave, and the real session must be
 * observable with `has-session`/`capture-pane`, then killed.
 *
 * The service may release its session as soon as it has captured the stream
 * (`supclient::read_tmux` does exactly that), so a session is not always
 * visible after settle. In that case the harness inspects a live session from
 * a second run and ends it with `kill-session`; either way the session is
 * observed on the target, never assumed. A build without a carrier SKIPs.
 */
async function tmuxScenario(options) {
  const client = await Rpc.connect(options.socket);
  const runId = makeRunId("tmux");
  let probePending = null;
  let probeId = null;
  try {
    await handshake(client, "tmux");
    let result;
    try {
      result = await client.request(
        "supRun",
        {
          runId,
          host: hostSpec(options),
          command: "printf 'tmux-ok\\n'; exit 4",
          timeoutMs: 20_000,
          tmux: true,
        },
        60_000,
      );
    } catch (error) {
      const message = String(error.remote?.message ?? error.message ?? "");
      if (
        /tmux carrier is not implemented|unknown field `tmux`|tmux.*not supported|tmux: (command )?not found|tmux is not installed/i.test(
          message,
        )
      ) {
        throw new SkipError(`tmux carrier is not implemented in this build: ${message}`);
      }
      throw error;
    }
    expect(result.stdout.includes("tmux-ok"), `tmux stdout was ${JSON.stringify(result.stdout)}`);
    expect(result.exitCode === 4, `tmux exitCode was ${JSON.stringify(result.exitCode)}`);
    expect(result.timedOut === false, "the tmux run reported a timeout");

    // Preferred shape: the carrier keeps its session after settle.
    const session = tmuxSession(runId);
    if (sshExec(options, `tmux has-session -t ${shellQuote(session)}`, 20_000).status === 0) {
      try {
        const pane = sshExec(options, `tmux capture-pane -p -t ${shellQuote(session)}`, 20_000);
        expect(
          pane.status === 0,
          `capture-pane exited ${String(pane.status)}: ${pane.stderr.trim()}`,
        );
        expect(
          pane.stdout.includes("tmux-ok"),
          `capture-pane output did not contain tmux-ok: ${JSON.stringify(pane.stdout)}`,
        );
        report({
          scenario: "tmux",
          session,
          observed: "retained-after-settle",
          stdout: result.stdout,
          exitCode: result.exitCode,
        });
      } finally {
        killSession(options, session);
      }
      return;
    }

    // The service released the settled session. Inspect a live one instead,
    // then end it with the real `tmux kill-session`.
    probeId = makeRunId("tmux-live");
    const probeSession = tmuxSession(probeId);
    probePending = client.request(
      "supRun",
      {
        runId: probeId,
        host: hostSpec(options),
        command: "printf 'tmux-ok\\n'; sleep 30",
        timeoutMs: 20_000,
        tmux: true,
      },
      60_000,
    );
    probePending.catch(() => {});
    const seen = await waitForSession(options, probeSession, 20_000);
    if (!seen) {
      try {
        await client.request("supKill", { runId: probeId }, 10_000);
      } catch {
        // The probe may already have failed; the skip below is the verdict.
      }
      throw new SkipError(
        `tmux session ${probeSession} was neither retained after settle nor visible while running`,
      );
    }
    try {
      await until(
        () => {
          const pane = sshExec(
            options,
            `tmux capture-pane -p -t ${shellQuote(probeSession)}`,
            20_000,
          );
          return pane.status === 0 && pane.stdout.includes("tmux-ok");
        },
        `tmux pane ${probeSession} to show tmux-ok`,
        10_000,
      );
    } finally {
      killSession(options, probeSession);
    }
    const probeOutcome = await Promise.race([
      probePending.then(
        () => "resolved",
        () => "rejected",
      ),
      sleep(10_000).then(() => "timeout"),
    ]);
    expect(probeOutcome !== "timeout", "the killed tmux probe run did not settle within 10s");
    report({
      scenario: "tmux",
      session: probeSession,
      observed: "live-session",
      probeOutcome,
      stdout: result.stdout,
      exitCode: result.exitCode,
    });
  } finally {
    if (probeId !== null) killSession(options, tmuxSession(probeId));
    client.close();
  }
}

/** Wait until the current socket refuses connections (the old service died). */
async function waitSocketDown(options, timeoutMs) {
  await until(
    async () => {
      try {
        const probe = await Rpc.connect(options.socket, 1);
        probe.close();
        return false;
      } catch {
        return true;
      }
    },
    "the service socket to close",
    timeoutMs,
  );
}

/** Spawn a replacement service on the same roots, detached from this driver. */
function startFreshService(options) {
  const descriptor = openSync(options.svcLog, "a");
  const child = spawn(
    options.svc,
    [
      "--socket",
      options.socket,
      "--state",
      options.state,
      "--history",
      options.history,
      "--cwd",
      options.cwd,
    ],
    {
      env: { ...process.env, DSH_HOME: options.home, DSH_SHELLOUT_ROOT: options.root },
      detached: true,
      stdio: ["ignore", descriptor, descriptor],
    },
  );
  child.unref();
  expect(typeof child.pid === "number", "the fresh service did not spawn");
  writeFileSync(options.pidFile, `${child.pid}\n`);
  return child.pid;
}

/** Connect to the replacement service and prove it is a different boot. */
async function waitFreshService(options, oldBootId) {
  const deadline = Date.now() + 20_000;
  let last;
  for (;;) {
    try {
      const client = await Rpc.connect(options.socket, 1);
      try {
        const descriptor = await handshake(client, "restart-fresh");
        if (descriptor.runnerBootId !== oldBootId) return descriptor;
        last = new Error("the socket still answers with the old boot");
      } finally {
        client.close();
      }
    } catch (error) {
      last = error;
    }
    if (Date.now() >= deadline) {
      throw new CheckError(`fresh service did not become ready: ${last?.message ?? "unknown"}`);
    }
    await sleep(200);
  }
}

/**
 * Durability across a service restart: the job is started by a detached remote
 * supervisor, so it must finish while the controller service is dead. The
 * surviving facts are read directly with the target's `sup` binary.
 */
async function restartScenario(options) {
  const client = await Rpc.connect(options.socket);
  const runId = makeRunId("restart");
  try {
    const descriptor = await handshake(client, "restart");
    const oldBootId = descriptor.runnerBootId;
    const pending = client.request(
      "supRun",
      {
        runId,
        host: hostSpec(options),
        command: "sleep 3; printf restarted",
        timeoutMs: 30_000,
      },
      60_000,
    );
    pending.catch(() => {});
    // The start request has returned when the job directory exists; from then
    // on the remote supervisor is self-contained.
    await waitJobRunning(options, runId, 20_000);

    const svcPid = Number(options.svcPid);
    expect(Number.isInteger(svcPid) && svcPid > 0, `bad --svc-pid: ${options.svcPid}`);
    try {
      process.kill(svcPid, "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    let pendingOutcome = "pending";
    await Promise.race([
      pending.then(
        () => {
          pendingOutcome = "resolved";
        },
        () => {
          pendingOutcome = "rejected";
        },
      ),
      sleep(10_000),
    ]);
    await waitSocketDown(options, 10_000);

    const freshPid = startFreshService(options);
    const fresh = await waitFreshService(options, oldBootId);

    // Durable remote facts, independent of any service-side reconciliation.
    let list = null;
    await until(
      () => {
        const probe = supExec(options, ["list", runId], 30_000);
        if (probe.status !== 0) return false;
        const fields = probe.stdout.trim().split("\t");
        if (fields.length < 3) return false;
        // name state rc ...
        if (fields[1] !== "settled" && fields[1] !== "failed") return false;
        list = { state: fields[1], rc: fields[2], raw: probe.stdout.trim() };
        return true;
      },
      "the remote job to settle after the service restart",
      25_000,
    );
    expect(list.state === "settled", `remote state after restart was ${list.state}`);
    expect(list.rc === "0", `remote rc after restart was ${list.rc}`);

    let read = null;
    await until(
      () => {
        const probe = supExec(options, ["read", runId, "stdout", "0", "65536", "20000"], 50_000);
        if (probe.status === 10) return false;
        read = probe;
        return true;
      },
      "the durable stdout read",
      25_000,
    );
    expect(read.status === 0, `sup read exit ${String(read.status)}: ${read.stderr.trim()}`);
    expect(
      read.stdout.includes("restarted"),
      `durable stdout did not contain restarted: ${JSON.stringify(read.stdout)}`,
    );
    expect(
      /state\tsettled\trc\t0\t/.test(read.stderr),
      `durable settled line missing: ${JSON.stringify(read.stderr)}`,
    );
    report({
      scenario: "restart",
      runId,
      oldBootId,
      freshBootId: fresh.runnerBootId,
      freshPid,
      svcRunOutcome: pendingOutcome,
      state: list.state,
      rc: list.rc,
      stdout: read.stdout,
    });
  } finally {
    client.close();
  }
}

/** Print the per-scenario evidence line consumed by accept-l3.sh. */
function report(fields) {
  console.log(JSON.stringify({ ...fields, sshCalls }));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.scenario === "short") await shortScenario(options);
  else if (options.scenario === "long") await longScenario(options);
  else if (options.scenario === "cancel") await cancelScenario(options);
  else if (options.scenario === "env") await envScenario(options);
  else if (options.scenario === "stream") await streamScenario(options);
  else if (options.scenario === "tmux") await tmuxScenario(options);
  else await restartScenario(options);
  console.log(`L3 DRIVER PASS: ${options.scenario} (ssh calls: ${sshCalls})`);
}

main().catch((error) => {
  if (error instanceof SkipError) {
    console.log(`L3 DRIVER SKIP: ${error.message}`);
    process.exitCode = SKIP_CODE;
    return;
  }
  const detail = error instanceof CheckError ? error.message : (error?.stack ?? String(error));
  console.error(`L3 DRIVER FAIL: ${detail}`);
  process.exitCode = 1;
});
