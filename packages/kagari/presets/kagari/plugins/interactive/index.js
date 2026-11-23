/**
 * `kagari-interactive` — a job you can talk to.
 *
 * `bash` and `script` take their stdin once, at spawn: the host's `ShellExecSpec`
 * carries a single `stdin` string and the returned process handle has no writable
 * stream. Codex's `write_stdin` and omp's `ps send` both assume a handle they can
 * write to, which is why neither has an equivalent here yet.
 *
 * The host does expose that handle one layer down: `ctx.subprocess.spawn` returns
 * a live `SubprocessHandle` whose `stdin` is a `Writable` when the caller asks for
 * `stdio.stdin: 'pipe'`, alongside offset-based, non-consuming output readers. So
 * the capability is a plugin, not a host change:
 *
 * - `job_spawn` starts a command with piped stdin, registers it as an ordinary
 *   job (so the host `job_output` / `job_kill` keep working unchanged), and keeps
 *   the handle;
 * - `job_input` writes to that stdin, and closes it on request.
 *
 * Both tools are deliberately separate from `bash`: an interactive process has no
 * foreground budget and no promotion, because the reason to start one is that it
 * stays alive across many calls.
 */

export const name = "kagari-interactive";

export const inject = ["jobs", "subprocess"];

/** Bytes kept per stream before the ring spills. */
const RING_BYTES = 1_000_000;
/** Terminate grace before the provider escalates. */
const GRACE_MS = 5_000;
/** `bash -lc` is the same shell a `bash` call gets, so quoting behaves alike. */
const SHELL = "/bin/bash";

/** jobId -> live handle for jobs that accept input. */
const handles = new Map();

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

export function apply(ctx) {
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
    async execute(args, exec) {
      const jobId = typeof args.job_id === "string" ? args.job_id : "";
      if (jobId === "") throw new Error('job_input: "job_id" must be a non-empty string');
      const handle = handles.get(jobId);
      if (handle === undefined || handle.stdin === undefined) {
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
