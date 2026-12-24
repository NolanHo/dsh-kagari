/**
 * `kagari-bash` — the single unified command and script execution tool.
 *
 * 中文说明：把原本分裂的 `bash`、`shell`（远端）、`script`（python/node）收敛成
 * 唯一入口 `bash`：
 * - 三种互斥输入：`command`（shell 命令）、`code` + `language`（python/node 内联
 *   脚本，本机落 `<DSH_HOME>/scratch/<session>/<call>.{py,mjs}` 并按小时 GC，使用
 *   可配置的预装解释器）、`script`（本地单脚本，远端调用自动上传）+ 可选 `args`；
 * - 可选 `host`（已配置或 `~/.ssh/config` 别名）与 `tmux: true`，委托 `shelloutHosts`
 *   的 per-command supervisor 执行，支持跨连接/跨重启存活；
 * - 所有模式共享同一套 60 秒固定前景预算（不可按次抬高）：超时不杀进程，而是原地
 *   promoted 成已登记的后台 job；长任务提前传 `run_in_background: true`。
 * @module plugins/bash
 */

import type { KagariContext } from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";
import {
  type JobRunOutcome,
  type JobViewLike,
  type RawCollectedStreamLike,
  requireService,
  type SandboxPolicyServiceLike,
  type ShellProcessLike,
} from "../lib/host-services.ts";
import {
  type BashPluginConfig as InterpreterBashPluginConfig,
  buildInterpreterCommand,
  type PythonReplConfig,
  quote,
  resolveInterpreter,
  type ScriptLanguage,
} from "./interpreters.ts";
import { PythonReplManager } from "./python-repl.ts";
import { type FsServiceLike, materializeScratch, resolveWorkdir, scratchRoot } from "./scratch.ts";
import { closeScratchLedgers, collectScratch } from "./scratch-ledger.ts";
import {
  type BashArgs,
  type BashForegroundResult,
  type BashResult,
  bytes,
  type CollectedStream,
  deltaText,
  elapsed,
  executeViaShellout,
  FOREGROUND_BUDGET_MS,
  labelOf,
} from "./shellout.ts";

export interface BashPluginConfig extends InterpreterBashPluginConfig {
  /** Omit volatile wall-clock elapsed time and process PIDs from progress output. */
  readonly deterministicOutput?: boolean;
}

export {
  PythonReplManager,
  resolveInterpreter,
  type PythonReplConfig,
  type ScriptLanguage,
};

export const name = "kagari-bash";

export const inject = ["tools", "shell", "shellEnv", "jobs", "workingDirectory"];

/** Progress line cadence while a job runs. */
const PROGRESS_INTERVAL_MS = 10_000;

/** 中文：结果三态与宿主 `tool-bash` 逐字对齐——客户端终端卡片按 `kind` 选形态。
 * 输出 schema 走 `dsh-tools` 的 JSON Schema 子集，对象必填项用 `required` 数组，
 * 不是参数声明里的逐属性 `required: true`。 */
const BACKGROUND_PROPERTIES = {
  kind: { type: "string", const: "background" },
  jobId: { type: "string" },
  cwd: { type: "string" },
  host: { type: "string" },
  path: { type: "string" },
};

const PROMOTED_PROPERTIES = {
  kind: { type: "string", const: "promoted" },
  cwd: { type: "string" },
  jobId: { type: "string" },
  timeoutMs: { type: "number" },
  output: { type: "string" },
  host: { type: "string" },
  path: { type: "string" },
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
  host: { type: "string" },
  path: { type: "string" },
};

/**
 * The progress line shown for a running local job.
 *
 * 中文：这行是「进程还活着且在产出」的唯一可见事实——它由我们自己按 10 秒打点，
 * 不依赖输出增长，也不依赖宿主的 `updateProgress` 调用方（宿主从不调用）。
 */
function progressLine(
  startedAt: number,
  proc: ShellProcessLike | undefined,
  deterministicOutput = false,
): string {
  const out = proc?.observed?.stdout;
  const produced = out === undefined ? 0 : out.readFrom(0).nextOffset;
  if (deterministicOutput) {
    return `running · ${bytes(produced)}`;
  }
  const pid = proc?.pid === undefined ? "" : ` · pid ${proc.pid}`;
  return `running ${elapsed(Date.now() - startedAt)} · ${bytes(produced)}${pid}`;
}

/** Normalize empty sibling source fields and validate the mutually exclusive source parameters. */
function validateSource(rawArgs: BashArgs): BashArgs {
  const sourceKeys = ["command", "code", "script"] as const;
  const provided = sourceKeys.filter((key) => rawArgs?.[key] !== undefined);
  const nonEmpty = sourceKeys.filter((key) => {
    const value = rawArgs?.[key];
    return typeof value === "string" && value.trim() !== "";
  });
  const invalidNonStrings = sourceKeys.filter((key) => {
    const value = rawArgs?.[key];
    return value !== undefined && value !== null && typeof value !== "string";
  });

  let args = rawArgs;
  if (nonEmpty.length === 1 && invalidNonStrings.length === 0 && provided.length > 1) {
    const normalized: Record<string, unknown> = { ...rawArgs };
    for (const key of sourceKeys) {
      if (key !== nonEmpty[0]) delete normalized[key];
    }
    args = normalized as BashArgs;
  }

  const present = sourceKeys.filter((key) => args?.[key] !== undefined);
  if (present.length !== 1) {
    throw new Error('bash: provide exactly one of "command", "code", or "script"');
  }
  if (
    args.command !== undefined &&
    (typeof args.command !== "string" || args.command.trim() === "")
  ) {
    throw new Error('bash: "command" must be a non-empty string');
  }
  if (args.code !== undefined) {
    if (typeof args.code !== "string" || args.code.trim() === "") {
      throw new Error('bash: "code" must be a non-empty string');
    }
    if (args.language !== "python" && args.language !== "node") {
      throw new Error('bash: "code" requires "language" set to "python" or "node"');
    }
  }
  if (args.script !== undefined && (typeof args.script !== "string" || args.script.trim() === "")) {
    throw new Error('bash: "script" must be a non-empty string');
  }
  if (args.language !== undefined && args.language !== "python" && args.language !== "node") {
    throw new Error('bash: "language" must be "python" or "node"');
  }
  if (args.args !== undefined) {
    if (args.command !== undefined) {
      throw new Error('bash: "args" requires "script" or "code", not "command"');
    }
    if (!Array.isArray(args.args) || !args.args.every((item) => typeof item === "string")) {
      throw new Error('bash: "args" must be an array of strings');
    }
  }
  if (args.stateful === true) {
    if (args.code === undefined || args.language !== "python") {
      throw new Error('bash: "stateful: true" requires "code" with "language: "python""');
    }
    if (typeof args.host === "string" && args.host !== "") {
      throw new Error(
        'bash: "stateful: true" is only supported locally (cannot combine with "host")',
      );
    }
    if (args.tmux === true) {
      throw new Error('bash: "stateful: true" cannot be combined with "tmux: true"');
    }
    if (args.run_in_background === true) {
      throw new Error('bash: "stateful: true" cannot be combined with "run_in_background: true"');
    }
  } else if (args.reset === true) {
    throw new Error('bash: "reset: true" requires "stateful: true"');
  }
  return args;
}

/** Strip a collected stream to the model-facing shape. */
function collected(stream: RawCollectedStreamLike | undefined): CollectedStream {
  return {
    text: stream?.text ?? "",
    truncated: stream?.truncated === true,
    ...(stream?.spillPath === undefined ? {} : { spillPath: stream.spillPath }),
  };
}

/** True when `sandboxPolicy.resolve()` returned an active confining policy. */
function isConfiningSandboxPolicy(policy: unknown): boolean {
  if (policy === undefined || policy === null) return false;
  if (
    typeof policy === "object" &&
    (policy as { readonly mode?: unknown }).mode === "danger-full-access"
  ) {
    return false;
  }
  return true;
}

/** Foreground text: optional host header, stdout, stderr, then the exit fact. */
function renderForeground(value: BashForegroundResult): string {
  const parts: string[] = [];
  if (typeof value.host === "string" && value.host !== "") parts.push(`host: ${value.host}`);
  if (value.stdout.text !== "") parts.push(value.stdout.text.replace(/\n$/, ""));
  if (value.stderr.text !== "") parts.push(`[stderr]\n${value.stderr.text.replace(/\n$/, "")}`);
  if (value.stdout.truncated) {
    parts.push(
      typeof value.stdout.spillPath === "string" && value.stdout.spillPath !== ""
        ? `[stdout truncated; full output: ${value.stdout.spillPath}]`
        : "[stdout truncated]",
    );
  }
  if (value.stderr.truncated) {
    parts.push(
      typeof value.stderr.spillPath === "string" && value.stderr.spillPath !== ""
        ? `[stderr truncated; full output: ${value.stderr.spillPath}]`
        : "[stderr truncated]",
    );
  }
  if (value.signal !== null) parts.push(`[signal: ${value.signal}]`);
  else if (value.aborted) parts.push("[aborted]");
  else if (value.timedOut) parts.push(`[timed out after ${value.timeoutMs}ms]`);
  else if (value.exitCode !== null && value.exitCode !== 0) {
    parts.push(`[exit code: ${value.exitCode}]`);
  }
  return parts.length === 0 ? "(no output)" : parts.join("\n");
}

export function apply(ctx: KagariContext, config: BashPluginConfig = {}): void {
  const deterministicOutput = config.deterministicOutput === true;
  // Periodic GC for local python/node scratch files written by `bash({ language, code })`.
  collectScratch(scratchRoot());
  const pythonRepl = new PythonReplManager({
    interpreterWords: resolveInterpreter("python", config),
    ...config.pythonRepl,
  });

  if (typeof ctx.effect === "function") {
    const gcTimer = setInterval(() => collectScratch(scratchRoot()), 60 * 60 * 1000);
    gcTimer.unref?.();
    ctx.effect(
      () => () => {
        clearInterval(gcTimer);
        closeScratchLedgers();
      },
      "kagari-bash.scratch-gc",
    );
    ctx.effect(() => () => pythonRepl.dispose(), "kagari-bash.python-repl");
    if (typeof ctx.on === "function") {
      ctx.effect(() => {
        const offDisposed = ctx.on?.("agent/disposed", (rawPayload: unknown) => {
          const rec =
            rawPayload !== null && rawPayload !== undefined && typeof rawPayload === "object"
              ? (rawPayload as {
                  readonly agent?: {
                    readonly id?: unknown;
                    readonly session?: { readonly header?: { readonly id?: unknown } };
                  };
                  readonly id?: unknown;
                })
              : undefined;
          const sessionId =
            typeof rec?.agent?.session?.header?.id === "string"
              ? rec.agent.session.header.id
              : undefined;
          const agentId =
            typeof rec?.agent?.id === "string"
              ? rec.agent.id
              : typeof rec?.id === "string"
                ? rec.id
                : undefined;
          if (sessionId !== undefined) void pythonRepl.disposeSession(sessionId);
          if (agentId !== undefined && agentId !== sessionId) {
            void pythonRepl.disposeSession(agentId);
          }
        });
        return () => {
          offDisposed?.();
        };
      }, "kagari-bash.python-repl-disposed");
    }
  }

  const tools = requireService(ctx.tools, name, "tools");

  tools.register<BashArgs, BashResult>({
    name: "bash",
    description:
      // 中文：唯一的命令与脚本执行入口——覆盖本机命令、本机/远端 Python/Node 脚本、
      // 本机持久化 Python REPL（stateful: true）与远端主机执行。前景预算写死 60 秒且不可按次抬高；
      // 无状态长任务提前 run_in_background: true，超过 60 秒会原地 promoted 成后台 job；
      // stateful Python REPL 超时走 SIGINT/SIGKILL 中断且沙箱开启时拒绝。
      "Run one shell command, inline Python/Node script, or local script file — locally or on a configured remote `host`. " +
      'Provide exactly one of `command`, `code` (with `language: "python" | "node"`, using the configured runtime and writing an auditable local scratch file), or `script` (local file path; auto-uploaded when `host` is set, with optional `args`). ' +
      'Pass `stateful: true` with `code` + `language: "python"` (optional `reset: true` to clear state) to execute in a persistent per-session local Python REPL that preserves variables, imports, and functions across calls (10-minute idle TTL); unlike stateless commands, `stateful: true` does not promote to a background job at the 60s budget (it interrupts via SIGINT/SIGKILL instead) and is refused while a confining `sandboxPolicy` is active. ' +
      "The foreground budget is 60 seconds and cannot be raised: anything longer must pass `run_in_background: true` up front and returns a job id immediately (`job_output` to read/wait, `job_kill` to stop). " +
      'A stateless command still running at the budget is kept as that same job and returns `kind: "promoted"` with the output so far — collect or kill it at once. ' +
      "Set `tmux: true` to run inside a persistent tmux session via the host execution service. " +
      "Never wrap commands in `timeout`: it competes with the budget and a pipe hides its exit code.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        command: {
          type: "string",
          description: "Shell command line to run (mutually exclusive with `code` and `script`).",
        },
        code: {
          type: "string",
          description:
            "Complete inline Python or Node script source (requires `language`; mutually exclusive with `command` and `script`). Local calls keep a scratch copy under `$DSH_HOME/scratch`.",
        },
        language: {
          type: "string",
          enum: ["python", "node"],
          description:
            "Configured interpreter for `code` (required with `code`) or to force the interpreter for `script`.",
        },
        script: {
          type: "string",
          description:
            "Local single script file to run (mutually exclusive with `command` and `code`). Uploaded automatically when `host` is set; multi-file workspaces must be synced explicitly.",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Arguments appended to `script` or `code` (not valid with `command`).",
        },
        description: {
          type: "string",
          description: "A short (5-10 word) description of what this command does, for display.",
        },
        workdir: {
          type: "string",
          description:
            "Working directory for this command. Local: defaults to the session workspace (relative paths resolve against it). Remote: existing path on the host.",
        },
        host: {
          type: "string",
          description:
            "Configured host alias (or `~/.ssh/config` alias) to execute on via the remote supervisor. Omit to run locally.",
        },
        tmux: {
          type: "boolean",
          description:
            "Run inside a persistent tmux session for programs that need a terminal. Defaults to false.",
        },
        run_in_background: {
          type: "boolean",
          description: "Run in the background and return a job id immediately. No timeout applies.",
        },
        stateful: {
          type: "boolean",
          description:
            'Keep variables, imports, and functions across calls in a persistent per-session Python REPL (requires `code` with `language: "python"`, local foreground only). Defaults to false.',
        },
        reset: {
          type: "boolean",
          description:
            "Reset the persistent Python REPL namespace for this session before running `code` (requires `stateful: true`). Defaults to false.",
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
              ? `started background job ${value.jobId}${value.host ? ` on ${value.host}` : ""}${value.path ? `\nscript: ${value.path}` : ""}`
              : value.kind === "promoted"
                ? `${value.output}${
                    value.output.endsWith("\n") || value.output === "" ? "" : "\n"
                  }[still running after ${value.timeoutMs}ms; kept as job ${value.jobId}${value.host ? ` on ${value.host}` : ""}]`
                : value.kind === "foreground"
                  ? renderForeground(value)
                  : `finished ${String((value as { kind?: unknown }).kind)}`,
        },
      ],
      presentationMeta: (_args, value) => ({
        cwd: value.cwd,
        ...(value.host === undefined ? {} : { host: value.host }),
        ...(value.path === undefined ? {} : { path: value.path }),
      }),
    },
    async execute(rawArgs, exec) {
      const args = validateSource(rawArgs);
      const workingDirectory = ctx.workingDirectory;
      const sessionCwd =
        exec.agent === undefined || workingDirectory === undefined
          ? undefined
          : await workingDirectory.ensure(exec.agent, exec.signal);

      const hasHost = typeof args.host === "string" && args.host !== "";
      if (hasHost || args.tmux === true) {
        return await executeViaShellout(ctx, args, exec, sessionCwd);
      }

      if (args.stateful === true) {
        const sandboxPolicyService =
          typeof ctx.get === "function"
            ? (ctx.get("sandboxPolicy") as SandboxPolicyServiceLike | undefined)
            : undefined;
        const sandboxPolicy = sandboxPolicyService?.resolve?.(
          exec.agent === undefined ? {} : { session: exec.agent.session },
        );
        if (isConfiningSandboxPolicy(sandboxPolicy)) {
          throw new Error(
            'bash: "stateful: true" is disabled while sandbox confinement is active; re-run without "stateful: true" so execution runs inside the sandbox',
          );
        }
        const shellEnv = requireService(ctx.shellEnv, name, "shellEnv");
        const workdir = resolveWorkdir(args.workdir, sessionCwd) ?? sessionCwd ?? process.cwd();
        const sessionKey = exec.agent?.session?.header?.id ?? exec.agent?.id ?? "default";
        const scriptArgs = Array.isArray(args.args) ? (args.args as readonly string[]) : undefined;
        return await pythonRepl.execute({
          sessionKey,
          code: args.code as string,
          cwd: workdir,
          ...(scriptArgs === undefined ? {} : { args: scriptArgs }),
          env: shellEnv.collect(exec),
          reset: args.reset === true,
          timeoutMs: FOREGROUND_BUDGET_MS,
          signal: exec.signal,
        });
      }

      const shell = requireService(ctx.shell, name, "shell");
      const shellEnv = requireService(ctx.shellEnv, name, "shellEnv");
      const jobs = requireService(ctx.jobs, name, "jobs");
      const workdir = resolveWorkdir(args.workdir, sessionCwd);
      const owner = exec.agent?.id;
      const controller = new AbortController();
      const dshEnv = shellEnv.collect(exec);
      const startedAt = Date.now();
      const scriptArgs = Array.isArray(args.args) ? (args.args as readonly string[]) : undefined;

      let commandLine: string;
      let scriptPath: string | undefined;
      let settleScratchFile: (() => void) | undefined;
      if (typeof args.command === "string") {
        commandLine = args.command;
      } else if (typeof args.code === "string") {
        const language = args.language as ScriptLanguage;
        const scratch = await materializeScratch(
          ctx,
          { code: args.code, language },
          workdir ?? sessionCwd,
          exec,
        );
        scriptPath = scratch.path;
        settleScratchFile = scratch.settle;
        const interpreter = resolveInterpreter(language, config);
        commandLine = buildInterpreterCommand(interpreter, scriptPath, scriptArgs);
      } else {
        const scriptInput = args.script as string;
        const fsService =
          typeof ctx.get === "function" ? (ctx.get("fs") as FsServiceLike | undefined) : undefined;
        if (fsService !== undefined && typeof fsService.resolve === "function") {
          const target = await fsService.resolve(scriptInput, {
            cwd: workdir ?? sessionCwd,
            signal: exec.signal,
          });
          scriptPath = fsService.processPath(target);
        } else {
          scriptPath = resolveWorkdir(scriptInput, workdir ?? sessionCwd) ?? scriptInput;
        }
        if (args.language === "python" || args.language === "node") {
          const interpreter = resolveInterpreter(args.language, config);
          commandLine = buildInterpreterCommand(interpreter, scriptPath, scriptArgs);
        } else {
          const parts = [quote(scriptPath), ...(scriptArgs ?? []).map(quote)];
          commandLine = parts.join(" ");
        }
      }

      // Resolve before registering so the spec's absolute workdir is known even
      // when the process never starts (preparation timeout).
      const sandboxPolicyService =
        typeof ctx.get === "function"
          ? (ctx.get("sandboxPolicy") as SandboxPolicyServiceLike | undefined)
          : undefined;
      const sandboxPolicy = sandboxPolicyService?.resolve?.(
        exec.agent === undefined ? {} : { session: exec.agent.session },
      );
      const spec = shell.resolve({
        command: commandLine,
        ...(workdir === undefined ? {} : { workdir }),
        dshEnv,
        timeoutMs: FOREGROUND_BUDGET_MS,
        onExpiry: "none",
        signal: controller.signal,
        ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
      });

      let cancelled = false;
      let proc: ShellProcessLike | undefined;
      let tick: ReturnType<typeof setInterval> | undefined;
      const jobId = jobs.start({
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
          const done = (async (): Promise<JobRunOutcome> => {
            try {
              proc = await shell.execute(spec);
              if (cancelled || controller.signal.aborted) {
                proc.kill();
                return { status: "killed", detail: "cancelled by the caller" };
              }
              tick = setInterval(
                () => job.updateProgress(progressLine(startedAt, proc, deterministicOutput)),
                PROGRESS_INTERVAL_MS,
              );
              tick.unref?.();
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
                detail: errorMessage(error),
              };
            } finally {
              if (tick !== undefined) clearInterval(tick);
              settleScratchFile?.();
            }
          })();
          return {
            cancel: () => {
              cancelled = true;
              controller.abort();
              proc?.kill();
            },
            done,
          };
        },
      });

      const extraMeta = scriptPath === undefined ? {} : { path: scriptPath };

      if (args.run_in_background === true) {
        return { kind: "background", jobId, cwd: spec.workdir, ...extraMeta };
      }

      const stopForegroundJob = async (reason: string): Promise<void> => {
        try {
          jobs.kill?.(jobId, owner, reason);
        } catch {
          // Already settled or mock without kill support.
        }
        cancelled = true;
        controller.abort();
        proc?.kill();
        const settled = await jobs.wait?.(jobId, 1_000, owner).catch(() => undefined);
        if (
          settled !== undefined &&
          settled.status !== "running" &&
          settled.status !== "stopping"
        ) {
          try {
            jobs.remove?.(jobId, owner);
          } catch {
            // Already removed.
          }
        }
      };

      let view: JobViewLike;
      try {
        view = await jobs.wait(jobId, FOREGROUND_BUDGET_MS, owner, exec.signal);
      } catch {
        await stopForegroundJob("tool call aborted");
        throw new Error("bash: the call was aborted; the command was stopped");
      }

      if (view.status === "running" || view.status === "stopping") {
        if (proc === undefined) {
          // Preparation never finished: nothing runs, so the budget is a
          // deadline on preparation rather than a promotion.
          await stopForegroundJob("timed out during preparation");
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
            ...extraMeta,
          };
        }
        const read = jobs.read(jobId, owner);
        return {
          kind: "promoted",
          cwd: spec.workdir,
          jobId,
          timeoutMs: FOREGROUND_BUDGET_MS,
          output: deltaText(read.chunks),
          ...extraMeta,
        };
      }

      // Settled while the call waited: the model never saw the id, so the
      // record leaves the registry with this result.
      jobs.remove(jobId, owner);
      if (proc === undefined) {
        throw new Error(`bash: ${view.detail ?? "command failed to start"}`);
      }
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
        ...extraMeta,
      };
    },
  });
}
