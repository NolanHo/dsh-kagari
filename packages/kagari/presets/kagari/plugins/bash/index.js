/**
 * `kagari-bash` — the one command tool.
 *
 * The host's `tool-bash` owns its own deadline and never narrates progress, so
 * a caller could raise the deadline per call and a silent job stayed silent.
 * This tool keeps the same name, parameters, and result shapes (the client's
 * terminal card and `job_output` read them), but owns the producer side: every
 * call registers a job, writes a progress line, and settles with the real exit
 * facts.
 *
 * Foreground budget is fixed at 60s and cannot be raised. The parameter that
 * used to raise it is gone rather than accepted-and-ignored: a call that names
 * a deadline and silently gets another one teaches the wrong model. A command
 * still running at the budget is promoted to the same job it already
 * registered — never killed — and the promoted result carries the output
 * produced so far so `job_output` continues exactly where it stops.
 */

export const name = "kagari-bash";

export const inject = ["tools", "shell", "shellEnv", "jobs", "workingDirectory"];

/** Fixed foreground budget. Deliberately not configurable per call. */
const FOREGROUND_BUDGET_MS = 60_000;
/** Progress line cadence while a job runs. */
const PROGRESS_INTERVAL_MS = 10_000;

/** 中文：结果三态与宿主 `tool-bash` 逐字对齐——客户端终端卡片按 `kind` 选形态。
 * 输出 schema 走 `dsh-tools` 的 JSON Schema 子集，对象必填项用 `required` 数组，
 * 不是参数声明里的逐属性 `required: true`。 */
const BACKGROUND_PROPERTIES = {
  kind: { type: "string", const: "background" },
  jobId: { type: "string" },
  cwd: { type: "string" },
};

const PROMOTED_PROPERTIES = {
  kind: { type: "string", const: "promoted" },
  cwd: { type: "string" },
  jobId: { type: "string" },
  timeoutMs: { type: "number" },
  output: { type: "string" },
};

const COLLECTED = {
  type: "object",
  additionalProperties: false,
  required: ["text", "truncated"],
  properties: {
    text: { type: "string" },
    truncated: { type: "boolean" },
    spillPath: { type: "string" },
  },
};

const FOREGROUND_PROPERTIES = {
  kind: { type: "string", const: "foreground" },
  cwd: { type: "string" },
  exitCode: { oneOf: [{ type: "integer" }, { type: "null" }] },
  signal: { oneOf: [{ type: "string" }, { type: "null" }] },
  timedOut: { type: "boolean" },
  aborted: { type: "boolean" },
  timeoutMs: { type: "number" },
  stdout: COLLECTED,
  stderr: COLLECTED,
};

/** Human byte size for the progress line. */
function bytes(value) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/** Elapsed time as `2m14s` / `41s`. */
function elapsed(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  if (minutes === 0) return `${total}s`;
  return `${minutes}m${String(total % 60).padStart(2, "0")}s`;
}

/**
 * The progress line shown for a running job.
 *
 * 中文：这行是「进程还活着且在产出」的唯一可见事实——它由我们自己按 10 秒打点，
 * 不依赖输出增长，也不依赖宿主的 `updateProgress` 调用方（宿主从不调用）。
 */
function progressLine(startedAt, proc) {
  const out = proc?.observed?.stdout;
  const produced = out === undefined ? 0 : out.readFrom(0).nextOffset;
  const pid = proc?.pid === undefined ? "" : ` · pid ${proc.pid}`;
  return `running ${elapsed(Date.now() - startedAt)} · ${bytes(produced)}${pid}`;
}

/** Concatenate queued ring chunks for a partial result. */
function deltaText(chunks) {
  let text = "";
  for (const chunk of chunks ?? []) {
    if (typeof chunk?.text === "string") text += chunk.text;
    else if (typeof chunk === "string") text += chunk;
  }
  return text;
}

/**
 * Resolve `workdir` against the session workspace.
 *
 * 中文：与宿主一致——相对路径按会话工作目录解析，省略则继承会话工作目录。
 */
function resolveWorkdir(workdir, sessionCwd) {
  if (typeof workdir !== "string" || workdir === "") return sessionCwd;
  if (workdir.startsWith("/") || sessionCwd === undefined) return workdir;
  return `${sessionCwd.replace(/\/$/, "")}/${workdir}`;
}

/** One-line label for the job roster. */
function labelOf(args) {
  const description = typeof args?.description === "string" ? args.description.trim() : "";
  if (description !== "") return description.slice(0, 80);
  const command =
    typeof args?.command === "string" ? args.command.replace(/\s+/g, " ").trim() : "command";
  return command.slice(0, 80);
}

export function apply(ctx) {
  ctx.tools.register({
    name: "bash",
    description:
      // 中文：工具说明压缩到三句——跑什么、60 秒硬预算、长跑怎么办。被转后台（promoted）
      // 是调用方的失误，必须立刻收割或杀；不需要再解释参数面（已经没有任何超时参数）。
      // 需要跨会话/目标机存活时改用 shell 工具。
      "Run one shell command. The foreground budget is 60 seconds and cannot be raised: " +
      "anything longer must pass `run_in_background: true` up front and returns a job id " +
      "immediately (`job_output` to read, `job_kill` to stop; the job reports its own progress). " +
      'A command still running at the budget is kept as that same job and returns `kind: "promoted"` ' +
      "with the output so far — collect or kill it at once. " +
      "Use the `shell` tool when the command must run on a configured host or outlive this session. " +
      "Never wrap commands in `timeout`: it competes with the budget and a pipe hides its exit code.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        command: { type: "string", required: true, description: "The shell command to run." },
        description: {
          type: "string",
          required: true,
          description: "A short (5-10 word) description of what this command does, for display.",
        },
        workdir: {
          type: "string",
          description:
            "Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.",
        },
        run_in_background: {
          type: "boolean",
          description: "Run in the background and return a job id immediately. No timeout applies.",
        },
      },
    },
    output: {
      schema: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["kind", "jobId", "cwd"],
            properties: BACKGROUND_PROPERTIES,
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["kind", "cwd", "jobId", "timeoutMs", "output"],
            properties: PROMOTED_PROPERTIES,
          },
          {
            type: "object",
            additionalProperties: false,
            required: [
              "kind",
              "cwd",
              "exitCode",
              "signal",
              "timedOut",
              "aborted",
              "timeoutMs",
              "stdout",
              "stderr",
            ],
            properties: FOREGROUND_PROPERTIES,
          },
        ],
      },
      render: (_args, value) => [
        {
          type: "text",
          text:
            value.kind === "background"
              ? `started background job ${value.jobId}`
              : value.kind === "promoted"
                ? `${value.output}${
                    value.output.endsWith("\n") || value.output === "" ? "" : "\n"
                  }[still running after ${value.timeoutMs}ms; kept as job ${value.jobId}]`
                : value.kind === "foreground"
                  ? renderForeground(value)
                  : `finished ${String(value.kind)}`,
        },
      ],
      presentationMeta: (_args, value) => ({ cwd: value.cwd }),
    },
    async execute(args, exec) {
      if (typeof args?.command !== "string" || args.command.trim() === "") {
        throw new Error('bash: "command" must be a non-empty string');
      }
      const sessionCwd =
        exec.agent === undefined
          ? undefined
          : await ctx.workingDirectory.ensure(exec.agent, exec.signal);
      const workdir = resolveWorkdir(args.workdir, sessionCwd);
      const owner = exec.agent?.id;
      const controller = new AbortController();
      const dshEnv = ctx.shellEnv.collect(exec);
      const startedAt = Date.now();

      // Resolve before registering so the spec's absolute workdir is known even
      // when the process never starts (preparation timeout).
      const spec = ctx.shell.resolve({
        command: args.command,
        ...(workdir === undefined ? {} : { workdir }),
        dshEnv,
        timeoutMs: FOREGROUND_BUDGET_MS,
        onExpiry: "none",
        signal: controller.signal,
      });

      let proc;
      let tick;
      const jobId = ctx.jobs.start({
        kind: "bash",
        label: labelOf(args),
        ...(owner === undefined ? {} : { owner }),
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        output: [
          {
            channel: "stdout",
            read: (from) =>
              proc === undefined
                ? { text: "", nextOffset: from, lossy: false }
                : proc.observed.stdout.readFrom(from),
          },
          {
            channel: "stderr",
            read: (from) =>
              proc === undefined
                ? { text: "", nextOffset: from, lossy: false }
                : proc.observed.stderr.readFrom(from),
          },
        ],
        run: (job) => {
          const done = (async () => {
            try {
              proc = await ctx.shell.execute(spec);
              tick = setInterval(
                () => job.updateProgress(progressLine(startedAt, proc)),
                PROGRESS_INTERVAL_MS,
              );
              await proc.done;
              return proc.status === "killed"
                ? { status: "killed", detail: `signal ${proc.signal ?? "unknown"}` }
                : {
                    status: "completed",
                    detail:
                      proc.exitCode === null ? "signal terminated" : `exit code: ${proc.exitCode}`,
                  };
            } catch (error) {
              return {
                status: "failed",
                detail: error instanceof Error ? error.message : String(error),
              };
            } finally {
              if (tick !== undefined) clearInterval(tick);
            }
          })();
          return {
            cancel: () => {
              controller.abort();
              proc?.kill();
            },
            done,
          };
        },
      });

      if (args.run_in_background === true) {
        return { kind: "background", jobId, cwd: spec.workdir };
      }

      let view;
      try {
        view = await ctx.jobs.wait(jobId, FOREGROUND_BUDGET_MS, owner, exec.signal);
      } catch {
        controller.abort();
        proc?.kill();
        throw new Error("bash: the call was aborted; the command was stopped");
      }

      if (view.status === "running" || view.status === "stopping") {
        if (proc === undefined) {
          // Preparation never finished: nothing runs, so the budget is a
          // deadline on preparation rather than a promotion.
          controller.abort();
          const stopped = await ctx.jobs.wait(jobId, 1_000, owner).catch(() => undefined);
          void stopped;
          return {
            kind: "foreground",
            cwd: spec.workdir,
            exitCode: null,
            signal: null,
            timedOut: true,
            aborted: false,
            timeoutMs: FOREGROUND_BUDGET_MS,
            stdout: { text: "", truncated: false },
            stderr: { text: "", truncated: false },
          };
        }
        const read = ctx.jobs.read(jobId, owner);
        return {
          kind: "promoted",
          cwd: spec.workdir,
          jobId,
          timeoutMs: FOREGROUND_BUDGET_MS,
          output: deltaText(read.chunks),
        };
      }

      // Settled while the call waited: the model never saw the id, so the
      // record leaves the registry with this result.
      ctx.jobs.remove(jobId, owner);
      const result = await proc.result();
      return {
        kind: "foreground",
        cwd: spec.workdir,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        aborted: result.aborted,
        timeoutMs: result.timeoutMs,
        stdout: collected(result.stdout),
        stderr: collected(result.stderr),
      };
    },
  });
}

/** Strip a collected stream to the model-facing shape. */
function collected(stream) {
  return {
    text: stream?.text ?? "",
    truncated: stream?.truncated === true,
    ...(stream?.spillPath === undefined ? {} : { spillPath: stream.spillPath }),
  };
}

/** Foreground text: stdout, then a marked stderr section, then the exit fact. */
function renderForeground(value) {
  const parts = [];
  if (value.stdout.text !== "") parts.push(value.stdout.text.replace(/\n$/, ""));
  if (value.stderr.text !== "") parts.push(`[stderr]\n${value.stderr.text.replace(/\n$/, "")}`);
  if (value.stdout.truncated) parts.push("[stdout truncated; full stream in the spill file]");
  if (value.signal !== null) parts.push(`[signal: ${value.signal}]`);
  else if (value.aborted) parts.push("[aborted]");
  else if (value.timedOut) parts.push(`[timed out after ${value.timeoutMs}ms]`);
  else if (value.exitCode !== null && value.exitCode !== 0)
    parts.push(`[exit code: ${value.exitCode}]`);
  return parts.length === 0 ? "(no output)" : parts.join("\n");
}
