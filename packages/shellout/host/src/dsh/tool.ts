/**
 * The `shell` tool: run one command or one script on a configured host.
 *
 * Local shell execution belongs to the native `bash` tool. This surface exists
 * only for a named host; the controller's service owns installation, the
 * per-command supervisor, retries, and rendering.
 */
import { randomUUID } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { SupRunRequest, SupRunResponse } from "dsh-shellout-protocol";
import { ShelloutRpcError } from "../core/client.js";

import type { ShelloutHosts } from "./host-service.js";

/** What the tool needs from the plugin to reach a host. */
export interface ShellToolOptions {
  /** Shared host bindings. */
  readonly hosts: ShelloutHosts;
  /**
   * Resolve and read a local script through the harness fs service before it
   * is sent. Reading the path directly would bypass the fs policy that governs
   * every other file access.
   */
  readonly readScript: (
    path: string,
    exec: { readonly agent?: unknown; readonly signal: AbortSignal },
  ) => Promise<{ readonly path: string; readonly bytes: Uint8Array }>;
}

/** Render one finished command the way the model reads it. */
function render(host: string, result: SupRunResponse, tmux: boolean): string {
  const header = [
    `host: ${host}${tmux ? "  tmux: true" : ""}`,
    `exit: ${result.exitCode ?? "null"}${result.signal === null ? "" : ` (signal ${result.signal})`}`,
    ...(result.timedOut ? ["timedOut: true"] : []),
  ].join("  ");
  const parts = [header];
  if (result.stdout.length > 0) parts.push(`stdout:\n${result.stdout}`);
  if (result.stderr.length > 0) parts.push(`stderr:\n${result.stderr}`);
  if (result.truncated) parts.push("output was truncated");
  return parts.join("\n");
}

/** Quote one word for a POSIX shell. */
function quote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

/** Remove carrier vocabulary from a structured service message. */
function publicMessage(message: string): string {
  return message
    .replaceAll(/\b(dsh-runner-)?sup\b/g, "execution helper")
    .replaceAll(/jobs\/[A-Za-z0-9._-]+\//g, "")
    .replaceAll(/\bstate=/g, "");
}

/** Render a structured failure with one runnable alternative. */
function renderFailure(
  host: string,
  error: unknown,
  alternative: { readonly command?: string; readonly script?: string },
): string {
  const phase = error instanceof ShelloutRpcError ? (error.phase ?? "transport") : "transport";
  const message = error instanceof Error ? error.message : String(error);
  const lines = [`host: ${host}  phase: ${phase}`, "exit: null", publicMessage(message)];
  if (alternative.command !== undefined) {
    lines.push(
      "alternative (run it yourself with the bash tool):",
      `  ssh ${host} ${quote(alternative.command)}`,
    );
  } else if (alternative.script !== undefined) {
    lines.push(
      "alternative (run it yourself with the bash tool):",
      `  ssh ${host} 'bash -s' < ${quote(alternative.script)}`,
    );
  }
  return lines.join("\n");
}

/// Execution facts the background path needs from the tool call.
interface ShellJobExec {
  readonly agent?: { readonly id?: string };
  readonly callId?: string;
  readonly rootCallId?: string;
}

/// The slice of `ctx.jobs` this module uses.
interface JobRegistry {
  start(spec: {
    kind: string;
    label: string;
    owner?: string;
    toolCall?: { callId?: string; rootCallId?: string };
    output: readonly {
      channel: string;
      read: (from: number) => { text: string; nextOffset: number; lossy: boolean };
    }[];
    run: (job: { readonly id: string; updateProgress: (line: string) => void }) => {
      cancel: () => void;
      done: Promise<{ status: string; detail: string }>;
    };
  }): string;
}

/** Default per-channel retained tail cap (1 MiB of characters). */
export const MAX_STREAM_BUFFER_CHARS = 1024 * 1024;

/** Bounded tail ring buffer for streaming remote job output. */
export class BoundedStreamBuffer {
  readonly #maxChars: number;
  #text = "";
  #baseOffset = 0;

  constructor(maxChars = MAX_STREAM_BUFFER_CHARS) {
    this.#maxChars = maxChars;
  }

  /** Total logical characters appended since creation. */
  get totalChars(): number {
    return this.#baseOffset + this.#text.length;
  }

  /** Append decoded text, retaining at most `maxChars` trailing characters. */
  append(chunk: string): void {
    if (chunk.length === 0) return;
    const combinedLen = this.#text.length + chunk.length;
    if (combinedLen <= this.#maxChars) {
      this.#text += chunk;
      return;
    }
    const dropped = combinedLen - this.#maxChars;
    this.#baseOffset += dropped;
    if (chunk.length >= this.#maxChars) {
      this.#text = chunk.slice(chunk.length - this.#maxChars);
    } else {
      this.#text = this.#text.slice(dropped) + chunk;
    }
  }

  /** Read unread output from logical character offset `from`. */
  read(from: number): {
    readonly text: string;
    readonly nextOffset: number;
    readonly lossy: boolean;
  } {
    const endOffset = this.#baseOffset + this.#text.length;
    const lossy = from < this.#baseOffset;
    const start = Math.max(0, from - this.#baseOffset);
    return {
      text: this.#text.slice(start),
      nextOffset: endOffset,
      lossy,
    };
  }
}

/** Human byte size for the progress line. */
function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/** Elapsed time as `2m14s` / `41s`. */
function elapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  return minutes === 0 ? `${total}s` : `${minutes}m${String(total % 60).padStart(2, "0")}s`;
}

/**
 * Start a run and track it as a job.
 *
 * The controller answers `supStart` immediately, so the caller gets a job id
 * instead of a blocking RPC. Everything after that is polling: `supRead` takes
 * a caller-held cursor and can block for up to `waitMs` on the target, so a
 * quiet run costs one round trip per window instead of a spin.
 *
 * A transport failure never settles the job: the run keeps going on the target
 * regardless of this side, and settling on a lost connection would report a
 * completion that did not happen. Failures back off and the loop keeps trying.
 */
async function startBackground(
  ctx: Context,
  options: ShellToolOptions,
  args: { readonly host: string },
  request: Omit<SupRunRequest, "host" | "cwd" | "runId"> & {
    readonly cwd?: string;
    readonly timeoutMs: number;
  },
  runId: string,
  exec: ShellJobExec,
): Promise<string> {
  const jobs = ctx.get("jobs") as JobRegistry | undefined;
  if (jobs === undefined) {
    throw new Error("shell: background requires the job registry");
  }
  const owner = exec.agent?.id;
  /** Both streams, bounded to a trailing ring window. Offsets are character offsets. */
  const streams = {
    stdout: new BoundedStreamBuffer(),
    stderr: new BoundedStreamBuffer(),
  };
  let cancelled = false;
  const startedAt = Date.now();

  const readJobStream = (from: number, channel: "stdout" | "stderr") => streams[channel].read(from);

  const jobId = jobs.start({
    kind: "shell",
    label: `${args.host}: ${(request.command ?? request.script ?? "").slice(0, 60)}`,
    ...(owner === undefined ? {} : { owner }),
    ...(exec.callId === undefined
      ? {}
      : { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId } }),
    output: [
      { channel: "stdout", read: (from: number) => readJobStream(from, "stdout") },
      { channel: "stderr", read: (from: number) => readJobStream(from, "stderr") },
    ],
    run: (job) => {
      const watchAbort = new AbortController();
      const done = (async (): Promise<{ status: string; detail: string }> => {
        try {
          await options.hosts.startOn(
            args.host,
            { ...request, runId },
            { ...(owner === undefined ? {} : { owner }), jobRef: job.id },
          );
        } catch (error: unknown) {
          return {
            status: "failed",
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        let failures = 0;
        let final:
          | {
              readonly exitCode: number | null;
              readonly signal: string | null;
              readonly timedOut: boolean;
            }
          | undefined;
        const offsets = { stdout: 0, stderr: 0 };
        const settled = new Set<"stdout" | "stderr">();
        const decoders = {
          stdout: new TextDecoder(),
          stderr: new TextDecoder(),
        };
        const decode = (
          stream: "stdout" | "stderr",
          part: { readonly dataBase64: string; readonly settled: boolean },
        ): string => {
          const chunk = Buffer.from(part.dataBase64, "base64");
          let text = decoders[stream].decode(chunk, { stream: !part.settled });
          if (part.settled) text += decoders[stream].decode();
          return text;
        };
        const watch = async (): Promise<{ status: string; detail: string }> => {
          for (;;) {
            if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
            try {
              for await (const event of options.hosts.watchRun({
                runId,
                streams: (["stdout", "stderr"] as const).filter((stream) => !settled.has(stream)),
                offsets,
                maxWaitMs: 15_000,
                signal: watchAbort.signal,
              })) {
                if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
                streams[event.stream].append(decode(event.stream, event));
                offsets[event.stream] = event.nextOffset;
                if (event.settled) {
                  settled.add(event.stream);
                  final ??= event;
                }
                const total = streams.stdout.totalChars + streams.stderr.totalChars;
                job.updateProgress(`running ${elapsed(Date.now() - startedAt)} · ${bytes(total)}`);
                if (settled.size === 2) break;
              }
              failures = 0;
            } catch (error: unknown) {
              if (cancelled) return { status: "killed", detail: "cancelled by the caller" };
              failures += 1;
              if (failures > 20) {
                return {
                  status: "failed",
                  detail: error instanceof Error ? error.message : String(error),
                };
              }
              const wait = Math.min(30_000, 1_000 * 2 ** Math.min(failures, 5));
              await new Promise((resolve) => setTimeout(resolve, wait));
              continue;
            }
            if (settled.size !== 2) continue;
            if (final === undefined) {
              return { status: "completed", detail: "exit facts unavailable" };
            }
            if (final.timedOut) {
              return { status: "completed", detail: "timed out on the host" };
            }
            if (final.signal !== null) {
              return { status: "killed", detail: `signal ${final.signal}` };
            }
            if (final.exitCode === null) {
              return { status: "failed", detail: "run settled without exit facts" };
            }
            return { status: "completed", detail: `exit code: ${final.exitCode}` };
          }
        };
        return await watch();
      })();
      return {
        cancel: () => {
          cancelled = true;
          watchAbort.abort();
          void options.hosts.killRun(runId).catch(() => {
            // Best-effort cancellation; the run may have already exited or disconnected.
          });
        },
        done,
      };
    },
  });

  return `started shell job ${jobId} on ${args.host} (run ${runId})`;
}

/** Clamp a caller-supplied timeout into `[1, maxTimeoutMs]`, defaulting to 60s. */
export function resolveTimeoutMs(raw: number | undefined, maxTimeoutMs: number): number {
  const ceiling = Math.max(1, maxTimeoutMs);
  const requested =
    typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 60_000;
  return Math.min(Math.max(1, requested), ceiling);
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
          // 中文：这里的 host 是必填的——短前台命令归 bash 工具（在宿主进程里跑，进程结束命令就结束），
          // 本工具把命令交给目标机上的「每命令 supervisor」：脱离本次调用、输出落文件、有 rc，
          // 适合长命令与需要跨连接存活的命令；宿主机重启也不受影响，但事后无法凭一次新调用
          // 把这个结果取回来（没有句柄）。脚本会自动上传，目录需调用方自己同步。
          // tmux 为 true 时改在目标机的 tmux 会话里跑，用于需要终端的程序。
          "Run one shell command or one local script on a configured host and return its exit code with the captured output. host is required. Short local foreground commands belong to the bash tool: they run inside this process and end with it. Use this tool when the command must run detached on the host, outlive the call, or keep its output and rc in files under a per-command supervisor; it survives a dropped connection, but a later call cannot recover that result for you because no handle is kept. host must be one of the configured aliases. A single local script is sent automatically; multi-file workspaces must be synced by the caller with bash/rsync. Set tmux to run inside a terminal session on the host instead of headless.",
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
              "Local single script to run. Sent automatically; do not use for a directory or workspace.",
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
            description: "Deadline in milliseconds; the host caps it.",
          },
          background: {
            type: "boolean",
            // 中文：后台模式——启动后立刻返回作业 id，输出与进度由轮询 supRead 喂给作业；
            // 作业结算走宿主 registry，完成通知会来找你。不设这个参数时保持原来的阻塞语义。
            description:
              "Start the command and return a job id immediately instead of waiting. The job streams the run's output, reports progress, and settles with the exit facts; collect it with job_output and stop it with job_kill. Defaults to false, which blocks until the command finishes.",
          },
          tmux: {
            type: "boolean",
            // 中文：开关语义——false（默认）无终端、stdout/stderr 分离；true 走目标机 tmux 会话，
            // 可用 `tmux attach -t dsh-<call>` 接管，适合需要 TTY 的程序；缺 tmux 会报安装提示。
            description:
              "Run inside a persistent tmux session on the host for programs that need a terminal. The session can be taken over with `tmux attach -t dsh-<call>`; output is captured from the pane. Defaults to false, which runs headless and keeps stdout and stderr separate.",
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
          const tmux = args.tmux === true;
          let script: string | undefined;
          if (args.script !== undefined) {
            const resolved = await options.readScript(args.script, exec);
            script = new TextDecoder("utf-8", { fatal: true }).decode(resolved.bytes);
          }
          const runId = randomUUID();
          const timeoutMs = resolveTimeoutMs(args.timeout_ms, options.hosts.maxTimeoutMs);
          if (args.background === true) {
            return await startBackground(
              ctx,
              options,
              args,
              {
                ...(args.command === undefined ? {} : { command: args.command }),
                ...(script === undefined ? {} : { script }),
                ...(args.args === undefined ? {} : { args: args.args }),
                ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
                timeoutMs,
                tmux,
              },
              runId,
              exec as ShellJobExec,
            );
          }
          const onAbort = (): void => {
            void options.hosts.killRun(runId).catch(() => {
              // Best-effort abort kill; the run may have already exited or disconnected.
            });
          };
          exec.signal.addEventListener("abort", onAbort, { once: true });
          try {
            const result = await options.hosts.runOn(host, {
              runId,
              ...(args.command === undefined ? {} : { command: args.command }),
              ...(script === undefined ? {} : { script }),
              ...(args.args === undefined ? {} : { args: args.args }),
              ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
              timeoutMs,
              tmux,
            });
            return render(host, result, tmux);
          } catch (error: unknown) {
            if (exec.signal.aborted) throw error;
            // Only a structured service failure is a tool result; configuration
            // mistakes such as an unknown host remain caller errors.
            if (!(error instanceof ShelloutRpcError)) throw error;
            return renderFailure(host, error, {
              ...(args.command === undefined ? {} : { command: args.command }),
              ...(args.script === undefined ? {} : { script: args.script }),
            });
          } finally {
            exec.signal.removeEventListener("abort", onAbort);
          }
        },
      }),
    );
  });
}
