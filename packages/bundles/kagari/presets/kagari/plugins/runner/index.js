/**
 * `kagari-runner` — python/node script execution with a durable scratch file.
 *
 * The script is written under `<dsh-home>/scratch/<session>/<call>.<ext>` before
 * execution, so it is reproducible and auditable, and it never lands in the
 * directory being worked on: writing it beside the project left an untracked
 * `.kagari/` in every repository the runner touched. Execution keeps the
 * session working directory unless `cwd` says otherwise, so relative paths in a
 * script resolve where the caller expects.
 *
 * Foreground calls are bounded (default 60s, max 10min); `background: true`
 * routes the process through the jobs registry, where job_output/job_kill and
 * the registry's log-only settlement record apply.
 */

export const name = "kagari-runner";

import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const inject = ["tools", "fs", "shell", "shellEnv", "workingDirectory"];

/** Root for durable scratch scripts: never inside a working directory. */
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
    properties: {
      code: {
        type: "string",
        description: "Complete script source. It is written to a scratch file before execution.",
      },
      description: {
        type: "string",
        description: "Short label for the job and the scratch filename.",
      },
      cwd: {
        type: "string",
        description: "Working directory; relative paths resolve from the session workspace.",
      },
      timeout_ms: {
        type: "integer",
        description: "Foreground deadline in milliseconds (default 60000, capped at 600000).",
      },
      background: {
        type: "boolean",
        description: "Route the process through the jobs registry and return a job id.",
      },
    },
    required: ["code"],
  };
}

function toolDefinition(ctx, language) {
  const ext = language === "python" ? "py" : "mjs";
  const interpreter = language === "python" ? "python3" : "node";
  return {
    name: language,
    description:
      `Write a ${language} script to a durable scratch file and execute it. ` +
      "Use this instead of a long inline shell command: the script is reproducible and auditable. " +
      "Foreground calls are bounded; background: true starts a managed job.",
    parameters: parameters(),
    output: {
      schema: outputSchema(),
      render: (_args, value) => [{ type: "text", text: render(value) }],
      presentationMeta: (_args, value) => ({ path: value.path, cwd: value.cwd }),
    },
    presentCall(args) {
      const background = args?.background === true;
      const code =
        typeof args?.code === "string" && args.code !== ""
          ? [
              {
                type: "text",
                text: args.code.length > 600 ? `${args.code.slice(0, 600)}…` : args.code,
              },
            ]
          : undefined;
      return {
        card: "generic",
        title: `Run ${language}${background ? " in background" : ""}`,
        ...(code === undefined ? {} : { content: code }),
      };
    },
    presentResult(_args, result) {
      if (result.isError) return undefined;
      return { card: "generic", title: `${language} finished`, content: result.content };
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (typeof args.code !== "string" || args.code.trim() === "") {
        throw new Error(`${language}: code must be a non-empty string`);
      }
      const agent = exec.agent;
      if (agent === undefined) throw new Error(`${language}: requires a calling agent`);

      let cwd = await ctx.workingDirectory.ensure(agent, exec.signal);
      if (typeof args.cwd === "string" && args.cwd !== "") {
        const target = await ctx.fs.resolve(args.cwd, { cwd, signal: exec.signal });
        cwd = ctx.fs.processPath(target);
      }

      const label =
        typeof args.description === "string" && args.description.trim() !== ""
          ? args.description.trim()
          : `${language} script`;
      const dir = join(scratchRoot(), safeSegment(agent.session.header.id));
      await mkdir(dir, { recursive: true });
      const target = await ctx.fs.resolve(join(dir, `${safeSegment(exec.callId)}.${ext}`), {
        cwd,
        signal: exec.signal,
      });
      const sandboxPolicy = ctx.get("sandboxPolicy");
      const policy =
        sandboxPolicy === undefined ? undefined : sandboxPolicy.resolve({ session: agent.session });
      // Written through the filesystem seam so the sandbox policy still governs
      // it; only the location moved out of the working directory.
      await ctx.fs.writeText(target, args.code, undefined, exec.signal, policy);
      const processPath = ctx.fs.processPath(target);

      const dshEnv = ctx.shellEnv.collect(exec);
      const timeoutMs =
        typeof args.timeout_ms === "number" && args.timeout_ms > 0
          ? Math.min(args.timeout_ms, MAX_TIMEOUT_MS)
          : DEFAULT_TIMEOUT_MS;
      const request = {
        command: `${interpreter} ${quote(processPath)}`,
        workdir: cwd,
        dshEnv,
        ...(policy === undefined ? {} : { sandboxPolicy: policy }),
      };

      if (args.background === true) {
        const jobs = ctx.get("jobs");
        if (jobs === undefined)
          throw new Error(`${language}: background jobs are unavailable (jobs service missing)`);
        const controller = new AbortController();
        let proc;
        const spec = ctx.shell.resolve({ ...request, onExpiry: "none", signal: controller.signal });
        const jobId = jobs.start({
          kind: "kagari",
          label: `${label} (${interpreter})`,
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
                    proc.exitCode === null
                      ? `signal ${proc.signal ?? "unknown"}`
                      : `exit code: ${proc.exitCode}`,
                };
              } catch (error) {
                return {
                  status: "failed",
                  detail: error instanceof Error ? error.message : String(error),
                };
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
        return { kind: "background", jobId, path: processPath, cwd };
      }

      const spec = ctx.shell.resolve({
        ...request,
        timeoutMs,
        onExpiry: "kill",
        signal: exec.signal,
      });
      const proc = await ctx.shell.execute(spec);
      const result = await proc.result();
      return {
        kind: "foreground",
        path: processPath,
        cwd,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        aborted: result.aborted,
        timeoutMs: result.timeoutMs,
        stdout: {
          text: textOf(result.stdout),
          truncated: result.stdout.truncated === true,
          ...(result.stdout.spillPath === undefined ? {} : { spillPath: result.stdout.spillPath }),
        },
        stderr: {
          text: textOf(result.stderr),
          truncated: result.stderr.truncated === true,
          ...(result.stderr.spillPath === undefined ? {} : { spillPath: result.stderr.spillPath }),
        },
      };
    },
  };
}

export function apply(ctx) {
  ctx.tools.register(toolDefinition(ctx, "python"));
  ctx.tools.register(toolDefinition(ctx, "node"));
}
