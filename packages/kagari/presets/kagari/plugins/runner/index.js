/**
 * `kagari-runner` — python/node script execution on the local machine or a
 * named remote host.
 *
 * Local inline code is written under `<dsh-home>/scratch/<session>/<call>.<ext>`,
 * so it is reproducible and auditable and never lands in the working
 * directory. A remote inline script is sent as stdin; a remote single script is
 * uploaded to a per-execution remote directory and removed afterwards. A
 * directory or workspace is never uploaded implicitly.
 *
 * Foreground calls are bounded (default 60s, max 10min); `background: true`
 * routes the process through the jobs registry, where job_output/job_kill and
 * the registry's log-only settlement record apply.
 */

export const name = "kagari-runner";

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { collectScratch, fingerprint, recordScratch, settleScratch } from "./scratch-ledger.js";

export const inject = ["tools", "fs", "shell", "shellEnv", "workingDirectory"];

/** Root for durable local scratch scripts: never inside a working directory. */
function scratchRoot() {
  const home =
    typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME !== ""
      ? process.env.DSH_HOME
      : join(homedir(), ".dsh");
  return join(home, "scratch");
}

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;

function quote(path) {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

function safeSegment(value) {
  return String(value).replaceAll(/[^A-Za-z0-9._-]/g, "_");
}

function textOf(value) {
  if (value === undefined) return "";
  if (typeof value.text !== "string") return "";
  return value.text;
}

function statusLine(value) {
  if (value.aborted) return "aborted";
  if (value.timedOut) return `timed out after ${value.timeoutMs}ms`;
  if (value.exitCode === null) return `signal ${value.signal ?? "unknown"}`;
  return `exit code: ${value.exitCode}`;
}

function render(value) {
  if (value.kind === "background") {
    return `started background job ${value.jobId}\nscript: ${value.path}`;
  }
  const parts = [`${statusLine(value)} (${value.timeoutMs}ms limit)`];
  if (value.stdout.text !== "") parts.push("", value.stdout.text);
  if (value.stderr.text !== "") parts.push("", "[stderr]", value.stderr.text);
  if (value.stdout.spillPath !== undefined)
    parts.push("", `stdout spill: ${value.stdout.spillPath}`);
  if (value.stderr.spillPath !== undefined)
    parts.push("", `stderr spill: ${value.stderr.spillPath}`);
  if (value.stdout.truncated) parts.push("", "stdout was truncated");
  if (value.stderr.truncated) parts.push("", "stderr was truncated");
  return parts.join("\n");
}

function outputSchema() {
  const collected = {
    type: "object",
    additionalProperties: false,
    required: ["text", "truncated"],
    properties: {
      text: { type: "string" },
      truncated: { type: "boolean" },
      spillPath: { type: "string" },
    },
  };
  return {
    oneOf: [
      {
        type: "object",
        additionalProperties: false,
        required: [
          "kind",
          "path",
          "cwd",
          "exitCode",
          "signal",
          "timedOut",
          "aborted",
          "timeoutMs",
          "stdout",
          "stderr",
        ],
        properties: {
          kind: { type: "string", const: "foreground" },
          path: { type: "string" },
          cwd: { type: "string" },
          exitCode: { oneOf: [{ type: "integer" }, { type: "null" }] },
          signal: { oneOf: [{ type: "string" }, { type: "null" }] },
          timedOut: { type: "boolean" },
          aborted: { type: "boolean" },
          timeoutMs: { type: "integer" },
          stdout: collected,
          stderr: collected,
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["kind", "path", "cwd", "jobId"],
        properties: {
          kind: { type: "string", const: "background" },
          path: { type: "string" },
          cwd: { type: "string" },
          jobId: { type: "string" },
        },
      },
    ],
  };
}

function parameters() {
  return {
    type: "object",
    required: ["language"],
    properties: {
      language: {
        type: "string",
        enum: ["node", "python"],
        // 中文：解释器同时决定 scratch 文件扩展名（node → .mjs，python → .py），
        // 所以 script/file 给的脚本必须与 language 匹配。
        description:
          "Interpreter to run the script with. It also fixes the scratch extension for inline code (.mjs for node, .py for python); a script or file source must already be written in that language.",
      },
      code: {
        type: "string",
        description:
          "Complete script source (exactly one of code, script, or file). Local calls write it to scratch; remote calls send it as stdin.",
      },
      script: {
        type: "string",
        description:
          "Local single script file. A remote call uploads only this file; dependencies and workspaces are the caller's sync responsibility.",
      },
      file: {
        type: "string",
        description:
          "Existing script path on the target. Local: a local path. Remote: a path already present on the host; it is not uploaded.",
      },
      host: {
        type: "string",
        description:
          "Configured remote host alias. Omit to run locally. Remote calls need the shellout host service.",
      },
      description: {
        type: "string",
        description: "Short label for the job and the scratch filename.",
      },
      cwd: {
        type: "string",
        description:
          "Working directory. Local: relative paths resolve from the session workspace. Remote: an existing path on the host.",
      },
      timeout_ms: {
        type: "integer",
        // 中文：单位是毫秒（与宿主的 job_output 一致），括号里给出人选用的读法：
        // 60000 是一分钟、600000 是十分钟，省得模型自己换算。
        description:
          "Foreground deadline in milliseconds (60000 is one minute and the default; capped at 600000, ten minutes).",
      },
      background: {
        type: "boolean",
        description: "Route the process through the jobs registry and return a job id.",
      },
    },
  };
}

/** Read and validate the interpreter choice. */
function languageOf(args) {
  const language = args?.language;
  if (language !== "node" && language !== "python") {
    throw new Error('script: "language" must be "node" or "python"');
  }
  return language;
}

function ensureOneSource(args, language) {
  const sources = ["code", "script", "file"].filter((name) => args[name] !== undefined);
  if (sources.length !== 1) {
    throw new Error(`${language}: provide exactly one of code, script, or file`);
  }
  if (args.code !== undefined && (typeof args.code !== "string" || args.code.trim() === "")) {
    throw new Error(`${language}: code must be a non-empty string`);
  }
  if (args.code === undefined && typeof args[sources[0]] !== "string") {
    throw new Error(`${language}: ${sources[0]} must be a string`);
  }
}

function toolDefinition(ctx) {
  return {
    name: "script",
    // 中文：node 与 python 原本是两个工具、参数 schema 逐字节相同，每轮请求都发两遍。
    // 合并成一个 `script`，语言放进 `language`；行为、输出与卡片语义不变。
    description:
      "Write or select a node or python script and execute it locally, or on a named host. " +
      "Use this instead of a long inline shell command: local scripts are reproducible and auditable. " +
      "A remote single script is uploaded automatically; directories and workspaces are not. " +
      "Foreground calls are bounded; background: true starts a managed job.",
    parameters: parameters(),
    output: {
      schema: outputSchema(),
      render: (_args, value) => [{ type: "text", text: render(value) }],
      presentationMeta: (_args, value) => ({ path: value.path, cwd: value.cwd }),
    },
    presentCall(args) {
      const background = args?.background === true;
      const source =
        typeof args?.code === "string" && args.code !== ""
          ? args.code
          : typeof args?.script === "string" && args.script !== ""
            ? args.script
            : typeof args?.file === "string"
              ? args.file
              : undefined;
      const content =
        source === undefined
          ? undefined
          : [
              {
                type: "text",
                text: source.length > 600 ? `${source.slice(0, 600)}…` : source,
              },
            ];
      return {
        card: "generic",
        title: `Run ${args?.language ?? "script"}${background ? " in background" : ""}`,
        ...(content === undefined ? {} : { content }),
      };
    },
    presentResult(_args, result) {
      if (result.isError) return undefined;
      return {
        card: "generic",
        title: `${_args?.language ?? "script"} finished`,
        content: result.content,
      };
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const language = languageOf(args);
      const ext = language === "python" ? "py" : "mjs";
      const interpreter = language === "python" ? "python3" : "node";
      ensureOneSource(args, language);
      const agent = exec.agent;
      if (agent === undefined) throw new Error("script: requires a calling agent");
      if (args.background === true && ctx.get("jobs") === undefined) {
        throw new Error("script: background jobs are unavailable (jobs service missing)");
      }

      const remote = args.host !== undefined;
      const hosts = remote ? ctx.get("shelloutHosts") : undefined;
      if (remote && hosts === undefined) {
        throw new Error(
          `script: host ${args.host} needs the shellout host service (mount dsh-shellout)`,
        );
      }

      let cwd;
      if (!remote) {
        cwd = await ctx.workingDirectory.ensure(agent, exec.signal);
        if (typeof args.cwd === "string" && args.cwd !== "") {
          const target = await ctx.fs.resolve(args.cwd, { cwd, signal: exec.signal });
          cwd = ctx.fs.processPath(target);
        }
      } else if (typeof args.cwd === "string" && args.cwd !== "") {
        cwd = args.cwd;
      } else {
        cwd = hosts.entryFor(args.host).cwd;
      }

      const label =
        typeof args.description === "string" && args.description.trim() !== ""
          ? args.description.trim()
          : `${language} script`;
      let uploaded;
      let sourcePath;
      let stdin;
      let cleanup;
      if (remote) {
        if (args.script !== undefined) {
          const local = await ctx.fs.resolve(args.script, {
            cwd: await ctx.workingDirectory.ensure(agent, exec.signal),
            signal: exec.signal,
          });
          const bytes = await ctx.fs.readBytes(local, exec.signal, 16 * 1024 * 1024);
          uploaded = await hosts.upload(args.host, ctx.fs.processPath(local), {
            bytes,
            signal: exec.signal,
          });
          sourcePath = uploaded.path;
          cleanup = uploaded.cleanup;
        } else if (args.file !== undefined) {
          sourcePath = args.file;
        } else {
          stdin = args.code;
        }
      } else if (args.code !== undefined) {
        const dir = join(scratchRoot(), safeSegment(agent.session.header.id));
        await mkdir(dir, { recursive: true });
        const target = await ctx.fs.resolve(join(dir, `${safeSegment(exec.callId)}.${ext}`), {
          cwd,
          signal: exec.signal,
        });
        const sandboxPolicy = ctx.get("sandboxPolicy");
        const policy =
          sandboxPolicy === undefined
            ? undefined
            : sandboxPolicy.resolve({ session: agent.session });
        await ctx.fs.writeText(target, args.code, undefined, exec.signal, policy);
        sourcePath = ctx.fs.processPath(target);
        if (existsSync(sourcePath)) {
          const facts = fingerprint(args.code);
          recordScratch(scratchRoot(), {
            executionId: `${agent.session.header.id}:${exec.callId}`,
            ownerSession: agent.session.header.id,
            language,
            path: sourcePath,
            bytes: facts.bytes,
            digest: facts.digest,
            now: Date.now(),
          });
        }
      } else {
        const target = await ctx.fs.resolve(args.script ?? args.file, {
          cwd,
          signal: exec.signal,
        });
        sourcePath = ctx.fs.processPath(target);
      }

      const timeoutMs =
        typeof args.timeout_ms === "number" && args.timeout_ms > 0
          ? Math.min(args.timeout_ms, MAX_TIMEOUT_MS)
          : DEFAULT_TIMEOUT_MS;
      const command =
        stdin !== undefined ? `${interpreter} -` : `${interpreter} ${quote(sourcePath)}`;
      const dshEnv = remote ? undefined : ctx.shellEnv.collect(exec);
      const sandboxPolicy = remote
        ? undefined
        : ctx.get("sandboxPolicy")?.resolve({ session: agent.session });
      const request = {
        command,
        ...(cwd === undefined ? {} : { workdir: cwd }),
        ...(dshEnv === undefined ? {} : { dshEnv }),
        ...(stdin === undefined ? {} : { stdin }),
        ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
      };
      const resultPath = sourcePath ?? "(stdin)";
      const start = async (jobController, options = {}) => {
        const bounded = {
          ...request,
          signal: jobController,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          ...(options.onExpiry === undefined ? {} : { onExpiry: options.onExpiry }),
        };
        if (remote) return await hosts.execute(args.host, bounded);
        const spec = ctx.shell.resolve(bounded);
        return await ctx.shell.execute(spec);
      };

      if (args.background === true) {
        const jobs = ctx.get("jobs");
        const controller = new AbortController();
        let proc;
        let jobId;
        try {
          jobId = jobs.start({
            kind: "kagari",
            label: `${label} (${interpreter}${remote ? ` @${args.host}` : ""})`,
            owner: agent.id,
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
            run: () => {
              const done = (async () => {
                try {
                  proc = await start(controller.signal, { onExpiry: "none" });
                  await proc.done;
                  return {
                    status: proc.status === "killed" ? "killed" : "completed",
                    detail:
                      proc.exitCode === null
                        ? `signal ${proc.signal ?? "unknown"}`
                        : `exit code: ${proc.exitCode}`,
                  };
                } catch (error) {
                  return {
                    status: "failed",
                    detail: error instanceof Error ? error.message : String(error),
                  };
                } finally {
                  settleScratch(scratchRoot(), `${agent.session.header.id}:${exec.callId}`);
                  await cleanup?.();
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
        } catch (error) {
          settleScratch(scratchRoot(), `${agent.session.header.id}:${exec.callId}`);
          await cleanup?.();
          throw error;
        }
        return { kind: "background", jobId, path: resultPath, cwd: cwd ?? "(remote default)" };
      }

      try {
        const proc = await start(exec.signal, { timeoutMs, onExpiry: "kill" });
        const result = await proc.result();
        return {
          kind: "foreground",
          path: resultPath,
          cwd: cwd ?? "(remote default)",
          exitCode: result.exitCode,
          signal: result.signal,
          timedOut: result.timedOut,
          aborted: result.aborted,
          timeoutMs: result.timeoutMs,
          stdout: {
            text: textOf(result.stdout),
            truncated: result.stdout.truncated === true,
            ...(result.stdout.spillPath === undefined
              ? {}
              : { spillPath: result.stdout.spillPath }),
          },
          stderr: {
            text: textOf(result.stderr),
            truncated: result.stderr.truncated === true,
            ...(result.stderr.spillPath === undefined
              ? {}
              : { spillPath: result.stderr.spillPath }),
          },
        };
      } finally {
        settleScratch(scratchRoot(), `${agent.session.header.id}:${exec.callId}`);
        await cleanup?.();
      }
    },
  };
}

export function apply(ctx) {
  collectScratch(scratchRoot());
  if (typeof ctx.effect === "function") {
    const timer = setInterval(() => collectScratch(scratchRoot()), 60 * 60 * 1000);
    timer.unref();
    ctx.effect(
      () => () => {
        clearInterval(timer);
      },
      "kagari-runner.scratch-gc",
    );
  }
  ctx.tools.register(toolDefinition(ctx));
}
