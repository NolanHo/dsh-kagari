/**
 * `kagari-rexec` — model-facing remote execution through the `rexec` CLI.
 *
 * `rexec` owns SSH resolution, folder sync, the disconnect-resilient remote
 * worker, and local run history. The plugin does not reimplement any of that:
 * it builds an argv, runs the binary through `ctx.shell`, and returns the
 * structured facts the model needs (`exitCode`, stdout/stderr, the `--json`
 * summary). Remote runs and scripts require approval; `hosts`, `plan`, and
 * `history` are read-only and stay exempt.
 *
 * Long runs can use the jobs registry (`background: true`), so the model can
 * keep working and collect output with `job_output` instead of blocking.
 */

import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

export const name = "kagari-rexec";

export const inject = ["tools", "fs", "shell", "shellEnv", "workingDirectory"];

const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 3_600_000;

function quote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function binary(config) {
  if (typeof config.binaryPath === "string" && config.binaryPath !== "") return config.binaryPath;
  const local = join(homedir(), ".local", "bin", "rexec");
  return existsSync(local) ? local : "rexec";
}

function positive(value, fallback, maximum, field) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`kagari-rexec: ${field} must be a positive number`);
  }
  if (value > maximum) {
    throw new Error(
      `kagari-rexec: ${field} ${value} exceeds the maximum ${maximum}ms; retry with ${field} <= ${maximum}`,
    );
  }
  return value;
}

function stringField(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`kagari-rexec: ${field} must be a non-empty string`);
  }
  return value.trim();
}

function hostOf(args) {
  return stringField(args?.host, "host");
}

function envFileArgs(args) {
  const out = [];
  if (args.env_file !== undefined) out.push("--env-file", stringField(args.env_file, "env_file"));
  if (args.env_files !== undefined) {
    if (!Array.isArray(args.env_files)) throw new Error("kagari-rexec: env_files must be an array");
    for (const file of args.env_files) {
      if (typeof file !== "string" || file === "") {
        throw new Error("kagari-rexec: env_files entries must be non-empty strings");
      }
      out.push("--env-file", file);
    }
  }
  return out;
}

function connectionArgs(args) {
  const out = [];
  if (args.port !== undefined) {
    if (!Number.isSafeInteger(args.port) || args.port <= 0) {
      throw new Error("kagari-rexec: port must be a positive integer");
    }
    out.push("-p", String(args.port));
  }
  if (args.no_history === true) out.push("--no-history");
  if (typeof args.socks5 === "string" && args.socks5 !== "") out.push("--socks5", args.socks5);
  if (args.quiet === true) out.push("-q");
  return out;
}

function commonArgs(args) {
  return [...connectionArgs(args), ...envFileArgs(args)];
}

/** Validate and serialize env values for a 0600 env-file. Exported for tests. */
export function envFileLines(env) {
  if (env === undefined) return "";
  if (env === null || typeof env !== "object" || Array.isArray(env)) {
    throw new Error("kagari-rexec: env must be an object of string values");
  }
  const lines = [];
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`kagari-rexec: env.${key} is not a valid environment name`);
    }
    if (typeof value !== "string") throw new Error(`kagari-rexec: env.${key} must be a string`);
    if (/[\0\r\n]/.test(value)) {
      throw new Error(`kagari-rexec: env.${key} must not contain NUL, CR, or LF`);
    }
    lines.push(`${key}=${value}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

async function materializeEnv(env) {
  if (env === undefined) return undefined;
  const body = envFileLines(env);
  if (body === "") return undefined;
  const dir = await mkdtemp(join(tmpdir(), "kagari-rexec-"));
  const file = join(dir, "env");
  await writeFile(file, body, { mode: 0o600 });
  return { file, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Build the argv for `rexec <host> run`. Exported for tests. */
export function runArgv(args) {
  const host = hostOf(args);
  const command = stringField(args.command, "command");
  const out = ["--json", host, "run"];
  if (args.sync !== undefined) {
    if (typeof args.sync !== "string" || !args.sync.includes(":")) {
      throw new Error('kagari-rexec: sync must be "local:remote"');
    }
    out.push("--sync", args.sync);
  }
  out.push(...commonArgs(args), "--", command);
  return out;
}

/** Build the argv for `rexec <host> plan`. Exported for tests. */
export function planArgv(args) {
  const host = hostOf(args);
  const command = stringField(args.command, "command");
  return ["--json", host, "plan", ...connectionArgs(args), "--", command];
}

/** Build the argv for `rexec <host> script`. Exported for tests. */
export function scriptArgv(args) {
  const host = hostOf(args);
  const script = stringField(args.script, "script");
  const out = ["--json", host, "script"];
  if (args.interpreter !== undefined) {
    out.push("--interpreter", stringField(args.interpreter, "interpreter"));
  }
  if (args.sync_to !== undefined) out.push("--sync-to", stringField(args.sync_to, "sync_to"));
  out.push(...commonArgs(args), script);
  if (args.args !== undefined) {
    if (!Array.isArray(args.args)) throw new Error("kagari-rexec: args must be an array");
    for (const value of args.args) {
      if (typeof value !== "string") throw new Error("kagari-rexec: args entries must be strings");
    }
    if (args.args.length > 0) out.push("--", ...args.args);
  }
  return out;
}

/** Build the argv for `rexec <host> init`. Exported for tests. */
export function initArgv(args) {
  const host = hostOf(args);
  return ["--json", host, "init", ...commonArgs(args)];
}

/** Build the argv for `rexec <host> python <action>`. Exported for tests. */
export function pythonArgv(args) {
  const host = hostOf(args);
  const action = stringField(args.action, "action");
  if (action !== "install" && action !== "status") {
    throw new Error("kagari-rexec: python action must be install or status");
  }
  return ["--json", host, "python", action, ...commonArgs(args)];
}

/** Build the argv for `rexec list`. Exported for tests. */
export function hostsArgv(args = {}) {
  const out = ["list", "--json"];
  if (args.filter !== undefined) {
    const filters = Array.isArray(args.filter) ? args.filter : [args.filter];
    for (const filter of filters) {
      if (typeof filter !== "string" || filter === "") {
        throw new Error("kagari-rexec: filter entries must be non-empty strings");
      }
      out.push("-f", filter);
    }
  }
  if (args.long === true) out.push("--long");
  return out;
}

/** Build the argv for one `rexec history` subcommand. Exported for tests. */
export function historyArgv(args) {
  const action = stringField(args.action, "action");
  const out = ["history", action];
  if (action === "list") {
    if (args.limit !== undefined) {
      if (!Number.isSafeInteger(args.limit) || args.limit <= 0) {
        throw new Error("kagari-rexec: limit must be a positive integer");
      }
      out.push("-n", String(args.limit));
    }
    if (args.failed === true) out.push("--failed");
    return out;
  }
  if (action === "show" || action === "fetch") {
    const id = stringField(args.id, "id");
    out.push(id);
    if (action === "show") {
      for (const flag of ["stdout", "stderr", "trace", "meta"]) {
        if (args[flag] === true) out.push(`--${flag}`);
      }
    } else {
      out.push("--out", stringField(args.out, "out"));
    }
    return out;
  }
  if (action === "grep") {
    out.push(stringField(args.pattern, "pattern"));
    if (args.output === true) out.push("--output");
    return out;
  }
  if (action === "stats") return out;
  throw new Error("kagari-rexec: action must be one of list, show, grep, stats, fetch");
}

/** Parse the last JSON object on stderr, which is rexec's `--json` summary. */
export function parseSummary(stderr) {
  const lines = String(stderr).trim().split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith("{")) continue;
    try {
      const value = JSON.parse(line);
      return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value
        : undefined;
    } catch {
      // Not the summary line; keep looking at earlier lines.
    }
  }
  return undefined;
}

function parseHosts(stdout) {
  try {
    const value = JSON.parse(String(stdout));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function textOf(value) {
  if (value === undefined) return "";
  return typeof value.text === "string" ? value.text : "";
}

function collected(result) {
  return {
    text: textOf(result),
    truncated: result?.truncated === true,
    ...(typeof result?.spillPath === "string" ? { spillPath: result.spillPath } : {}),
  };
}

function statusLine(value) {
  if (value.aborted === true) return "aborted";
  if (value.timedOut === true) return `timed out after ${value.timeoutMs}ms`;
  if (value.exitCode === null) return `signal ${value.signal ?? "unknown"}`;
  return `exit code: ${value.exitCode}`;
}

function render(value) {
  if (value.kind === "background") return `started background job ${value.jobId}`;
  const parts = [`${statusLine(value)} (${value.durationMs}ms)`];
  if (value.stdout.text !== "") parts.push("", value.stdout.text);
  if (value.stderr.text !== "") parts.push("", "[stderr]", value.stderr.text);
  if (value.summary !== undefined && typeof value.summary.duration_ms === "number") {
    parts.push(
      "",
      `[rexec] ${value.summary.host ?? value.host} exit ${value.summary.exit_code} in ${value.summary.duration_ms}ms`,
    );
  }
  return parts.join("\n");
}

function collectedSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["text", "truncated"],
    properties: {
      text: { type: "string" },
      truncated: { type: "boolean" },
      spillPath: { type: "string" },
    },
  };
}

function foregroundSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: [
      "kind",
      "host",
      "exitCode",
      "signal",
      "timedOut",
      "aborted",
      "timeoutMs",
      "durationMs",
      "stdout",
      "stderr",
    ],
    properties: {
      kind: { type: "string", const: "foreground" },
      host: { type: "string" },
      exitCode: { oneOf: [{ type: "integer" }, { type: "null" }] },
      signal: { oneOf: [{ type: "string" }, { type: "null" }] },
      timedOut: { type: "boolean" },
      aborted: { type: "boolean" },
      timeoutMs: { type: "integer" },
      durationMs: { type: "integer" },
      stdout: collectedSchema(),
      stderr: collectedSchema(),
      summary: { type: "object", additionalProperties: true },
    },
  };
}

function backgroundSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["kind", "host", "jobId"],
    properties: {
      kind: { type: "string", const: "background" },
      host: { type: "string" },
      jobId: { type: "string" },
    },
  };
}

function commandOutput() {
  return { oneOf: [foregroundSchema(), backgroundSchema()] };
}

async function executeLocal(ctx, exec, argv, options) {
  const cwd =
    exec.agent === undefined
      ? process.cwd()
      : await ctx.workingDirectory.ensure(exec.agent, exec.signal);
  const spec = ctx.shell.resolve({
    command: [options.binary, ...argv].map(quote).join(" "),
    workdir: cwd,
    dshEnv: {},
    timeoutMs: options.timeoutMs,
    onExpiry: "kill",
    signal: exec.signal,
  });
  const proc = await ctx.shell.execute(spec);
  const result = await proc.result();
  return {
    text: textOf(result.stdout),
    stderr: textOf(result.stderr),
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut === true,
    aborted: result.aborted === true,
  };
}

async function executeRemote(ctx, exec, argv, options) {
  const agent = exec.agent;
  if (agent === undefined) throw new Error("kagari-rexec: requires a calling agent");
  const cwd = await ctx.workingDirectory.ensure(agent, exec.signal);
  const dshEnv = ctx.shellEnv.collect(exec);
  const sandboxPolicy = ctx.get("sandboxPolicy");
  const policy =
    sandboxPolicy === undefined ? undefined : sandboxPolicy.resolve({ session: agent.session });
  const command = [options.binary, ...argv].map(quote).join(" ");

  if (options.background === true) {
    const jobs = ctx.get("jobs");
    if (jobs === undefined) {
      throw new Error("kagari-rexec: background jobs are unavailable (jobs service missing)");
    }
    const controller = new AbortController();
    let proc;
    const spec = ctx.shell.resolve({
      command,
      workdir: cwd,
      dshEnv,
      onExpiry: "none",
      signal: controller.signal,
      ...(policy === undefined ? {} : { sandboxPolicy: policy }),
    });
    const jobId = jobs.start({
      kind: "kagari",
      label: `rexec ${options.host}`,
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
            proc = await ctx.shell.execute(spec);
            await proc.done;
            return {
              status: proc.status === "killed" ? "killed" : "completed",
              detail:
                proc.status === "killed"
                  ? "local rexec CLI killed; the remote worker may continue"
                  : proc.exitCode === null
                    ? `signal ${proc.signal ?? "unknown"}`
                    : `exit code: ${proc.exitCode}`,
            };
          } catch (error) {
            return {
              status: "failed",
              detail: error instanceof Error ? error.message : String(error),
            };
          } finally {
            await options.cleanup?.();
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
    return { kind: "background", host: options.host, jobId };
  }

  const started = Date.now();
  const spec = ctx.shell.resolve({
    command,
    workdir: cwd,
    dshEnv,
    timeoutMs: options.timeoutMs,
    onExpiry: "kill",
    signal: exec.signal,
    ...(policy === undefined ? {} : { sandboxPolicy: policy }),
  });
  try {
    const proc = await ctx.shell.execute(spec);
    const result = await proc.result();
    const stderr = collected(result.stderr);
    const summary = parseSummary(stderr.text);
    return {
      kind: "foreground",
      host: options.host,
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut === true,
      aborted: result.aborted === true,
      timeoutMs: options.timeoutMs,
      durationMs: Date.now() - started,
      stdout: collected(result.stdout),
      stderr,
      ...(summary === undefined ? {} : { summary }),
    };
  } finally {
    await options.cleanup?.();
  }
}

async function executeWithEnv(args, buildArgv, ctx, exec, options) {
  const env = await materializeEnv(args.env);
  try {
    return await executeRemote(ctx, exec, buildArgv({ ...args, env_file: env?.file }), {
      ...options,
      cleanup: env?.cleanup,
    });
  } catch (error) {
    await env?.cleanup();
    throw error;
  }
}

function planParameters() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      host: { type: "string", description: "SSH alias or user@host[:port]." },
      command: { type: "string", description: "Command to plan on the remote host." },
      port: { type: "integer", description: "Override the SSH port." },
      socks5: { type: "string", description: "SOCKS5 proxy for the first hop." },
      no_history: { type: "boolean", description: "Do not record this run in local history." },
      quiet: { type: "boolean", description: "Suppress progress lines." },
      timeout_ms: {
        type: "integer",
        description: "Deadline in milliseconds (default 600000, maximum 3600000).",
      },
    },
    required: ["host", "command"],
  };
}

function remoteParameters(withBackground) {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      host: { type: "string", description: "SSH alias or user@host[:port]." },
      command: { type: "string", description: "Command to run on the remote host." },
      sync: { type: "string", description: 'Optional "local:remote" path to sync before running.' },
      port: { type: "integer", description: "Override the SSH port." },
      env: { type: "object", description: "Extra remote environment variables." },
      env_files: {
        type: "array",
        items: { type: "string" },
        description: "Local KEY=VALUE files passed with --env-file.",
      },
      socks5: { type: "string", description: "SOCKS5 proxy for the first hop." },
      no_history: { type: "boolean", description: "Do not record this run in local history." },
      quiet: { type: "boolean", description: "Suppress progress lines." },
      ...(withBackground
        ? {
            background: {
              type: "boolean",
              description: "Run as a background job; collect with job_output.",
            },
          }
        : {}),
      timeout_ms: {
        type: "integer",
        description: "Foreground deadline in milliseconds (default 600000, maximum 3600000).",
      },
    },
    required: ["host", "command"],
  };
}

function scriptParameters() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      host: { type: "string", description: "SSH alias or user@host[:port]." },
      script: { type: "string", description: "Local script path to upload and run." },
      args: { type: "array", items: { type: "string" }, description: "Arguments after --." },
      interpreter: { type: "string", description: "Override the auto-detected interpreter." },
      sync_to: { type: "string", description: "Remote directory for the uploaded script." },
      port: { type: "integer", description: "Override the SSH port." },
      env: { type: "object", description: "Extra remote environment variables." },
      env_files: {
        type: "array",
        items: { type: "string" },
        description: "Local KEY=VALUE files passed with --env-file.",
      },
      socks5: { type: "string", description: "SOCKS5 proxy for the first hop." },
      no_history: { type: "boolean", description: "Do not record this run in local history." },
      quiet: { type: "boolean", description: "Suppress progress lines." },
      background: {
        type: "boolean",
        description: "Run as a background job; collect with job_output.",
      },
      timeout_ms: {
        type: "integer",
        description: "Foreground deadline in milliseconds (default 600000, maximum 3600000).",
      },
    },
    required: ["host", "script"],
  };
}

function setupParameters() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      host: { type: "string", description: "SSH alias or user@host[:port]." },
      port: { type: "integer", description: "Override the SSH port." },
      socks5: { type: "string", description: "SOCKS5 proxy for the first hop." },
      no_history: { type: "boolean", description: "Do not record this run in local history." },
      quiet: { type: "boolean", description: "Suppress progress lines." },
      timeout_ms: {
        type: "integer",
        description: "Deadline in milliseconds (default 600000, maximum 3600000).",
      },
    },
    required: ["host"],
  };
}

export function apply(ctx, config = {}) {
  const bin = binary(config);
  const defaultTimeout = positive(
    config.defaultTimeoutMs,
    DEFAULT_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
    "defaultTimeoutMs",
  );
  const maxTimeout = positive(
    config.maxTimeoutMs,
    MAX_TIMEOUT_MS,
    Number.MAX_SAFE_INTEGER,
    "maxTimeoutMs",
  );
  if (defaultTimeout > maxTimeout) {
    throw new Error("kagari-rexec: defaultTimeoutMs exceeds maxTimeoutMs");
  }
  const requireApproval = config.requireApproval !== false;

  ctx.effect(
    () =>
      ctx.on("tools/pre-execute", async (exec, next) => {
        if (!requireApproval) return next();
        if (exec.name !== "rexec_run" && exec.name !== "rexec_script") return next();
        const host =
          exec.arguments !== null && typeof exec.arguments === "object"
            ? exec.arguments.host
            : undefined;
        return {
          kind: "ask",
          reason: `rexec will execute a remote command on ${typeof host === "string" ? host : "the host"}`,
        };
      }),
    "kagari-rexec.pre-execute",
  );

  ctx.effect(
    () =>
      ctx.on("tools/pre-execute", async (exec, next) => {
        if (!requireApproval) return next();
        if (exec.name === "rexec_history") {
          if (exec.arguments?.action !== "fetch") return next();
          return {
            kind: "ask",
            reason: "rexec history fetch writes a worker log into the session workspace",
          };
        }
        if (exec.name !== "rexec_init" && exec.name !== "rexec_python") return next();
        const args = exec.arguments;
        if (exec.name === "rexec_python" && args?.action === "status") return next();
        const host = args !== null && typeof args === "object" ? args.host : undefined;
        return {
          kind: "ask",
          reason: `rexec will modify remote dependencies on ${typeof host === "string" ? host : "the host"}`,
        };
      }),
    "kagari-rexec.pre-execute-setup",
  );

  ctx.tools.register({
    name: "rexec_hosts",
    description:
      "List SSH hosts known to rexec (Include-expanded ssh config), optionally filtered. Read-only.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        filter: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Case-insensitive substring or glob over alias/host/user/description.",
        },
        long: { type: "boolean", description: "Include user and identity columns." },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["hosts", "text"],
        properties: {
          hosts: { type: "array", items: { type: "object", additionalProperties: true } },
          text: { type: "string" },
        },
      },
      render: (_args, value) => [{ type: "text", text: value.text || "(no hosts)" }],
    },
    presentCall: () => ({ card: "generic", title: "List rexec hosts" }),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const result = await executeLocal(ctx, exec, hostsArgv(args), {
        binary: bin,
        timeoutMs: 60_000,
      });
      if (result.exitCode !== 0)
        throw new Error(result.stderr || `rexec list exited ${result.exitCode}`);
      return { hosts: parseHosts(result.text), text: result.text };
    },
  });

  ctx.tools.register({
    name: "rexec_history",
    description:
      "Inspect local rexec run history: list, show, grep, stats, or fetch a remote worker log. All actions are read-only except fetch, which writes one artifact inside the session working directory.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["list", "show", "grep", "stats", "fetch"],
          description: "History subcommand.",
        },
        id: { type: "string", description: "Run id for show/fetch." },
        pattern: { type: "string", description: "Substring for grep." },
        limit: { type: "integer", description: "Maximum rows for list." },
        failed: { type: "boolean", description: "List only failed runs." },
        stdout: { type: "boolean", description: "Show the stdout artifact." },
        stderr: { type: "boolean", description: "Show the stderr artifact." },
        trace: { type: "boolean", description: "Show the trace artifact." },
        meta: { type: "boolean", description: "Show the meta artifact." },
        output: { type: "boolean", description: "Grep captured command output too." },
        out: { type: "string", description: "Destination for fetch." },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: { text: { type: "string" } },
      },
      render: (_args, value) => [{ type: "text", text: value.text || "(no history)" }],
    },
    presentCall: (args) => ({
      card: "generic",
      title: `rexec history ${args?.action ?? ""}`.trim(),
    }),
    isConcurrencySafe: (args) => args?.action !== "fetch",
    async execute(args, exec) {
      let nextArgs = args;
      if (args.action === "fetch") {
        if (exec.agent === undefined) {
          throw new Error("kagari-rexec: history fetch requires a calling agent");
        }
        const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
        const target = await ctx.fs.resolve(args.out, { cwd, signal: exec.signal });
        const path = ctx.fs.processPath(target);
        const inside = relative(cwd, path);
        if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
          throw new Error(
            "kagari-rexec: history fetch out must stay inside the session working directory",
          );
        }
        nextArgs = { ...args, out: path };
      }
      const result = await executeLocal(ctx, exec, historyArgv(nextArgs), {
        binary: bin,
        timeoutMs: 60_000,
      });
      if (result.exitCode !== 0)
        throw new Error(result.stderr || `rexec history exited ${result.exitCode}`);
      return { text: result.text };
    },
  });

  ctx.tools.register({
    name: "rexec_init",
    description:
      "Check and install rexec's remote dependencies (rsync, sh) on a host. Mutates the remote host and requires approval.",
    parameters: setupParameters(),
    output: {
      schema: commandOutput(),
      render: (_args, value) => [{ type: "text", text: render(value) }],
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Init rexec on ${typeof args?.host === "string" ? args.host : "host"}`,
    }),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const host = stringField(args.host, "host");
      const timeoutMs = positive(args.timeout_ms, defaultTimeout, maxTimeout, "timeout_ms");
      return executeRemote(ctx, exec, initArgv(args), { binary: bin, host, timeoutMs });
    },
  });

  ctx.tools.register({
    name: "rexec_python",
    description:
      "Inspect or install rexec's bundled CPython runtime on a Linux remote. status is read-only; install mutates the host and requires approval.",
    parameters: {
      ...setupParameters(),
      properties: {
        ...setupParameters().properties,
        action: {
          type: "string",
          enum: ["install", "status"],
          description: "Runtime action.",
        },
      },
      required: ["host", "action"],
    },
    output: {
      schema: commandOutput(),
      render: (_args, value) => [{ type: "text", text: render(value) }],
    },
    presentCall: (args) => ({
      card: "generic",
      title:
        `rexec python ${args?.action ?? ""} on ${typeof args?.host === "string" ? args.host : "host"}`.trim(),
    }),
    isConcurrencySafe: (args) => args?.action === "status",
    async execute(args, exec) {
      const host = stringField(args.host, "host");
      const timeoutMs = positive(args.timeout_ms, defaultTimeout, maxTimeout, "timeout_ms");
      return executeRemote(ctx, exec, pythonArgv(args), { binary: bin, host, timeoutMs });
    },
  });

  ctx.tools.register({
    name: "rexec_plan",
    description:
      "Dry-run a rexec command: resolve the host/route, decide the worker deploy, and print the exact launch command without executing or deploying anything.",
    parameters: planParameters(),
    output: {
      schema: commandOutput(),
      render: (_args, value) => [{ type: "text", text: render(value) }],
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Plan rexec on ${typeof args?.host === "string" ? args.host : "host"}`,
    }),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const host = stringField(args.host, "host");
      const timeoutMs = positive(args.timeout_ms, defaultTimeout, maxTimeout, "timeout_ms");
      return executeRemote(ctx, exec, planArgv(args), { binary: bin, host, timeoutMs });
    },
  });

  ctx.tools.register({
    name: "rexec_run",
    description:
      "Run a command on a remote host through rexec, optionally syncing a local path first. Remote execution requires approval. Use background for long runs and collect with job_output.",
    parameters: remoteParameters(true),
    output: {
      schema: commandOutput(),
      render: (_args, value) => [{ type: "text", text: render(value) }],
    },
    presentCall: (args) => ({
      card: "generic",
      title: `rexec run on ${typeof args?.host === "string" ? args.host : "host"}`,
      ...(typeof args?.command === "string"
        ? { content: [{ type: "text", text: args.command }] }
        : {}),
    }),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const host = stringField(args.host, "host");
      const timeoutMs = positive(args.timeout_ms, defaultTimeout, maxTimeout, "timeout_ms");
      return executeWithEnv(args, runArgv, ctx, exec, {
        binary: bin,
        host,
        timeoutMs,
        background: args.background === true,
      });
    },
  });

  ctx.tools.register({
    name: "rexec_script",
    description:
      "Upload a local script through rexec and run it on a remote host. The interpreter is auto-detected; remote execution requires approval.",
    parameters: scriptParameters(),
    output: {
      schema: commandOutput(),
      render: (_args, value) => [{ type: "text", text: render(value) }],
    },
    presentCall: (args) => ({
      card: "generic",
      title: `rexec script on ${typeof args?.host === "string" ? args.host : "host"}`,
      ...(typeof args?.script === "string"
        ? { content: [{ type: "text", text: args.script }] }
        : {}),
    }),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const host = stringField(args.host, "host");
      const timeoutMs = positive(args.timeout_ms, defaultTimeout, maxTimeout, "timeout_ms");
      return executeWithEnv(args, scriptArgv, ctx, exec, {
        binary: bin,
        host,
        timeoutMs,
        background: args.background === true,
      });
    },
  });
}
