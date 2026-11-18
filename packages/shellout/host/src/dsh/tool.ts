/**
 * The `shell` tool: run one command or one script on this machine or on a
 * configured host.
 *
 * The result is the same either way, so a command that ran remotely reads like
 * one that ran locally. A host the deployment did not configure is refused with
 * its closest names rather than attempted. A single local script is uploaded to
 * the host inside this call; directories and workspaces are the caller's sync
 * responsibility and stay outside the execution core.
 */
import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ShellRunResult } from "@deepseek-ai/dsh-shell";

import type { ShelloutExecutor } from "./provider.js";
import type { ShelloutHosts } from "./host-service.js";
import { runInTty } from "./tty.js";

/** What the tool needs from the plugin to reach a host. */
export interface ShellToolOptions {
  /** Handler bound to the local runner. */
  readonly local: ShelloutExecutor;
  /** Shared host bindings. */
  readonly hosts: ShelloutHosts;
  /**
   * Resolve and read a local script through the harness fs service before it
   * is uploaded. Required for remote scripts: reading the path directly would
   * bypass the fs policy that governs every other file access.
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

/** Command line for one local or uploaded script. */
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
 * Register the tool once the plugin is mounted.
 * @param ctx - owning context.
 * @param options - local handler and shared host bindings.
 */
export async function registerShellTool(ctx: Context, options: ShellToolOptions): Promise<void> {
  ctx.inject(["tools"], (scope) => {
    scope.tools.register(
      defineTool({
        name: "shell",
        description:
          "Run one shell command or one local script and return its exit code with the full captured output. Without host it runs on this machine through the same supervised runner as the bash tool. With host it runs on that configured host: the command keeps running there even if this connection drops, and a later call reads the same result. host must be one of the configured aliases; an unknown name is answered with the closest configured ones. A single local script is uploaded automatically; multi-file workspaces must be synced by the caller with bash/rsync.",
        parameters: {
          command: { type: "string", description: "Shell command line to run." },
          script: {
            type: "string",
            description:
              "Local single script to run. Uploaded automatically for a remote host; do not use for a directory or workspace.",
          },
          args: {
            type: "array",
            items: { type: "string" },
            description: "Arguments appended to the script command; requires script.",
          },
          host: {
            type: "string",
            description: "Configured host alias; omit to run locally.",
          },
          remote_host: {
            type: "string",
            description: "Compatibility alias for host.",
          },
          cwd: {
            type: "string",
            description: "Working directory; defaults to the local workspace or the host default.",
          },
          timeout_ms: {
            type: "number",
            description: "Deadline in milliseconds; the executor caps it.",
          },
          tty: {
            type: "boolean",
            description:
              "Attach a terminal, for programs that need one (interactive prompts, TUIs). Output arrives as one merged stream with control sequences, and a terminal run is bound to this call: it is not indexed, cannot be adopted after the connection drops, and cannot use a runner-managed uploaded script after cleanup. Defaults to false, which keeps stdout and stderr separate.",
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
          const host = args.host ?? args.remote_host;
          if (
            args.remote_host !== undefined &&
            args.host !== undefined &&
            args.host !== args.remote_host
          ) {
            throw new Error("shell: host and remote_host disagree");
          }
          if (args.tty === true) {
            const resolved =
              args.script === undefined || host === undefined
                ? undefined
                : await options.readScript(args.script, exec);
            const script =
              args.script === undefined
                ? undefined
                : resolved === undefined
                  ? { path: args.script, cleanup: async () => {} }
                  : await options.hosts.upload(host!, resolved.path, {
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
                host === undefined ? undefined : options.hosts.entryFor(host),
              );
              const header = [
                `host: ${host ?? "local"}  tty: true  merged: true`,
                `exit: ${result.exitCode ?? "null"}${result.signal === null ? "" : ` (signal ${result.signal})`}`,
                ...(result.timedOut ? ["timedOut: true"] : []),
              ].join("  ");
              return `${header}\n${result.output}`;
            } finally {
              await script?.cleanup();
            }
          }
          if (host === undefined) {
            if (args.script !== undefined) {
              const request = {
                command: scriptCommand(args.script, args.args as readonly string[] | undefined),
                ...(args.cwd === undefined ? {} : { workdir: args.cwd }),
                ...(args.timeout_ms === undefined
                  ? {}
                  : {
                      timeoutMs: Math.min(
                        args.timeout_ms,
                        options.local.configuration.local.maxTimeoutMs,
                      ),
                    }),
                ...(exec.signal === undefined ? {} : { signal: exec.signal }),
              } as const;
              const execution = await options.local.execute(options.local.resolve(request));
              return render("local", await execution.result());
            }
            const request = {
              command: args.command!,
              ...(args.cwd === undefined ? {} : { workdir: args.cwd }),
              ...(args.timeout_ms === undefined
                ? {}
                : {
                    timeoutMs: Math.min(
                      args.timeout_ms,
                      options.local.configuration.local.maxTimeoutMs,
                    ),
                  }),
              ...(exec.signal === undefined ? {} : { signal: exec.signal }),
            } as const;
            const execution = await options.local.execute(options.local.resolve(request));
            return render("local", await execution.result());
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
