/**
 * `kagari-interactive` — a job you can talk to.
 *
 * `bash` and `script` take their stdin once, at spawn: the host's `ShellExecSpec`
 * carries a single `stdin` string and the returned process handle has no writable
 * stream. Codex's `write_stdin` and omp's `ps send` both assume a handle they can
 * write to, which is why neither has an equivalent here yet.
 *
 * Two carriers provide the same capability, preferred in this order:
 *
 * 1. **`sup` (shellout)** — `sup start --pty` runs the command on a real
 *    terminal owned by the run's supervisor on the target host. That is what
 *    makes Ctrl-C, line editing and `ssh` work, and because the supervisor
 *    lives on the target, the session survives a DSH restart: `write` only
 *    needs the run's name.
 * 2. **`ctx.subprocess` (local fallback)** — when the shellout service is not
 *    mounted, a local child with a piped stdin. No tty, so no echo, no signal
 *    characters, and it dies with this process.
 *
 * `job_spawn` picks the carrier, registers the work as an ordinary job (so the
 * host `job_output` / `job_kill` keep working unchanged), and keeps what the
 * carrier needs to accept input. `job_input` writes through that carrier.
 */

import { forgetRun, rememberRun, runOf } from "../lib/pty-runs.js";

export const name = "kagari-interactive";

export const inject = ["jobs", "subprocess", "tools", "workingDirectory", "kagariAdmission"];

/** Bytes kept per stream before the ring spills. */
const RING_BYTES = 1_000_000;
/** Terminate grace before the provider escalates. */
const GRACE_MS = 5_000;
/** `bash -lc` is the same shell a `bash` call gets, so quoting behaves alike. */
const SHELL = "/bin/bash";

/**
 * Refuse a command the admission policy calls forbidden.
 *
 * `held` verdicts are allowed through on purpose: entering an interactive
 * session is the explicit request, and the held policy exists to make the model
 * ask for one.
 * @param ctx - preset context.
 * @param command - the command about to be spawned.
 * @returns {void}
 */
function assertAdmissible(ctx, command) {
  const admission = ctx.kagariAdmission;
  if (admission === undefined || typeof admission.judge !== "function") return;
  const verdict = admission.judge(command);
  if (verdict === undefined || verdict.policy !== "forbidden") return;
  const error = new Error(`job_spawn: forbidden command (${verdict.reason})`);
  error.code = "KAGARI_FORBIDDEN";
  throw error;
}

/**
 * Start one interactive run through the shellout supervisor.
 *
 * The job's readers pull increments from `readRun`, and the run id is kept so
 * `job_input` can write to it — including after a restart, where the adopted
 * job only knows the run's name.
 * @param ctx - preset context.
 * @param exec - tool execution context.
 * @param options - command, cwd, label, the host service, optional host alias, and instance runCache.
 * @returns the spawn result.
 */
async function spawnOnRun(ctx, exec, options) {
  const { command, cwd, label, hosts, host, runCache, ownedJobIds } = options;
  const started = await hosts.startOn(
    host,
    { command, cwd, timeoutMs: 0, pty: true },
    { owner: exec.agent.id },
  );
  const runId = started.runId;
  let registeredJobId;
  const jobId = ctx.jobs.start({
    kind: "interactive",
    label,
    owner: exec.agent.id,
    toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
    output: [
      {
        channel: "stdout",
        read: (from) => readRunChunk(runCache, hosts, runId, "stdout", from),
      },
      {
        channel: "stderr",
        read: (from) => readRunChunk(runCache, hosts, runId, "stderr", from),
      },
    ],
    run: (job) => {
      registeredJobId = job.id;
      return {
        cancel: () => {
          if (registeredJobId !== undefined) forgetRun(registeredJobId, ctx.jobs);
          runCache.delete(`${runId}:stdout`);
          runCache.delete(`${runId}:stderr`);
          void hosts.killRun(runId);
        },
        done: waitForRun(runCache, hosts, runId).finally(() => {
          if (registeredJobId !== undefined) forgetRun(registeredJobId, ctx.jobs);
        }),
      };
    },
  });
  registeredJobId ??= jobId;
  rememberRun(jobId, runId, host, ctx.jobs);
  ownedJobIds.set(jobId, runId);
  return { jobId, cwd, label };
}

/**
 * One blocking read from a run, for a job's output reader.
 *
 * Readers are synchronous in the job contract, so the increment is served from
 * a cache that `waitForRun` keeps warm; `readRun` itself is async.
 * @param runCache - per-instance cache map.
 * @param hosts - shellout host service.
 * @param runId - run to read.
 * @param stream - stdout or stderr.
 * @param from - character offset in the logical stream.
 * @returns the increment.
 */
function readRunChunk(runCache, hosts, runId, stream, from) {
  const cached = runCache.get(`${runId}:${stream}`);
  if (cached === undefined) {
    void refreshRun(runCache, hosts, runId, stream);
    return { text: "", nextOffset: from, lossy: false };
  }
  const endOffset = cached.baseCharOffset + cached.text.length;
  const lossy = from < cached.baseCharOffset;
  const startIndex = Math.max(0, from - cached.baseCharOffset);
  const text = cached.text.slice(startIndex);
  return { text, nextOffset: endOffset, lossy };
}

/**
 * Pull the next increment into the cache using the real UTF-8 byte offset.
 * @param runCache - per-instance cache map.
 * @param hosts - shellout host service.
 * @param runId - run to read.
 * @param stream - stdout or stderr.
 * @returns nothing; the cache is the result.
 */
async function refreshRun(runCache, hosts, runId, stream) {
  const key = `${runId}:${stream}`;
  const existing = runCache.get(key) ?? {
    text: "",
    byteOffset: 0,
    baseCharOffset: 0,
    decoder: new TextDecoder(),
  };
  try {
    const reply = await hosts.readRun({
      runId,
      stream,
      offset: existing.byteOffset,
      maxMs: 0,
    });
    const bytes = Buffer.from(reply.dataBase64 ?? "", "base64");
    const decoded =
      existing.decoder.decode(bytes, { stream: reply.settled !== true }) +
      (reply.settled === true ? existing.decoder.decode() : "");
    const nextByteOffset =
      typeof reply.nextOffset === "number" ? reply.nextOffset : existing.byteOffset + bytes.length;
    let nextText = existing.text + decoded;
    let baseCharOffset = existing.baseCharOffset;
    if (nextText.length > RING_BYTES) {
      const dropped = nextText.length - RING_BYTES;
      nextText = nextText.slice(dropped);
      baseCharOffset += dropped;
    }
    if (decoded !== "" || nextByteOffset !== existing.byteOffset || !runCache.has(key)) {
      runCache.set(key, {
        text: nextText,
        byteOffset: nextByteOffset,
        baseCharOffset,
        decoder: existing.decoder,
      });
    }
  } catch {
    // A run that is gone has nothing to add; settlement ends the reader.
  }
}

/**
 * Resolve when the run settles, keeping its output cache warm meanwhile.
 * @param runCache - per-instance cache map.
 * @param hosts - shellout host service.
 * @param runId - run to watch.
 * @returns the job outcome.
 */
async function waitForRun(runCache, hosts, runId) {
  for (;;) {
    await Promise.all([
      refreshRun(runCache, hosts, runId, "stdout"),
      refreshRun(runCache, hosts, runId, "stderr"),
    ]);
    const rows = await hosts.listRuns({ state: "all" });
    const row = rows.find((candidate) => candidate.id === runId);
    if (row === undefined || (row.state !== "running" && row.state !== "starting")) {
      return {
        status: row?.state === "exited" || row?.exitCode === 0 ? "completed" : "failed",
        detail: row === undefined ? "run is gone" : `exit code: ${String(row.exitCode)}`,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export function apply(ctx) {
  /** jobId -> live handle for local interactive jobs in this plugin instance. */
  const handles = new Map();
  /** runId:stream -> bounded decoded text + byte offset for this plugin instance. */
  const runCache = new Map();
  /** jobId -> runId owned by this plugin instance, for teardown cleanup. */
  const ownedJobIds = new Map();

  if (typeof ctx.jobs?.events?.subscribe === "function") {
    ctx.effect(
      () =>
        ctx.jobs.events.subscribe({ owners: "scope" }, (event) => {
          if (event.type !== "removed") return;
          const jobId = event.job?.id;
          if (typeof jobId !== "string") return;
          handles.delete(jobId);
          forgetRun(jobId, ctx.jobs);
          const runId = ownedJobIds.get(jobId);
          if (runId !== undefined) {
            ownedJobIds.delete(jobId);
            runCache.delete(`${runId}:stdout`);
            runCache.delete(`${runId}:stderr`);
          }
        }),
      "kagari-interactive.job-cleanup",
    );
  }

  ctx.effect(
    () => () => {
      for (const handle of handles.values()) {
        try {
          handle.terminate();
        } catch {
          // A handle that already exited needs no teardown.
        }
      }
      handles.clear();
      for (const [jobId, runId] of ownedJobIds) {
        forgetRun(jobId, ctx.jobs);
        runCache.delete(`${runId}:stdout`);
        runCache.delete(`${runId}:stderr`);
      }
      ownedJobIds.clear();
      runCache.clear();
    },
    "kagari-interactive.handles",
  );

  ctx.tools.register({
    name: "job_spawn",
    // 中文：起一个可以持续写入 stdin 的进程。它与 bash 的区别只有一个——不打字就活着，
    // 所以没有前台预算、不会被 promoted；输出仍然通过 job_output 读、job_kill 杀。
    description:
      "Start a command with its stdin held open, registered as a background job you can write to with `job_input`. Use it for programs that must stay alive across calls (a REPL, an ssh session, a long-running service with a prompt). `job_output` reads its output and `job_kill` stops it. A plain one-shot command belongs in `bash`.",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Shell command to run; it is started as `bash -lc <command>`.",
        },
        workdir: {
          type: "string",
          description: "Working directory. Defaults to the session workspace.",
        },
        description: {
          type: "string",
          description: "Short label for the job.",
        },
      },
      required: ["command"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["jobId", "cwd"],
        properties: {
          jobId: { type: "string" },
          cwd: { type: "string" },
          label: { type: "string" },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: `started interactive job ${value.jobId} in ${value.cwd}\njob_input to type, job_output to read, job_kill to stop`,
        },
      ],
      presentationMeta: (_args, value) => ({ jobId: value.jobId }),
    },
    presentCall(args) {
      return { card: "terminal", title: `Spawn ${args?.description ?? "interactive job"}` };
    },
    presentResult(_args, result) {
      const text = (result.content ?? []).map((block) => block.text ?? "").join("");
      return { card: "generic", title: "Interactive job", content: [{ type: "text", text }] };
    },
    async execute(args, exec) {
      const command = typeof args.command === "string" ? args.command : "";
      if (command.trim() === "") throw new Error('job_spawn: "command" must be a non-empty string');
      if (exec.agent === undefined) throw new Error("job_spawn requires a calling agent");
      assertAdmissible(ctx, command);
      const sessionCwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
      const cwd =
        typeof args.workdir === "string" && args.workdir !== "" ? args.workdir : sessionCwd;
      const label =
        typeof args.description === "string" && args.description !== ""
          ? args.description
          : command.split("\n")[0].slice(0, 60);
      // Optional carrier: a composition without dsh-shellout keeps the local child.
      const hosts = ctx.get("shelloutHosts");
      const remote = typeof args.host === "string" && args.host !== "";
      if (remote && hosts === undefined) {
        throw new Error(
          `job_spawn: host ${args.host} needs the shellout host service (mount dsh-shellout)`,
        );
      }
      // A pty run is the better carrier when the caller names a host: the
      // supervisor owns the terminal on that target, so the session survives a
      // DSH restart and `ssh` gets a tty. Without a host alias there is no
      // entry to resolve, so the local subprocess carries the job.
      if (remote) {
        return await spawnOnRun(ctx, exec, {
          command,
          cwd,
          label,
          hosts,
          host: args.host,
          runCache,
          ownedJobIds,
        });
      }

      let started;
      const jobId = ctx.jobs.start({
        kind: "interactive",
        label,
        owner: exec.agent.id,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        output: [
          {
            channel: "stdout",
            read: (from) =>
              started === undefined
                ? { text: "", nextOffset: from, lossy: false }
                : started.handle.collected.stdout.readFrom(from),
          },
          {
            channel: "stderr",
            read: (from) =>
              started === undefined
                ? { text: "", nextOffset: from, lossy: false }
                : started.handle.collected.stderr.readFrom(from),
          },
        ],
        run: (job) => {
          // `spawn` publishes a live handle synchronously, which is why the
          // reader above can assume it exists once `run` has been entered.
          const handle = ctx.subprocess.spawn({
            argv: [SHELL, "-lc", command],
            cwd,
            env: process.env,
            graceMs: GRACE_MS,
            stdio: {
              stdin: "pipe",
              stdout: { maxBytes: RING_BYTES, spill: { maxBytes: RING_BYTES * 8 } },
              stderr: { maxBytes: RING_BYTES, spill: { maxBytes: RING_BYTES * 8 } },
            },
          });
          started = { handle };
          if (handle.stdin !== undefined) handles.set(job.id, handle);
          return {
            cancel: () => handle.terminate(),
            done: handle.done.then((outcome) => ({
              status: outcome.exitCode === 0 ? "completed" : "failed",
              detail:
                outcome.exitCode === null ? "terminated" : `exit code: ${String(outcome.exitCode)}`,
            })),
          };
        },
      });

      return { jobId, cwd, label };
    },
  });

  ctx.tools.register({
    name: "job_input",
    // 中文：往 job 的 stdin 写字。close 表示送 EOF（等同 Ctrl-D）；要发控制字符
    // 就直接写在 text 里（例如 "\u0003" 是 Ctrl-C）。
    description:
      "Write to a running `job_spawn` job's stdin. Pass `close: true` to send EOF (Ctrl-D) after the text; control characters can be included in `text` (\\u0003 is Ctrl-C). A job started by `bash` or `script` took its stdin at spawn and cannot accept input.",
    parameters: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job id returned by `job_spawn`." },
        text: {
          type: "string",
          description: "Text to write. A newline is added unless it ends with one.",
        },
        close: { type: "boolean", description: "Close stdin after writing, sending EOF." },
      },
      required: ["job_id"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["jobId", "written", "closed"],
        properties: {
          jobId: { type: "string" },
          written: { type: "number" },
          closed: { type: "boolean" },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: `${value.written} chars written to ${value.jobId}${value.closed ? ", stdin closed" : ""}`,
        },
      ],
      presentationMeta: (_args, value) => ({ jobId: value.jobId }),
    },
    presentCall(args) {
      return {
        card: "terminal",
        title: `Type into ${typeof args?.job_id === "string" ? args.job_id : "job"}`,
        content: [{ type: "text", text: String(args?.text ?? "") }],
      };
    },
    presentResult(_args, result) {
      const text = (result.content ?? []).map((block) => block.text ?? "").join("");
      return { card: "generic", title: "Input", content: [{ type: "text", text }] };
    },
    async execute(args, _exec) {
      const jobId = typeof args.job_id === "string" ? args.job_id : "";
      if (jobId === "") throw new Error('job_input: "job_id" must be a non-empty string');
      const handle = handles.get(jobId);
      if (handle === undefined || handle.stdin === undefined) {
        // Not a local child: the job may be a shellout run, including one this
        // session adopted after a restart, where the job id *is* the run name.
        const hosts = ctx.get("shelloutHosts");
        if (hosts !== undefined) {
          const runId = runOf(jobId, ctx.jobs)?.runId ?? jobId;
          const text = typeof args.text === "string" ? args.text : "";
          // A terminal reads lines; Ctrl-D is the EOF a pty understands, so
          // `close` becomes a keystroke instead of a stream shutdown.
          const payload = String(args.close) === "true" ? `${text}\u0004` : text;
          const dataBase64 = Buffer.from(payload, "utf8").toString("base64");
          const written = await hosts.writeRun({ runId, dataBase64 });
          if (String(args.close) === "true") forgetRun(jobId, ctx.jobs);
          return { jobId, written, closed: String(args.close) === "true" };
        }
        throw new Error(`job_input: ${jobId} is not an interactive job (no stdin to write)`);
      }
      // A terminal program reads lines; a write without a newline just sits in
      // the pipe buffer and looks like nothing happened.
      const text = typeof args.text === "string" ? args.text : "";
      const payload = text === "" || text.endsWith("\n") ? text : `${text}\n`;
      if (payload !== "") handle.stdin.write(payload);
      let closed = false;
      if (args.close === true) {
        handle.stdin.end();
        closed = true;
      }
      if (closed || handle.done === undefined) handles.delete(jobId);
      return { jobId, written: payload.length, closed };
    },
  });
}
