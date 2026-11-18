/**
 * The `shell` tool: run one command or one script on a configured host.
 *
 * Local shell execution belongs to the native `bash` tool. This surface exists
 * only for a named host; both call the same `ctx.shell` executor for local work,
 * but keeping the remote entry separate avoids a second local tool and a second
 * admission path. A single local script is uploaded inside this call;
 * directories and workspaces are the caller's sync responsibility.
 */
import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ShellRunResult } from "@deepseek-ai/dsh-shell";

import type { ShelloutHosts } from "./host-service.js";
import { runInTty } from "./tty.js";

/** What the tool needs from the plugin to reach a host. */
export interface ShellToolOptions {
  /** Shared host bindings. */
  readonly hosts: ShelloutHosts;
  /**
   * Resolve and read a local script through the harness fs service before it
   * is uploaded. Reading the path directly would bypass the fs policy that
   * governs every other file access.
   */
  readonly readScript: (
    path: string,
    exec: { readonly agent?: unknown; readonly signal: AbortSignal },
  ) => Promise<{ readonly path: string; readonly bytes: Uint8Array }>;
}

/** Quote one word for a POSIX shell. */
function quote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

/** Command line for one uploaded script. */
function scriptCommand(path: string, args: readonly string[] | undefined): string {
  return ["bash", quote(path), ...(args ?? []).map(quote)].join(" ");
}

/** Render one finished command the way the model reads it. */
function render(host: string, result: ShellRunResult, path?: "runner" | "ssh"): string {
  const header = [
    `host: ${host}${path === "ssh" ? "  path: ssh (no runner there)" : ""}`,
    `exit: ${result.exitCode ?? "null"}${result.signal === null ? "" : ` (signal ${result.signal})`}`,
    ...(result.timedOut ? ["timedOut: true"] : []),
  ].join("  ");
  const parts = [header];
  if (result.stdout.text.length > 0) parts.push(`stdout:\n${result.stdout.text}`);
  if (result.stderr.text.length > 0) parts.push(`stderr:\n${result.stderr.text}`);
  if (result.stdout.truncated) parts.push("stdout was truncated");
  if (result.stderr.truncated) parts.push("stderr was truncated");
  return parts.join("\n");
}

/**
 * Register the remote tool once the plugin is mounted.
 * @param ctx - owning context.
 * @param options - shared host bindings and the fs-mediated script reader.
 */
export async function registerShellTool(ctx: Context, options: ShellToolOptions): Promise<void> {
  ctx.inject(["tools"], (scope) => {
    scope.tools.register(
      defineTool({
        name: "shell",
        description:
          "Run one shell command or one local script on a configured host and return its exit code with the full captured output. host is required; use the bash tool for local commands. The remote command keeps running there if the runner connection drops, and a later call can read the same result; a direct-ssh host has no adoption. host must be one of the configured aliases. A single local script is uploaded automatically; multi-file workspaces must be synced by the caller with bash/rsync.",
        parameters: {
          host: {
            type: "string",
            required: true,
            description: "Configured host alias.",
          },
          command: { type: "string", description: "Shell command line to run." },
          script: {
            type: "string",
            description:
              "Local single script to run. Uploaded automatically; do not use for a directory or workspace.",
          },
          args: {
            type: "array",
            items: { type: "string" },
            description: "Arguments appended to the script command; requires script.",
          },
          cwd: {
            type: "string",
            description: "Existing working directory on the host; defaults to the host default.",
          },
          timeout_ms: {
            type: "number",
            description: "Deadline in milliseconds; the executor caps it.",
          },
          tty: {
            type: "boolean",
            description:
              "Attach a terminal on the host, for programs that need one (interactive prompts, TUIs). Output arrives as one merged stream with control sequences, and a terminal run is bound to this call: it is not indexed, cannot be adopted after the connection drops, and cannot use a runner-managed uploaded script after cleanup. Defaults to false, which keeps stdout and stderr separate.",
          },
        },
        output: {
          schema: { type: "string" },
          render: (_args, value) => [{ type: "text", text: value }],
        },
        async execute(args, exec) {
          exec.signal.throwIfAborted();
          if (args.command === undefined && args.script === undefined) {
            throw new Error("shell: provide command or script");
          }
          if (args.command !== undefined && args.script !== undefined) {
            throw new Error("shell: command and script are mutually exclusive");
          }
          if (args.args !== undefined && args.script === undefined) {
            throw new Error("shell: args requires script");
          }
          const host = args.host;
          if (args.tty === true) {
            const resolved =
              args.script === undefined ? undefined : await options.readScript(args.script, exec);
            const script =
              resolved === undefined
                ? undefined
                : await options.hosts.upload(host, resolved.path, {
                    bytes: resolved.bytes,
                    timeoutMs: Math.min(args.timeout_ms ?? 60_000, options.hosts.maxTimeoutMs),
                    signal: exec.signal,
                  });
            const command =
              script === undefined
                ? args.command!
                : scriptCommand(script.path, args.args as readonly string[] | undefined);
            try {
              const result = await runInTty(
                {
                  command,
                  ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
                  ...(args.timeout_ms === undefined
                    ? {}
                    : { timeoutMs: Math.min(args.timeout_ms, options.hosts.maxTimeoutMs) }),
                  ...(exec.signal === undefined ? {} : { signal: exec.signal }),
                },
                options.hosts.entryFor(host),
              );
              const header = [
                `host: ${host}  tty: true  merged: true`,
                `exit: ${result.exitCode ?? "null"}${result.signal === null ? "" : ` (signal ${result.signal})`}`,
                ...(result.timedOut ? ["timedOut: true"] : []),
              ].join("  ");
              return `${header}\n${result.output}`;
            } finally {
              await script?.cleanup();
            }
          }
          const resolved =
            args.script === undefined ? undefined : await options.readScript(args.script, exec);
          const script =
            resolved === undefined
              ? undefined
              : await options.hosts.upload(host, resolved.path, {
                  bytes: resolved.bytes,
                  timeoutMs: Math.min(args.timeout_ms ?? 60_000, options.hosts.maxTimeoutMs),
                  signal: exec.signal,
                });
          const command =
            script === undefined
              ? args.command!
              : scriptCommand(script.path, args.args as readonly string[] | undefined);
          try {
            const path = await options.hosts.pathFor(host);
            const execution = await options.hosts.execute(host, {
              command,
              ...(args.cwd === undefined ? {} : { workdir: args.cwd }),
              ...(args.timeout_ms === undefined ? {} : { timeoutMs: args.timeout_ms }),
              ...(exec.signal === undefined ? {} : { signal: exec.signal }),
            });
            return render(host, await execution.result(), path);
          } finally {
            await script?.cleanup();
          }
        },
      }),
    );
  });
}
