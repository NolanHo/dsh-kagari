/**
 * `kagari-interactive` — a job you can talk to.
 *
 * `bash` takes its stdin once, at spawn: the host's `ShellExecSpec` carries a
 * single `stdin` string and the returned process handle has no writable stream.
 *
 * Two carriers provide the same capability, preferred in this order:
 *
 * 1. **`sup` (shellout) — BOTH local and remote** — `sup start --pty` runs the
 *    command on a real terminal owned by the run's supervisor (locally on the
 *    controller when `host` is omitted, or on the named host over SSH). That is
 *    what makes echo, Ctrl-C, line editing, and `ssh`/REPL prompts work, and
 *    because the supervisor outlives DSH, the session survives a DSH restart.
 * 2. **`ctx.subprocess` (local pipe fallback)** — ONLY when `host` is omitted
 *    and the shellout service is absent or disconnected. No tty, so no echo, no
 *    signal characters, and it dies with this process; rendered with an
 *    explicit warning (`pty: false`) so the caller never assumes TTY semantics.
 *
 * `job_spawn` picks the carrier, registers the work as an ordinary job (so
 * `job_output` / `job_kill` keep working unchanged), and keeps what the carrier
 * needs to accept input. `job_input` writes through that carrier.
 * @module plugins/interactive
 */

import type {
  AgentLike,
  Disposer,
  KagariContext,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";
import { forgetRun, hasRunForOwner, rememberRun, runOf } from "../lib/pty-runs.ts";
import { resolvePromptTier } from "../lib/tier.ts";
import { isToolActivated } from "../lib/tool-gate-state.ts";

export const name = "kagari-interactive";

export const inject = ["jobs", "subprocess", "tools", "workingDirectory", "kagariAdmission"];

/** Bytes kept per stream before the ring spills. */
const RING_BYTES = 1_000_000;
/** Terminate grace before the provider escalates. */
const GRACE_MS = 5_000;
/** Default supervisor lifetime bound when `shelloutHosts.maxTimeoutMs` is absent. */
const DEFAULT_SUP_TIMEOUT_MS = 600_000;
/** `bash -lc` is the same shell a `bash` call gets, so quoting behaves alike. */
const SHELL = "/bin/bash";

type StreamName = "stdout" | "stderr";

interface RunStreamCacheEntry {
  readonly text: string;
  readonly byteOffset: number;
  readonly baseCharOffset: number;
  readonly decoder: TextDecoder;
}

interface ShelloutStreamPart {
  readonly dataBase64?: string;
  readonly nextOffset?: number;
  readonly settled?: boolean;
  readonly signal?: string | null;
  readonly exitCode?: number | null;
}

interface ShelloutWatchEvent extends ShelloutStreamPart {
  readonly stream: StreamName;
  readonly nextOffset: number;
}

interface ShelloutRunSummary {
  readonly id: string;
  readonly state: string;
  readonly exitCode?: number | null;
}

interface ShelloutHostsServiceLike {
  readonly maxTimeoutMs?: number;
  isConnected?(): boolean;
  startLocal(
    request: Record<string, unknown>,
    options: { readonly owner: string },
  ): Promise<{ readonly runId: string }>;
  startOn(
    host: string,
    request: Record<string, unknown>,
    options: { readonly owner: string },
  ): Promise<{ readonly runId: string }>;
  resizeRun?(options: {
    readonly runId: string;
    readonly cols: number;
    readonly rows: number;
  }): Promise<unknown>;
  readRun(options: {
    readonly runId: string;
    readonly stream: StreamName;
    readonly offset: number;
    readonly maxMs: number;
  }): Promise<ShelloutStreamPart>;
  watchRun?(options: {
    readonly runId: string;
    readonly streams: readonly StreamName[];
    readonly offsets: Record<StreamName, number>;
    readonly maxWaitMs: number;
    readonly signal?: AbortSignal;
  }): AsyncIterable<ShelloutWatchEvent>;
  listRuns(options: { readonly state: string }): Promise<readonly ShelloutRunSummary[]>;
  writeRun(options: { readonly runId: string; readonly dataBase64: string }): Promise<number>;
  killRun(runId: string): Promise<unknown> | unknown;
}

interface SubprocessStreamReader {
  readFrom(from: number): {
    readonly text: string;
    readonly nextOffset: number;
    readonly lossy: boolean;
  };
}

interface SubprocessHandleLike {
  readonly stdin?: {
    write(data: string): unknown;
    end(): unknown;
  };
  readonly collected: {
    readonly stdout: SubprocessStreamReader;
    readonly stderr: SubprocessStreamReader;
  };
  readonly done?: Promise<{ readonly exitCode: number | null }>;
  terminate(): void;
}

interface HostSubprocessServiceLike {
  spawn(options: Record<string, unknown>): SubprocessHandleLike;
}

interface JobRunOutcome {
  readonly status: "completed" | "killed" | "failed";
  readonly detail: string;
}

interface HostJobsServiceLike {
  start(spec: {
    readonly kind: string;
    readonly label: string;
    readonly owner: string;
    readonly toolCall: { readonly callId?: string; readonly rootCallId?: unknown };
    readonly output: readonly {
      readonly channel: string;
      readonly read: (from: number) => {
        readonly text: string;
        readonly nextOffset: number;
        readonly lossy: boolean;
      };
    }[];
    readonly run: (job: { readonly id: string }) => {
      readonly cancel: () => void;
      readonly done: Promise<JobRunOutcome>;
    };
  }): string;
  events?: {
    subscribe(
      options: { readonly owners: string },
      listener: (event: { readonly type: string; readonly job?: { readonly id?: string } }) => void,
    ): Disposer;
  };
}

interface AdmissionServiceLike {
  judge?(
    command: string,
    options?: { readonly remoteHost?: boolean },
  ): { readonly policy?: string; readonly reason?: string } | undefined;
}

interface JobSpawnValue {
  readonly jobId: string;
  readonly cwd: string;
  readonly label: string;
  readonly pty: boolean;
  readonly host?: string;
}

interface JobInputValue {
  readonly jobId: string;
  readonly written: number;
  readonly closed: boolean;
}

interface InteractiveToolRegistrarLike {
  register<TArgs extends Record<string, unknown>, TValue>(
    definition: {
      readonly name: string;
      readonly description: string;
      readonly parameters: Record<string, unknown>;
      readonly output: {
        readonly schema: Record<string, unknown>;
        readonly render: (
          args: TArgs,
          value: TValue,
        ) => readonly { readonly type: "text"; readonly text: string }[];
        readonly presentationMeta: (args: TArgs, value: TValue) => Record<string, unknown>;
      };
      presentCall(args: TArgs): Record<string, unknown>;
      presentResult(args: TArgs, result: ToolResultLike): Record<string, unknown>;
      execute(args: TArgs, exec: ToolExecLike): Promise<TValue>;
    },
    options?: { readonly when?: (context: { readonly agent?: AgentLike }) => boolean },
  ): unknown;
}

/** Abort-aware `.unref()`'d sleep that always cleans up both timer and abort listener. */
function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Control-only input (e.g. Ctrl-C `\u0003`, Ctrl-D `\u0004`) should not get `\n` appended. */
function isControlOnly(text: string): boolean {
  if (text.length === 0) return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) return false;
  }
  return true;
}

/**
 * Refuse a command the admission policy calls forbidden.
 *
 * `held` verdicts are allowed through on purpose: entering an interactive
 * session is the explicit request, and the held policy exists to make the model
 * ask for one.
 * @param ctx - preset context.
 * @param command - the command about to be spawned.
 */
function assertAdmissible(
  ctx: KagariContext,
  command: string,
  options?: { readonly remoteHost?: boolean },
): void {
  const admission = ctx.kagariAdmission as unknown as AdmissionServiceLike | undefined;
  if (admission === undefined || typeof admission.judge !== "function") return;
  const verdict = admission.judge(command, options);
  if (verdict === undefined || verdict.policy !== "forbidden") return;
  const error = new Error(`job_spawn: forbidden command (${verdict.reason ?? ""})`) as Error & {
    code?: string;
  };
  error.code = "KAGARI_FORBIDDEN";
  throw error;
}

/** Append decoded base64 bytes into the bounded run cache. */
function appendDecoded(
  runCache: Map<string, RunStreamCacheEntry>,
  runId: string,
  stream: StreamName,
  part: ShelloutStreamPart,
): void {
  const key = `${runId}:${stream}`;
  const existing = runCache.get(key) ?? {
    text: "",
    byteOffset: 0,
    baseCharOffset: 0,
    decoder: new TextDecoder(),
  };
  const bytes = Buffer.from(part.dataBase64 ?? "", "base64");
  const decoded =
    existing.decoder.decode(bytes, { stream: part.settled !== true }) +
    (part.settled === true ? existing.decoder.decode() : "");
  const nextByteOffset =
    typeof part.nextOffset === "number" ? part.nextOffset : existing.byteOffset + bytes.length;
  let nextText = existing.text + decoded;
  let baseCharOffset = existing.baseCharOffset;
  if (nextText.length > RING_BYTES) {
    const dropped = nextText.length - RING_BYTES;
    nextText = nextText.slice(dropped);
    baseCharOffset += dropped;
  }
  if (decoded !== "" || nextByteOffset !== existing.byteOffset || !runCache.has(key)) {
    runCache.set(key, {
      text: nextText,
      byteOffset: nextByteOffset,
      baseCharOffset,
      decoder: existing.decoder,
    });
  }
}

interface SpawnOnRunOptions {
  readonly command: string;
  readonly cwd: string;
  readonly label: string;
  readonly hosts: ShelloutHostsServiceLike;
  readonly host: string | undefined;
  readonly cols: unknown;
  readonly rows: unknown;
  readonly runCache: Map<string, RunStreamCacheEntry>;
  readonly ownedJobIds: Map<string, string>;
}

/**
 * Start one interactive PTY run through the shellout supervisor (local or remote).
 */
async function spawnOnRun(
  ctx: KagariContext,
  exec: ToolExecLike & { readonly agent: AgentLike },
  options: SpawnOnRunOptions,
): Promise<JobSpawnValue> {
  const { command, cwd, label, hosts, host, cols, rows, runCache, ownedJobIds } = options;
  const timeoutMs =
    typeof hosts.maxTimeoutMs === "number" && hosts.maxTimeoutMs > 0
      ? hosts.maxTimeoutMs
      : DEFAULT_SUP_TIMEOUT_MS;
  const shellEnv =
    typeof ctx.get === "function"
      ? (ctx.get("shellEnv") as { collect?(exec: ToolExecLike): unknown } | undefined)
      : undefined;
  const env = host === undefined ? shellEnv?.collect?.(exec) : undefined;
  const startRequest: Record<string, unknown> = {
    command,
    cwd,
    ...(env === undefined ? {} : { env }),
    timeoutMs,
    pty: true,
  };
  const started =
    host === undefined
      ? await hosts.startLocal(startRequest, { owner: exec.agent.id })
      : await hosts.startOn(host, startRequest, { owner: exec.agent.id });
  const runId = started.runId;

  if (
    typeof cols === "number" &&
    typeof rows === "number" &&
    cols > 0 &&
    rows > 0 &&
    typeof hosts.resizeRun === "function"
  ) {
    await hosts
      .resizeRun({ runId, cols: Math.trunc(cols), rows: Math.trunc(rows) })
      .catch(() => undefined);
  }

  const jobs = ctx.jobs as unknown as HostJobsServiceLike;
  let registeredJobId: string | undefined;
  const watchAbort = new AbortController();
  const jobId = jobs.start({
    kind: "interactive",
    label,
    owner: exec.agent.id,
    toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
    output: [
      {
        channel: "stdout",
        read: (from) => readRunChunk(runCache, hosts, runId, "stdout", from),
      },
      {
        channel: "stderr",
        read: (from) => readRunChunk(runCache, hosts, runId, "stderr", from),
      },
    ],
    run: (job) => {
      registeredJobId = job.id;
      return {
        cancel: () => {
          watchAbort.abort();
          if (registeredJobId !== undefined) forgetRun(registeredJobId, ctx.jobs);
          runCache.delete(`${runId}:stdout`);
          runCache.delete(`${runId}:stderr`);
          try {
            void Promise.resolve(hosts.killRun(runId)).catch(() => undefined);
          } catch {
            // Best-effort kill during cancellation.
          }
        },
        done: waitForRun(runCache, hosts, runId, watchAbort.signal).finally(() => {
          if (registeredJobId !== undefined) forgetRun(registeredJobId, ctx.jobs);
        }),
      };
    },
  });
  registeredJobId ??= jobId;
  rememberRun(jobId, runId, host, ctx.jobs, exec.agent.id);
  ownedJobIds.set(jobId, runId);
  return { jobId, cwd, label, pty: true, ...(host === undefined ? {} : { host }) };
}

/** One blocking read from a run, for a job's output reader. */
function readRunChunk(
  runCache: Map<string, RunStreamCacheEntry>,
  hosts: ShelloutHostsServiceLike,
  runId: string,
  stream: StreamName,
  from: number,
): { readonly text: string; readonly nextOffset: number; readonly lossy: boolean } {
  const cached = runCache.get(`${runId}:${stream}`);
  if (cached === undefined) {
    void refreshRun(runCache, hosts, runId, stream).catch(() => {
      // Transient stream refresh failure is retried on the next read poll.
    });
    return { text: "", nextOffset: from, lossy: false };
  }
  const endOffset = cached.baseCharOffset + cached.text.length;
  const lossy = from < cached.baseCharOffset;
  const startIndex = Math.max(0, from - cached.baseCharOffset);
  const text = cached.text.slice(startIndex);
  return { text, nextOffset: endOffset, lossy };
}

/** Pull the next increment into the cache using the real UTF-8 byte offset. */
async function refreshRun(
  runCache: Map<string, RunStreamCacheEntry>,
  hosts: ShelloutHostsServiceLike,
  runId: string,
  stream: StreamName,
): Promise<void> {
  const key = `${runId}:${stream}`;
  const existing = runCache.get(key);
  try {
    const reply = await hosts.readRun({
      runId,
      stream,
      offset: existing?.byteOffset ?? 0,
      maxMs: 0,
    });
    appendDecoded(runCache, runId, stream, reply);
  } catch {
    // A run that is gone has nothing to add; settlement ends the reader.
  }
}

/**
 * Resolve when the run settles, preferring push-style `watchRun` and falling
 * back to `readRun` + `listRuns` for minimal hosts/mocks.
 */
async function waitForRun(
  runCache: Map<string, RunStreamCacheEntry>,
  hosts: ShelloutHostsServiceLike,
  runId: string,
  signal: AbortSignal | undefined,
): Promise<JobRunOutcome> {
  if (typeof hosts.watchRun === "function") {
    const offsets: Record<StreamName, number> = { stdout: 0, stderr: 0 };
    const settled = new Set<StreamName>();
    let finalFacts: ShelloutWatchEvent | undefined;
    let failures = 0;
    for (;;) {
      if (signal?.aborted) return { status: "killed", detail: "cancelled by the caller" };
      try {
        const activeStreams: StreamName[] = (["stdout", "stderr"] as const).filter(
          (stream) => !settled.has(stream),
        );
        for await (const event of hosts.watchRun({
          runId,
          streams: activeStreams,
          offsets,
          maxWaitMs: 15_000,
          signal,
        })) {
          if (signal?.aborted) return { status: "killed", detail: "cancelled by the caller" };
          appendDecoded(runCache, runId, event.stream, event);
          offsets[event.stream] = event.nextOffset;
          if (event.settled) {
            settled.add(event.stream);
            finalFacts ??= event;
          }
          if (settled.size === 2) break;
        }
        failures = 0;
      } catch (error) {
        if (signal?.aborted) return { status: "killed", detail: "cancelled by the caller" };
        failures += 1;
        if (failures > 20) {
          return {
            status: "failed",
            detail: errorMessage(error),
          };
        }
        await abortableSleep(Math.min(30_000, 1_000 * failures), signal);
        continue;
      }
      if (settled.size !== 2) continue;
      if (finalFacts?.signal !== null && finalFacts?.signal !== undefined) {
        return { status: "killed", detail: `signal ${finalFacts.signal}` };
      }
      return {
        status: finalFacts?.exitCode === 0 ? "completed" : "failed",
        detail:
          finalFacts?.exitCode === null || finalFacts?.exitCode === undefined
            ? "terminated"
            : `exit code: ${String(finalFacts.exitCode)}`,
      };
    }
  }

  for (;;) {
    if (signal?.aborted) return { status: "killed", detail: "cancelled by the caller" };
    await Promise.all([
      refreshRun(runCache, hosts, runId, "stdout"),
      refreshRun(runCache, hosts, runId, "stderr"),
    ]);
    const rows = await hosts.listRuns({ state: "all" });
    const row = rows.find((candidate) => candidate.id === runId);
    if (row === undefined || (row.state !== "running" && row.state !== "starting")) {
      return {
        status: row?.state === "exited" || row?.exitCode === 0 ? "completed" : "failed",
        detail: row === undefined ? "run is gone" : `exit code: ${String(row.exitCode)}`,
      };
    }
    await abortableSleep(250, signal);
  }
}

export function apply(ctx: KagariContext): void {
  /** jobId -> live handle + owner for local pipe-fallback interactive jobs in this plugin instance. */
  const handles = new Map<
    string,
    { readonly handle: SubprocessHandleLike; readonly owner: string }
  >();
  /** runId:stream -> bounded decoded text + byte offset for this plugin instance. */
  const runCache = new Map<string, RunStreamCacheEntry>();
  /** jobId -> runId owned by this plugin instance, for teardown cleanup. */
  const ownedJobIds = new Map<string, string>();
  /** Agents that have spawned or seen an interactive PTY job (monotonic for KV-Cache stability). */
  const interactiveAgents = new Set<string>();

  const jobs = ctx.jobs as unknown as HostJobsServiceLike;
  const subprocess = ctx.subprocess as unknown as HostSubprocessServiceLike;
  const tools = ctx.tools as unknown as InteractiveToolRegistrarLike;

  if (typeof ctx.on === "function") {
    ctx.effect?.(() => {
      const offDisposed = ctx.on?.("agent/disposed", (rawPayload: unknown) => {
        const rec =
          rawPayload !== undefined && rawPayload !== null && typeof rawPayload === "object"
            ? (rawPayload as { readonly agent?: { readonly id?: unknown }; readonly id?: unknown })
            : undefined;
        const disposedId =
          typeof rec?.agent?.id === "string"
            ? rec.agent.id
            : typeof rec?.id === "string"
              ? rec.id
              : undefined;
        if (disposedId !== undefined) interactiveAgents.delete(disposedId);
      });
      return () => {
        offDisposed?.();
        interactiveAgents.clear();
      };
    }, "kagari-interactive.agent-disposed");
  }

  const jobEvents = jobs?.events;
  if (typeof jobEvents?.subscribe === "function") {
    ctx.effect?.(
      () =>
        jobEvents.subscribe({ owners: "scope" }, (event) => {
          if (event.type !== "removed") return;
          const jobId = event.job?.id;
          if (typeof jobId !== "string") return;
          handles.delete(jobId);
          forgetRun(jobId, ctx.jobs);
          const runId = ownedJobIds.get(jobId);
          if (runId !== undefined) {
            ownedJobIds.delete(jobId);
            runCache.delete(`${runId}:stdout`);
            runCache.delete(`${runId}:stderr`);
          }
        }),
      "kagari-interactive.job-cleanup",
    );
  }

  ctx.effect?.(
    () => () => {
      for (const { handle } of handles.values()) {
        try {
          handle.terminate();
        } catch {
          // A handle that already exited needs no teardown.
        }
      }
      handles.clear();
      for (const [jobId, runId] of ownedJobIds) {
        forgetRun(jobId, ctx.jobs);
        runCache.delete(`${runId}:stdout`);
        runCache.delete(`${runId}:stderr`);
      }
      ownedJobIds.clear();
      runCache.clear();
    },
    "kagari-interactive.handles",
  );

  tools.register<Record<string, unknown>, JobSpawnValue>(
    {
      name: "job_spawn",
      // 中文：起一个可交互终端进程。只要 shellout runner 在线，本机与远端都走真实
      // PTY（sup --pty），支持回显、Ctrl-C、行编辑与跨重启存活；仅在 runner 离线时
      // 降级到本机管道并显式标注 pty: false。输出通过 job_output 读、job_kill 杀。
      description:
        "Start an interactive command registered as a background job you can write to with `job_input`. " +
        "Runs on a real PTY via the host execution supervisor (locally when `host` is omitted, or on a named `host`) so echo, Ctrl-C, REPLs, and SSH prompts work and survive restarts; degrades explicitly to a local pipe only when the supervisor is unavailable. " +
        "`job_output` reads/waits on its output and `job_kill` stops it. A plain one-shot command belongs in `bash`.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Shell command to run.",
          },
          workdir: {
            type: "string",
            description: "Working directory. Defaults to the session workspace.",
          },
          host: {
            type: "string",
            description: "Optional configured host alias. Omit to start a local PTY job.",
          },
          description: {
            type: "string",
            description: "Short label for the job.",
          },
          cols: {
            type: "integer",
            description: "Optional terminal width in columns for a PTY run.",
          },
          rows: {
            type: "integer",
            description: "Optional terminal height in rows for a PTY run.",
          },
        },
        required: ["command"],
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["jobId", "cwd", "pty"],
          properties: {
            jobId: { type: "string" },
            cwd: { type: "string" },
            label: { type: "string" },
            pty: { type: "boolean" },
            host: { type: "string" },
          },
        },
        render: (_args, value) => [
          {
            type: "text",
            text: [
              `started interactive job ${value.jobId}${value.host ? ` on ${value.host}` : ""} in ${value.cwd} (${value.pty ? "pty" : "pipe"})`,
              ...(value.pty
                ? []
                : ["[pipe fallback: no PTY/echo/Ctrl-C; start dsh-shellout-runner for real PTY]"]),
              "job_input to type, job_output to read, job_kill to stop",
            ].join("\n"),
          },
        ],
        presentationMeta: (_args, value) => ({ jobId: value.jobId, pty: value.pty }),
      },
      presentCall(args) {
        return {
          card: "terminal",
          title: `Spawn ${String(args?.description ?? "interactive job")}`,
        };
      },
      presentResult(_args, result) {
        const text = (result.content ?? []).map((block) => block.text ?? "").join("");
        return { card: "generic", title: "Interactive job", content: [{ type: "text", text }] };
      },
      async execute(args, exec) {
        const command = typeof args.command === "string" ? args.command : "";
        if (command.trim() === "") {
          throw new Error('job_spawn: "command" must be a non-empty string');
        }
        if (exec.agent === undefined) throw new Error("job_spawn requires a calling agent");
        const execWithAgent = exec as ToolExecLike & { readonly agent: AgentLike };
        const hostAlias = typeof args.host === "string" && args.host !== "" ? args.host : undefined;
        assertAdmissible(ctx, command, { remoteHost: hostAlias !== undefined });
        interactiveAgents.add(exec.agent.id);
        const workingDirectory = ctx.workingDirectory;
        if (workingDirectory === undefined) {
          throw new Error("job_spawn requires the workingDirectory service");
        }
        const sessionCwd = await workingDirectory.ensure(exec.agent, exec.signal);
        const cwd =
          typeof args.workdir === "string" && args.workdir !== "" ? args.workdir : sessionCwd;
        const firstLine = command.split("\n")[0] ?? command;
        const label =
          typeof args.description === "string" && args.description !== ""
            ? args.description
            : firstLine.slice(0, 60);
        const hosts = ctx.get?.("shelloutHosts") as ShelloutHostsServiceLike | undefined;
        if (hostAlias !== undefined && hosts === undefined) {
          throw new Error(
            `job_spawn: host ${hostAlias} needs the shellout host service (mount dsh-shellout)`,
          );
        }

        if (hostAlias !== undefined && hosts !== undefined) {
          return await spawnOnRun(ctx, execWithAgent, {
            command,
            cwd,
            label,
            hosts,
            host: hostAlias,
            cols: args.cols,
            rows: args.rows,
            runCache,
            ownedJobIds,
          });
        }

        // Prefer real local PTY via shelloutHosts (`sup start --pty`) whenever the
        // host execution service is mounted and connected.
        const localPtyReady =
          hosts !== undefined &&
          typeof hosts.startLocal === "function" &&
          (typeof hosts.isConnected !== "function" || hosts.isConnected() === true);
        if (localPtyReady) {
          return await spawnOnRun(ctx, execWithAgent, {
            command,
            cwd,
            label,
            hosts,
            host: undefined,
            cols: args.cols,
            rows: args.rows,
            runCache,
            ownedJobIds,
          });
        }

        let started: { readonly handle: SubprocessHandleLike } | undefined;
        const jobId = jobs.start({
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
            const handle = subprocess.spawn({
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
            if (handle.stdin !== undefined) {
              handles.set(job.id, { handle, owner: execWithAgent.agent.id });
            }
            const donePromise = handle.done;
            if (donePromise === undefined) {
              throw new Error("job_spawn: subprocess handle missing done promise");
            }
            return {
              cancel: () => handle.terminate(),
              done: donePromise.then((outcome) => ({
                status: outcome.exitCode === 0 ? "completed" : "failed",
                detail:
                  outcome.exitCode === null
                    ? "terminated"
                    : `exit code: ${String(outcome.exitCode)}`,
              })),
            };
          },
        });

        return { jobId, cwd, label, pty: false };
      },
    },
    {
      when: ({ agent }) => isToolActivated(agent, "job_spawn"),
    },
  );

  tools.register<Record<string, unknown>, JobInputValue>(
    {
      name: "job_input",
      // 中文：往 job 的 stdin/PTY 写字。close 表示送 EOF（等同 Ctrl-D）；要发控制字符
      // 就直接写在 text 里（例如 "\u0003" 是 Ctrl-C），纯控制字符或 raw: true 不自动补换行。
      description:
        "Write to a running `job_spawn` job's PTY/stdin. Pass `close: true` to send EOF (Ctrl-D) after the text; control characters can be included in `text` (\\u0003 is Ctrl-C) and are sent without adding a trailing newline. Pass `raw: true` to suppress automatic newline on pipe fallbacks. A job started by `bash` took its stdin at spawn and cannot accept input.",
      parameters: {
        type: "object",
        properties: {
          job_id: { type: "string", description: "Job id returned by `job_spawn`." },
          text: {
            type: "string",
            description: "Text or keystrokes to write.",
          },
          close: { type: "boolean", description: "Close stdin / send Ctrl-D after writing." },
          raw: {
            type: "boolean",
            description: "Send `text` verbatim without appending a trailing newline.",
          },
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
        if (exec.agent === undefined) throw new Error("job_input requires a calling agent");
        if (typeof ctx.jobs?.get === "function") {
          // Enforce owner fence unconditionally before branching to local pipe or PTY runs.
          ctx.jobs.get(jobId, exec.agent.id);
        }
        const entry = handles.get(jobId);
        const handle = entry?.handle;
        if (handle === undefined || handle.stdin === undefined) {
          const hosts = ctx.get?.("shelloutHosts") as ShelloutHostsServiceLike | undefined;
          const runRecord = runOf(jobId, ctx.jobs);
          if (hosts !== undefined && runRecord !== undefined) {
            const text = typeof args.text === "string" ? args.text : "";
            const suppressNewline = args.raw === true || isControlOnly(text);
            const withEnter =
              text === "" || text.endsWith("\r") || text.endsWith("\n") || suppressNewline
                ? text
                : `${text}\r`;
            const close = args.close === true || String(args.close) === "true";
            const payload = close ? `${withEnter}\u0004` : withEnter;
            const dataBase64 = Buffer.from(payload, "utf8").toString("base64");
            const written = await hosts.writeRun({ runId: runRecord.runId, dataBase64 });
            return { jobId, written, closed: close };
          }
          throw new Error(`job_input: ${jobId} is not an interactive job (no stdin to write)`);
        }
        const text = typeof args.text === "string" ? args.text : "";
        const suppressNewline = args.raw === true || isControlOnly(text);
        const payload = text === "" || text.endsWith("\n") || suppressNewline ? text : `${text}\n`;
        if (payload !== "") handle.stdin.write(payload);
        let closed = false;
        if (args.close === true) {
          handle.stdin.end();
          closed = true;
        }
        if (closed || handle.done === undefined) handles.delete(jobId);
        return { jobId, written: payload.length, closed };
      },
    },
    {
      // Auto-activate per agent once this agent owns an interactive handle or live PTY run,
      // mirroring parent L0 onto `sidecar:inspector` to preserve forked KV-Cache prefixes.
      when: ({ agent }) => {
        if (agent === undefined) return false;
        const ownsInteractive = (agentId: string): boolean => {
          if (interactiveAgents.has(agentId)) return true;
          for (const entry of handles.values()) {
            if (entry.owner === agentId) return true;
          }
          return hasRunForOwner(agentId, ctx.jobs);
        };
        if (ownsInteractive(agent.id)) return true;
        if (resolvePromptTier({ agent }) === "sidecar:inspector") {
          const parentId = agent.session?.header?.parentSession;
          return typeof parentId === "string" && parentId !== "" && ownsInteractive(parentId);
        }
        return false;
      },
    },
  );
}
