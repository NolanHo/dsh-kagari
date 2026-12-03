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
 */

import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { collectScratch, fingerprint, recordScratch, settleScratch } from "./scratch-ledger.js";

export const name = "kagari-bash";

export const inject = ["tools", "shell", "shellEnv", "jobs", "workingDirectory"];

/** Fixed foreground budget. Deliberately not configurable per call. */
const FOREGROUND_BUDGET_MS = 60_000;
/** Progress line cadence while a job runs. */
const PROGRESS_INTERVAL_MS = 10_000;
/** Default remote supervisor ceiling when `shelloutHosts.maxTimeoutMs` is absent. */
const DEFAULT_SUP_TIMEOUT_MS = 600_000;
/** Maximum script file upload size (16 MiB, matching shellout). */
const MAX_SCRIPT_BYTES = 16 * 1024 * 1024;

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

/** Root for durable local scratch scripts: never inside a working directory. */
function scratchRoot() {
  const home =
    typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME !== ""
      ? process.env.DSH_HOME
      : join(homedir(), ".dsh");
  return join(home, "scratch");
}

/** Quote one word for a POSIX shell. */
function quote(word) {
  return `'${String(word).replaceAll("'", "'\\''")}'`;
}

/** Sanitize a session or call id for use as a filename segment. */
function safeSegment(value) {
  return String(value).replaceAll(/[^A-Za-z0-9._-]/g, "_");
}

/** Resolve DSH home from an explicit env object without leaking host HOME into isolated tests. */
function dshHomeFromEnv(env) {
  if (typeof env?.DSH_HOME === "string" && env.DSH_HOME !== "") return env.DSH_HOME;
  if (typeof env?.HOME === "string" && env.HOME !== "") return join(env.HOME, ".dsh");
  return undefined;
}

/** True when `path` exists and is executable by the current process. */
function isExecutable(path) {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the configured interpreter argv for `python` or `node`.
 * Precedence:
 * 1. plugin `config.interpreters[language]`
 * 2. `KAGARI_PYTHON_BIN` / `KAGARI_NODE_BIN`
 * 3. `<DSH_HOME>/runtime/python/bin/python` or `<DSH_HOME>/runtime/node/bin/node` (if executable)
 * 4. `"python3"` / `"node"`
 * @param {"python" | "node"} language
 * @param {{ interpreters?: { python?: string | string[], node?: string | string[] } }} [config]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function resolveInterpreter(language, config = {}, env = process.env) {
  const configured = config?.interpreters?.[language];
  if (Array.isArray(configured) && configured.length > 0) {
    const words = configured.filter((word) => typeof word === "string" && word.trim() !== "");
    if (words.length > 0) return words;
  }
  if (typeof configured === "string" && configured.trim() !== "") {
    return [configured.trim()];
  }
  const envKey = language === "python" ? "KAGARI_PYTHON_BIN" : "KAGARI_NODE_BIN";
  const fromEnv = env?.[envKey];
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") {
    return [fromEnv.trim()];
  }
  const home = dshHomeFromEnv(env);
  if (home !== undefined) {
    const bundled =
      language === "python"
        ? join(home, "runtime", "python", "bin", "python")
        : join(home, "runtime", "node", "bin", "node");
    if (isExecutable(bundled)) return [bundled];
  }
  return [language === "python" ? "python3" : "node"];
}

/** Format an interpreter argv prefix plus target path and optional script args. */
function buildInterpreterCommand(interpreterWords, targetPath, scriptArgs) {
  const parts = [...interpreterWords.map(quote), quote(targetPath)];
  for (const arg of scriptArgs ?? []) parts.push(quote(arg));
  return parts.join(" ");
}

/** Ensure a script body sent to `sup` carries a shebang for the requested language. */
function withShebang(body, language) {
  if (body.startsWith("#!")) return body;
  if (language === "python") return `#!/usr/bin/env python3\n${body}`;
  if (language === "node") return `#!/usr/bin/env node\n${body}`;
  return body;
}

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
 * The progress line shown for a running local job.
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
  const prefix = typeof args?.host === "string" && args.host !== "" ? `${args.host}: ` : "";
  const description = typeof args?.description === "string" ? args.description.trim() : "";
  if (description !== "") return `${prefix}${description}`.slice(0, 80);
  const raw =
    typeof args?.command === "string"
      ? args.command.replace(/\s+/g, " ").trim()
      : typeof args?.script === "string"
        ? args.script
        : typeof args?.language === "string"
          ? `${args.language} script`
          : "command";
  return `${prefix}${raw}`.slice(0, 80);
}

/** Validate the mutually exclusive source parameters. */
function validateSource(args) {
  const present = ["command", "code", "script"].filter((key) => args?.[key] !== undefined);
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
}

/** Read a local script file through `ctx.get("fs")` when mounted, else `node:fs/promises`. */
async function readLocalScript(ctx, scriptPath, sessionCwd, exec) {
  const fsService = typeof ctx.get === "function" ? ctx.get("fs") : undefined;
  if (
    fsService !== undefined &&
    typeof fsService.resolve === "function" &&
    typeof fsService.readBytes === "function"
  ) {
    const target = await fsService.resolve(scriptPath, {
      cwd: sessionCwd,
      signal: exec.signal,
    });
    const raw = await fsService.readBytes(target, exec.signal, MAX_SCRIPT_BYTES);
    return {
      path: fsService.processPath(target),
      text: new TextDecoder("utf-8", { fatal: true }).decode(raw),
    };
  }
  const resolved = resolveWorkdir(scriptPath, sessionCwd) ?? scriptPath;
  const raw = await readFile(resolved);
  return { path: resolved, text: new TextDecoder("utf-8", { fatal: true }).decode(raw) };
}

/** Write inline code to `<DSH_HOME>/scratch/<session>/<call>.<ext>` and record it. */
async function materializeScratch(ctx, args, cwd, exec) {
  const ext = args.language === "python" ? "py" : "mjs";
  const sessionId = exec.agent?.session?.header?.id ?? exec.agent?.id ?? "default";
  const callId = exec.callId ?? randomUUID();
  const root = scratchRoot();
  const dir = join(root, safeSegment(sessionId));
  await mkdir(dir, { recursive: true });
  const filename = `${safeSegment(callId)}.${ext}`;
  const fullPath = join(dir, filename);
  const fsService = typeof ctx.get === "function" ? ctx.get("fs") : undefined;
  let writtenPath = fullPath;
  if (
    fsService !== undefined &&
    typeof fsService.resolve === "function" &&
    typeof fsService.writeText === "function"
  ) {
    const target = await fsService.resolve(fullPath, { cwd, signal: exec.signal });
    const sandboxPolicy =
      typeof ctx.get === "function"
        ? ctx.get("sandboxPolicy")?.resolve({ session: exec.agent?.session })
        : undefined;
    await fsService.writeText(target, args.code, undefined, exec.signal, sandboxPolicy);
    writtenPath = fsService.processPath(target);
  } else {
    await writeFile(fullPath, args.code, "utf8");
  }
  const executionId = `${sessionId}:${callId}`;
  if (existsSync(writtenPath)) {
    const facts = fingerprint(args.code);
    recordScratch(root, {
      executionId,
      ownerSession: sessionId,
      language: args.language,
      path: writtenPath,
      bytes: facts.bytes,
      digest: facts.digest,
      now: Date.now(),
    });
  }
  return {
    path: writtenPath,
    settle: () => settleScratch(root, executionId),
  };
}

/**
 * Execute via `shelloutHosts` (remote `host` or local `tmux: true`), registered
 * as a `ctx.jobs` job with the exact same 60s foreground -> promoted discipline.
 */
async function executeViaShellout(ctx, args, exec, sessionCwd) {
  const hosts = typeof ctx.get === "function" ? ctx.get("shelloutHosts") : undefined;
  const host = typeof args.host === "string" && args.host !== "" ? args.host : undefined;
  const tmux = args.tmux === true;
  if (hosts === undefined) {
    throw new Error(
      `bash: ${host !== undefined ? `host ${host}` : "tmux"} needs the shellout host service (mount dsh-shellout)`,
    );
  }

  let supCommand;
  let supScript;
  let scriptPath;
  if (args.command !== undefined) {
    supCommand = args.command;
  } else if (args.code !== undefined) {
    supScript = withShebang(args.code, args.language);
  } else if (args.script !== undefined) {
    const loaded = await readLocalScript(ctx, args.script, sessionCwd, exec);
    scriptPath = loaded.path;
    supScript = withShebang(loaded.text, args.language);
  }

  const cwd =
    typeof args.workdir === "string" && args.workdir !== ""
      ? host === undefined
        ? resolveWorkdir(args.workdir, sessionCwd)
        : args.workdir
      : host === undefined
        ? sessionCwd
        : hosts.entryFor?.(host)?.cwd;
  const displayCwd = cwd ?? (host === undefined ? (sessionCwd ?? ".") : "(remote default)");
  const owner = exec.agent?.id;
  const runId = randomUUID();
  const timeoutMs =
    typeof hosts.maxTimeoutMs === "number" && hosts.maxTimeoutMs > 0
      ? hosts.maxTimeoutMs
      : DEFAULT_SUP_TIMEOUT_MS;

  const requestPayload = {
    runId,
    ...(supCommand === undefined ? {} : { command: supCommand }),
    ...(supScript === undefined ? {} : { script: supScript }),
    ...(args.args === undefined ? {} : { args: args.args }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(host === undefined ? { env: ctx.shellEnv.collect(exec) } : {}),
    timeoutMs,
    ...(tmux ? { tmux: true } : {}),
  };

  const streams = { stdout: "", stderr: "" };
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  let cancelled = false;
  let started = false;
  let finalFacts;
  const startedAt = Date.now();

  const readJobStream = (from, channel) => ({
    text: streams[channel].slice(from),
    nextOffset: streams[channel].length,
    lossy: false,
  });

  const decodeChunk = (stream, part) => {
    const raw = Buffer.from(part.dataBase64 ?? "", "base64");
    let text = decoders[stream].decode(raw, { stream: !part.settled });
    if (part.settled) text += decoders[stream].decode();
    return text;
  };

  const watchAbort = new AbortController();
  const jobId = ctx.jobs.start({
    kind: "bash",
    label: labelOf(args),
    ...(owner === undefined ? {} : { owner }),
    toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
    output: [
      { channel: "stdout", read: (from) => readJobStream(from, "stdout") },
      { channel: "stderr", read: (from) => readJobStream(from, "stderr") },
    ],
    run: (job) => {
      const done = (async () => {
        try {
          if (host !== undefined) {
            await hosts.startOn(host, requestPayload, {
              ...(owner === undefined ? {} : { owner }),
              jobRef: job.id,
            });
          } else if (typeof hosts.startLocal === "function") {
            await hosts.startLocal(requestPayload, {
              ...(owner === undefined ? {} : { owner }),
              jobRef: job.id,
            });
          } else {
            throw new Error("bash: shellout host service does not support local tmux runs");
          }
          started = true;
        } catch (error) {
          return {
            status: "failed",
            detail: error instanceof Error ? error.message : String(error),
          };
        }

        const offsets = { stdout: 0, stderr: 0 };
        const settled = new Set();
        let failures = 0;

        for (;;) {
          if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
          try {
            if (typeof hosts.watchRun === "function") {
              for await (const event of hosts.watchRun({
                runId,
                streams: ["stdout", "stderr"].filter((stream) => !settled.has(stream)),
                offsets,
                maxWaitMs: 15_000,
                signal: watchAbort.signal,
              })) {
                if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
                streams[event.stream] += decodeChunk(event.stream, event);
                offsets[event.stream] = event.nextOffset;
                if (event.settled) {
                  settled.add(event.stream);
                  finalFacts ??= event;
                }
                const total = streams.stdout.length + streams.stderr.length;
                job.updateProgress(`running ${elapsed(Date.now() - startedAt)} · ${bytes(total)}`);
                if (settled.size === 2) break;
              }
            } else {
              const [out, err] = await Promise.all([
                settled.has("stdout")
                  ? Promise.resolve(undefined)
                  : hosts.readRun({
                      runId,
                      stream: "stdout",
                      offset: offsets.stdout,
                      maxMs: 5_000,
                    }),
                settled.has("stderr")
                  ? Promise.resolve(undefined)
                  : hosts.readRun({
                      runId,
                      stream: "stderr",
                      offset: offsets.stderr,
                      maxMs: 5_000,
                    }),
              ]);
              for (const [name, part] of [
                ["stdout", out],
                ["stderr", err],
              ]) {
                if (part === undefined) continue;
                streams[name] += decodeChunk(name, part);
                offsets[name] = part.nextOffset;
                if (part.settled) {
                  settled.add(name);
                  finalFacts ??= part;
                }
              }
            }
            failures = 0;
          } catch (error) {
            if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
            failures += 1;
            if (failures > 20) {
              return {
                status: "failed",
                detail: error instanceof Error ? error.message : String(error),
              };
            }
            const waitMs = Math.min(30_000, 1_000 * 2 ** Math.min(failures, 5));
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            continue;
          }
          if (settled.size !== 2) continue;
          if (finalFacts === undefined) {
            return { status: "completed", detail: "exit facts unavailable" };
          }
          if (finalFacts.timedOut) return { status: "completed", detail: "timed out on the host" };
          if (finalFacts.signal !== null && finalFacts.signal !== undefined) {
            return { status: "killed", detail: `signal ${finalFacts.signal}` };
          }
          if (finalFacts.exitCode === null || finalFacts.exitCode === undefined) {
            return { status: "failed", detail: "run settled without exit facts" };
          }
          return { status: "completed", detail: `exit code: ${finalFacts.exitCode}` };
        }
      })();
      return {
        cancel: () => {
          cancelled = true;
          watchAbort.abort();
          void hosts.killRun?.(runId);
        },
        done,
      };
    },
  });

  const extraMeta = {
    ...(host === undefined ? {} : { host }),
    ...(scriptPath === undefined ? {} : { path: scriptPath }),
  };

  if (args.run_in_background === true) {
    return { kind: "background", jobId, cwd: displayCwd, ...extraMeta };
  }

  let view;
  try {
    view = await ctx.jobs.wait(jobId, FOREGROUND_BUDGET_MS, owner, exec.signal);
  } catch {
    cancelled = true;
    watchAbort.abort();
    void hosts.killRun?.(runId);
    throw new Error("bash: the call was aborted; the command was stopped");
  }

  if (view.status === "running" || view.status === "stopping") {
    if (!started) {
      cancelled = true;
      watchAbort.abort();
      void hosts.killRun?.(runId);
      await ctx.jobs.wait(jobId, 1_000, owner).catch(() => undefined);
      return {
        kind: "foreground",
        cwd: displayCwd,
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
    const read = ctx.jobs.read(jobId, owner);
    return {
      kind: "promoted",
      cwd: displayCwd,
      jobId,
      timeoutMs: FOREGROUND_BUDGET_MS,
      output: deltaText(read.chunks),
      ...extraMeta,
    };
  }

  ctx.jobs.remove(jobId, owner);
  if (view.status === "failed" && finalFacts === undefined) {
    throw new Error(`bash: ${view.detail ?? "remote execution failed"}`);
  }
  return {
    kind: "foreground",
    cwd: displayCwd,
    exitCode: finalFacts?.exitCode ?? null,
    signal: finalFacts?.signal ?? null,
    timedOut: finalFacts?.timedOut === true,
    aborted: false,
    timeoutMs: FOREGROUND_BUDGET_MS,
    stdout: { text: streams.stdout, truncated: false },
    stderr: { text: streams.stderr, truncated: false },
    ...extraMeta,
  };
}

export function apply(ctx, config = {}) {
  // Periodic GC for local python/node scratch files written by `bash({ language, code })`.
  collectScratch(scratchRoot());
  if (typeof ctx.effect === "function") {
    const gcTimer = setInterval(() => collectScratch(scratchRoot()), 60 * 60 * 1000);
    gcTimer.unref?.();
    ctx.effect(
      () => () => {
        clearInterval(gcTimer);
      },
      "kagari-bash.scratch-gc",
    );
  }

  ctx.tools.register({
    name: "bash",
    description:
      // 中文：唯一的命令与脚本执行入口——覆盖本机命令、本机/远端 Python/Node 脚本与
      // 远端主机执行。前景预算写死 60 秒且不可按次抬高；长任务提前 run_in_background: true，
      // 超过 60 秒会原地 promoted 成后台 job。写多行逻辑或 Python/Node 代码时用 language+code，
      // 走配置的预装解释器并在 scratch 留痕；远端执行传 host（单脚本自动上传，目录仍需 rsync）。
      "Run one shell command, inline Python/Node script, or local script file — locally or on a configured remote `host`. " +
      'Provide exactly one of `command`, `code` (with `language: "python" | "node"`, using the configured runtime and writing an auditable local scratch file), or `script` (local file path; auto-uploaded when `host` is set, with optional `args`). ' +
      "The foreground budget is 60 seconds and cannot be raised: anything longer must pass `run_in_background: true` up front and returns a job id immediately (`job_output` to read/wait, `job_kill` to stop). " +
      'A command still running at the budget is kept as that same job and returns `kind: "promoted"` with the output so far — collect or kill it at once. ' +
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
          required: true,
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
                  : `finished ${String(value.kind)}`,
        },
      ],
      presentationMeta: (_args, value) => ({
        cwd: value.cwd,
        ...(value.host === undefined ? {} : { host: value.host }),
        ...(value.path === undefined ? {} : { path: value.path }),
      }),
    },
    async execute(args, exec) {
      validateSource(args);
      const sessionCwd =
        exec.agent === undefined
          ? undefined
          : await ctx.workingDirectory.ensure(exec.agent, exec.signal);

      const hasHost = typeof args.host === "string" && args.host !== "";
      if (hasHost || args.tmux === true) {
        return await executeViaShellout(ctx, args, exec, sessionCwd);
      }

      const workdir = resolveWorkdir(args.workdir, sessionCwd);
      const owner = exec.agent?.id;
      const controller = new AbortController();
      const dshEnv = ctx.shellEnv.collect(exec);
      const startedAt = Date.now();

      let commandLine;
      let scriptPath;
      let settleScratchFile;
      if (args.command !== undefined) {
        commandLine = args.command;
      } else if (args.code !== undefined) {
        const scratch = await materializeScratch(ctx, args, workdir ?? sessionCwd, exec);
        scriptPath = scratch.path;
        settleScratchFile = scratch.settle;
        const interpreter = resolveInterpreter(args.language, config);
        commandLine = buildInterpreterCommand(interpreter, scriptPath, args.args);
      } else {
        const fsService = typeof ctx.get === "function" ? ctx.get("fs") : undefined;
        if (fsService !== undefined && typeof fsService.resolve === "function") {
          const target = await fsService.resolve(args.script, {
            cwd: workdir ?? sessionCwd,
            signal: exec.signal,
          });
          scriptPath = fsService.processPath(target);
        } else {
          scriptPath = resolveWorkdir(args.script, workdir ?? sessionCwd) ?? args.script;
        }
        if (args.language !== undefined) {
          const interpreter = resolveInterpreter(args.language, config);
          commandLine = buildInterpreterCommand(interpreter, scriptPath, args.args);
        } else {
          const parts = [quote(scriptPath), ...(args.args ?? []).map(quote)];
          commandLine = parts.join(" ");
        }
      }

      // Resolve before registering so the spec's absolute workdir is known even
      // when the process never starts (preparation timeout).
      const spec = ctx.shell.resolve({
        command: commandLine,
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
              settleScratchFile?.();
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

      const extraMeta = scriptPath === undefined ? {} : { path: scriptPath };

      if (args.run_in_background === true) {
        return { kind: "background", jobId, cwd: spec.workdir, ...extraMeta };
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
            ...extraMeta,
          };
        }
        const read = ctx.jobs.read(jobId, owner);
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
        ...extraMeta,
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

/** Foreground text: optional host header, stdout, stderr, then the exit fact. */
function renderForeground(value) {
  const parts = [];
  if (typeof value.host === "string" && value.host !== "") parts.push(`host: ${value.host}`);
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
