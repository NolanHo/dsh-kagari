/**
 * Named-host bindings shared by the `shell` tool and other host-aware plugins.
 *
 * The service owns installation, supervision, and output; this class only
 * resolves a configured alias and forwards one structured request over the
 * controller's service connection.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  StreamName,
  SupClaimRequest,
  SupClaimResponse,
  SupKillResponse,
  SupListRequest,
  SupListResponse,
  SupReadRequest,
  SupReadResponse,
  SupRunRequest,
  SupRunResponse,
  SupRunRow,
  SupStartRequest,
  SupResizeRequest,
  SupResizeResponse,
  SupWriteRequest,
  SupWriteResponse,
  SupStartResponse,
} from "dsh-shellout-protocol";
import type { SupHost } from "dsh-shellout-protocol";

import type { ShelloutRequestOptions, ShelloutRpcClient } from "../core/client.js";
import { resolveHost, sshWordsFor, splitTarget, type HostEntry, type Hosts } from "./hosts.js";
import { aliasesFromSshConfig } from "./ssh-aliases.js";
import type { ResolvedShelloutConfig } from "./provider.js";

/** Local bound for a control round trip; a diagnosis, not a command deadline. */
const CONTROL_DEADLINE_MS = 2_000;

/** A start may install the helper on a fresh host; keep its control bound wider. */
const START_DEADLINE_MS = 30_000;

/** A read reply may take its own wait plus transport slack. */
const READ_DEADLINE_MARGIN_MS = 30_000;

/** Default single-read wait for a watched stream. */
const DEFAULT_WATCH_WAIT_MS = 15_000;

/** Upper bound a caller may request for one watched read. */
const MAX_WATCH_WAIT_MS = 30_000;

/** Options needed to reach configured hosts. */
export interface ShelloutHostsOptions {
  readonly hosts: Hosts;
  readonly autoAliases?: boolean;
  readonly config: ResolvedShelloutConfig;
}

/** One watched run stream, from the caller's current offset. */
export interface WatchRunRequest {
  readonly runId: string;
  readonly streams?: readonly StreamName[];
  readonly offsets?: Partial<Record<StreamName, number>>;
  readonly maxWaitMs?: number;
  readonly signal?: AbortSignal;
}

/** One increment delivered by {@link ShelloutHosts.watchRun}. */
export interface RunWatchEvent {
  readonly stream: StreamName;
  readonly nextOffset: number;
  readonly dataBase64: string;
  readonly settled: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
}

/** Host-service counters; values are diagnostics, never model-visible facts. */
export interface ShelloutHostStats {
  readonly controlRequests: number;
  readonly controlTimeouts: number;
  readonly watchRequests: number;
  readonly watchFailures: number;
  readonly watches: number;
}

/** A small single-consumer async queue for the watch generator. */
class WatchQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: ((result: IteratorResult<T>) => void)[] = [];
  private closed = false;
  private failure: unknown;

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter === undefined) {
      this.values.push(value);
      return;
    }
    waiter({ value, done: false });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  fail(error: unknown): void {
    if (this.closed) return;
    this.failure = error;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      const value = this.values.shift();
      if (value !== undefined) {
        yield value;
        continue;
      }
      if (this.closed) {
        if (this.failure !== undefined) throw this.failure;
        return;
      }
      const result = await new Promise<IteratorResult<T>>((resolve) => {
        this.waiters.push(resolve);
      });
      if (result.done) {
        if (this.failure !== undefined) throw this.failure;
        return;
      }
      yield result.value;
    }
  }
}

/**
 * Named host resolution plus the service calls the tool needs.
 *
 * Control, watch, and kill use independent connections: a long read cannot
 * queue behind a prompt's `listRuns`, and cancellation cannot queue behind the
 * request it is cancelling.
 */
/** Expand a leading `~` in an env-file path without invoking a shell. */
function envFilePath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

/**
 * Read one local `KEY=VALUE` file. Values are verbatim; there is no expansion,
 * quoting, or shell evaluation, matching `sup`'s no-shell environment contract.
 * @param path - configured path.
 * @returns the entries in file order.
 */
function readEnvFile(path: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const text = readFileSync(envFilePath(path), "utf8");
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) {
      throw new Error(`shell: envFile ${path} has a line without KEY=VALUE`);
    }
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`shell: envFile ${path} has an invalid key`);
    }
    entries[key] = value;
  }
  return entries;
}

/** Merge envFile entries with explicit overrides, preserving declaration order. */
function hostEnvironment(entry: HostEntry): Record<string, string> | undefined {
  const merged: Record<string, string> = {};
  if (entry.envFile !== undefined) Object.assign(merged, readEnvFile(entry.envFile));
  if (entry.env !== undefined) Object.assign(merged, entry.env);
  return Object.keys(merged).length === 0 ? undefined : merged;
}

/**
 * Host wire object for one resolved entry.
 *
 * Built once here so `runOn` and `startOn` cannot drift apart: both send the
 * same target, ssh words, root, cwd, and explicit environment, and a field the
 * profile omits stays omitted on the wire.
 * @param entry - the resolved host from `entryFor`.
 * @returns the wire host for a `sup*` payload.
 */
function hostPayload(entry: HostEntry): SupHost {
  const env = hostEnvironment(entry);
  return {
    target: splitTarget(entry.target).destination,
    ssh: sshWordsFor(entry),
    ...(entry.root === undefined ? {} : { root: entry.root }),
    ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
    ...(env === undefined ? {} : { env }),
  };
}

export class ShelloutHosts {
  private sshAliases: readonly string[];
  private closed = false;
  private supClient: ShelloutRpcClient | undefined;
  private watchClient: ShelloutRpcClient | undefined;
  private killClient: ShelloutRpcClient | undefined;
  private readonly counters = {
    controlRequests: 0,
    controlTimeouts: 0,
    watchRequests: 0,
    watchFailures: 0,
    watches: 0,
  };

  /** @param options - configured hosts and display limits. */
  constructor(private readonly options: ShelloutHostsOptions) {
    this.sshAliases = options.autoAliases === false ? [] : aliasesFromSshConfig();
  }

  /**
   * Snapshot host-service counters for diagnostics.
   * @returns the current control/watch counts and active watch total.
   */
  stats(): ShelloutHostStats {
    return { ...this.counters };
  }

  /** Upper bound applied to a per-call deadline. */
  get maxTimeoutMs(): number {
    return this.options.config.maxTimeoutMs;
  }

  /** Whether the control-plane connection to the runner is currently live. */
  isConnected(): boolean {
    return !this.closed && this.supClient?.connected === true;
  }

  /**
   * Resolve an alias, refreshing the ssh-config fallback once when a name was
   * added while this host was running.
   * @param alias - configured or ssh-config host name.
   * @returns the host entry.
   */
  entryFor(alias: string) {
    try {
      return resolveHost(this.options.hosts, alias, { aliases: this.sshAliases });
    } catch (error) {
      if (this.options.autoAliases === false) throw error;
      this.sshAliases = aliasesFromSshConfig();
      return resolveHost(this.options.hosts, alias, { aliases: this.sshAliases });
    }
  }

  /**
   * Bind the controller-side service connections.
   * @param client - control-plane connection.
   * @param killClient - independent connection used only for cancellation.
   * @param watchClient - data-plane connection used only for reads.
   */
  setServiceClient(
    client: ShelloutRpcClient,
    killClient?: ShelloutRpcClient,
    watchClient?: ShelloutRpcClient,
  ): void {
    this.supClient = client;
    this.killClient = killClient;
    this.watchClient = watchClient;
  }

  /**
   * Run one control-plane request while accounting for local deadlines.
   * @param request - request thunk.
   * @returns the reply payload.
   */
  private async control<T>(request: () => Promise<T>): Promise<T> {
    this.counters.controlRequests += 1;
    try {
      return await request();
    } catch (error: unknown) {
      if (error instanceof Error && /did not answer within/.test(error.message)) {
        this.counters.controlTimeouts += 1;
      }
      throw error;
    }
  }

  /**
   * Execute one command through the service's per-command supervisor.
   * @param alias - configured host.
   * @param request - command or script, args, cwd, deadline and carrier.
   * @returns the settled result.
   * @throws ShelloutRpcError with a phase when the service reports a failure.
   */
  async runOn(
    alias: string,
    request: Omit<SupRunRequest, "host" | "cwd"> & { readonly cwd?: string },
  ): Promise<SupRunResponse> {
    if (this.closed) throw new Error("shellout: host service is closed");
    const client = this.supClient;
    if (client === undefined) {
      throw new Error("shellout: the host execution service is not connected");
    }
    const entry = this.entryFor(alias);
    const runId = request.runId ?? randomUUID();
    const payload: SupRunRequest = {
      runId,
      host: hostPayload(entry),
      ...(request.command === undefined ? {} : { command: request.command }),
      ...(request.script === undefined ? {} : { script: request.script }),
      ...(request.args === undefined ? {} : { args: request.args }),
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.env === undefined ? {} : { env: request.env }),
      timeoutMs: request.timeoutMs,
      ...(request.tmux === undefined ? {} : { tmux: request.tmux }),
      ...(request.pty === undefined ? {} : { pty: request.pty }),
    };
    return await this.control(() => client.request<SupRunResponse>("supRun", payload));
  }

  /**
   * Start one command without waiting for it.
   *
   * The blocking `runOn` path stays for callers that want the result now; this
   * one exists so a host can register a job and poll {@link readRun} instead of
   * holding the connection for the command's whole lifetime.
   * @param alias - configured host.
   * @param request - command or script, args, cwd, deadline and carrier.
   * @param meta - owner session id and the claiming job id.
   * @returns the run id and the facts needed to render it.
   */
  async startOn(
    alias: string,
    request: Omit<SupRunRequest, "host" | "cwd"> & { readonly cwd?: string },
    meta: { readonly owner?: string; readonly jobRef?: string } = {},
  ): Promise<SupStartResponse> {
    if (this.closed) throw new Error("shellout: host service is closed");
    const client = this.supClient;
    if (client === undefined) {
      throw new Error("shellout: the host execution service is not connected");
    }
    const entry = this.entryFor(alias);
    const payload: SupStartRequest = {
      runId: request.runId ?? randomUUID(),
      host: hostPayload(entry),
      ...(request.command === undefined ? {} : { command: request.command }),
      ...(request.script === undefined ? {} : { script: request.script }),
      ...(request.args === undefined ? {} : { args: request.args }),
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.env === undefined ? {} : { env: request.env }),
      timeoutMs: request.timeoutMs,
      ...(request.tmux === undefined ? {} : { tmux: request.tmux }),
      ...(request.pty === undefined ? {} : { pty: request.pty }),
      ...(meta.owner === undefined ? {} : { owner: meta.owner }),
      ...(meta.jobRef === undefined ? {} : { jobRef: meta.jobRef }),
    };
    return await this.control(() =>
      client.request<SupStartResponse>("supStart", payload, {
        deadlineMs: START_DEADLINE_MS,
      }),
    );
  }

  /**
   * Execute one command locally through the controller's `sup` supervisor.
   * Omitting `host` on the wire runs `dsh-runner-sup` directly on this machine
   * without SSH, supporting local PTY and tmux runs.
   * @param request - command or script, args, cwd, env, deadline and carrier.
   * @returns the settled result.
   */
  async runLocal(
    request: Omit<SupRunRequest, "host" | "cwd"> & { readonly cwd?: string },
  ): Promise<SupRunResponse> {
    if (this.closed) throw new Error("shellout: host service is closed");
    const client = this.supClient;
    if (client === undefined) {
      throw new Error("shellout: the host execution service is not connected");
    }
    const runId = request.runId ?? randomUUID();
    const payload: SupRunRequest = {
      runId,
      ...(request.command === undefined ? {} : { command: request.command }),
      ...(request.script === undefined ? {} : { script: request.script }),
      ...(request.args === undefined ? {} : { args: request.args }),
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.env === undefined ? {} : { env: request.env }),
      timeoutMs: request.timeoutMs,
      ...(request.tmux === undefined ? {} : { tmux: request.tmux }),
      ...(request.pty === undefined ? {} : { pty: request.pty }),
    };
    return await this.control(() => client.request<SupRunResponse>("supRun", payload));
  }

  /**
   * Start one local command without waiting for it (e.g. a local PTY run).
   * @param request - command or script, args, cwd, env, deadline and carrier.
   * @param meta - owner session id and claiming job id.
   * @returns the run id and carrier facts.
   */
  async startLocal(
    request: Omit<SupRunRequest, "host" | "cwd"> & { readonly cwd?: string },
    meta: { readonly owner?: string; readonly jobRef?: string } = {},
  ): Promise<SupStartResponse> {
    if (this.closed) throw new Error("shellout: host service is closed");
    const client = this.supClient;
    if (client === undefined) {
      throw new Error("shellout: the host execution service is not connected");
    }
    const payload: SupStartRequest = {
      runId: request.runId ?? randomUUID(),
      ...(request.command === undefined ? {} : { command: request.command }),
      ...(request.script === undefined ? {} : { script: request.script }),
      ...(request.args === undefined ? {} : { args: request.args }),
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.env === undefined ? {} : { env: request.env }),
      timeoutMs: request.timeoutMs,
      ...(request.tmux === undefined ? {} : { tmux: request.tmux }),
      ...(request.pty === undefined ? {} : { pty: request.pty }),
      ...(meta.owner === undefined ? {} : { owner: meta.owner }),
      ...(meta.jobRef === undefined ? {} : { jobRef: meta.jobRef }),
    };
    return await this.control(() =>
      client.request<SupStartResponse>("supStart", payload, {
        deadlineMs: START_DEADLINE_MS,
      }),
    );
  }

  /**
   * Read one run's new output from a caller-held cursor.
   * @param request - run id, cursors, byte budget and how long to wait for bytes.
   * @param options - optional local deadline.
   * @returns the increment plus the run's current facts.
   */
  async readRun(
    request: SupReadRequest,
    options: ShelloutRequestOptions = {},
  ): Promise<SupReadResponse> {
    const client = this.watchClient;
    if (client === undefined) {
      throw new Error("shellout: the data-plane connection is not connected");
    }
    this.counters.watchRequests += 1;
    try {
      return await client.request<SupReadResponse>("supRead", request, {
        deadlineMs: options.deadlineMs ?? Math.max(0, request.maxMs ?? 0) + READ_DEADLINE_MARGIN_MS,
      });
    } catch (error: unknown) {
      this.counters.watchFailures += 1;
      throw error;
    }
  }

  /**
   * Watch one run's output as a subscription.
   *
   * Each requested stream consumes its own offset and is read independently, so
   * a quiet stderr stream cannot delay a busy stdout stream. The underlying
   * wire method is still `supRead`; using the dedicated watch connection keeps
   * that long poll out of the control plane.
   * @param request - run id, streams, starting offsets, wait bound and cancellation.
   * @returns an async stream of increments.
   */
  async *watchRun(request: WatchRunRequest): AsyncIterable<RunWatchEvent> {
    const streams = request.streams ?? (["stdout", "stderr"] as const);
    if (streams.length === 0) return;
    const maxWaitMs = Math.min(
      MAX_WATCH_WAIT_MS,
      Math.max(0, request.maxWaitMs ?? DEFAULT_WATCH_WAIT_MS),
    );
    const queue = new WatchQueue<RunWatchEvent>();
    const controller = new AbortController();
    const abort = (): void => {
      controller.abort();
      queue.close();
    };
    if (request.signal?.aborted === true) abort();
    else request.signal?.addEventListener("abort", abort, { once: true });
    let remaining = streams.length;
    this.counters.watches += 1;
    for (const stream of streams) {
      void (async () => {
        let offset = request.offsets?.[stream] ?? 0;
        try {
          while (!controller.signal.aborted) {
            const part = await this.readRun(
              {
                runId: request.runId,
                stream,
                offset,
                maxMs: maxWaitMs,
              },
              { deadlineMs: maxWaitMs + READ_DEADLINE_MARGIN_MS },
            );
            if (controller.signal.aborted) return;
            offset = part.nextOffset;
            queue.push({
              stream,
              nextOffset: part.nextOffset,
              dataBase64: part.dataBase64,
              settled: part.settled,
              exitCode: part.exitCode,
              signal: part.signal,
              timedOut: part.timedOut,
            });
            if (part.settled) return;
          }
        } catch (error: unknown) {
          if (!controller.signal.aborted) queue.fail(error);
        } finally {
          remaining -= 1;
          if (remaining === 0) queue.close();
        }
      })();
    }
    try {
      for await (const event of queue) yield event;
    } finally {
      controller.abort();
      request.signal?.removeEventListener("abort", abort);
      this.counters.watches -= 1;
    }
  }

  /**
   * Deliver input to a pty run.
   *
   * The run holds the control channel for its lifetime, so a caller's
   * disconnect is not the program's end of input.
   * @param request - run id plus the bytes, base64 encoded.
   * @returns how many bytes were written.
   */
  async writeRun(request: SupWriteRequest): Promise<number> {
    const client = this.supClient;
    if (client === undefined) {
      throw new Error("shellout: the host execution service is not connected");
    }
    // The controller's `supWrite` handler reads the base64 payload from `data`.
    const reply = await this.control(() =>
      client.request<SupWriteResponse>(
        "supWrite",
        { runId: request.runId, data: request.dataBase64 },
        { deadlineMs: CONTROL_DEADLINE_MS },
      ),
    );
    return reply.written;
  }

  /**
   * Set a pty run's terminal size.
   * @param request - run id plus columns and rows.
   * @returns the size the controller recorded.
   */
  async resizeRun(request: SupResizeRequest): Promise<SupResizeResponse> {
    const client = this.supClient;
    if (client === undefined) {
      throw new Error("shellout: the host execution service is not connected");
    }
    return await this.control(() =>
      client.request<SupResizeResponse>("supResize", request, {
        deadlineMs: CONTROL_DEADLINE_MS,
      }),
    );
  }

  /**
   * List supervisor-plane rows, optionally by owner and liveness.
   * @param request - owner filter and whether to include settled rows.
   * @returns the matching rows.
   */
  async listRuns(request: SupListRequest = {}): Promise<readonly SupRunRow[]> {
    const client = this.supClient;
    if (client === undefined) return [];
    const reply = await this.control(() =>
      client.request<SupListResponse>("supList", request, { deadlineMs: CONTROL_DEADLINE_MS }),
    );
    return reply.runs;
  }

  /**
   * Record which session owns a run and which job claims it.
   * @param request - run id plus the opaque owner and job id.
   * @returns whether a row was updated.
   */
  async claimRun(request: SupClaimRequest): Promise<boolean> {
    const client = this.supClient;
    if (client === undefined) return false;
    const reply = await this.control(() =>
      client.request<SupClaimResponse>("supClaim", request, { deadlineMs: CONTROL_DEADLINE_MS }),
    );
    return reply.claimed;
  }

  /**
   * Ask the service to terminate a run that is still in flight.
   * @param runId - id sent with the run.
   * @returns whether the service issued a kill.
   */
  async killRun(runId: string): Promise<boolean> {
    const client = this.killClient ?? this.supClient;
    if (client === undefined) return false;
    try {
      const reply = await this.control(() =>
        client.request<SupKillResponse>("supKill", { runId }, { deadlineMs: CONTROL_DEADLINE_MS }),
      );
      return reply.killed;
    } catch {
      return false;
    }
  }

  close(): void {
    this.closed = true;
    const unique = new Set<ShelloutRpcClient>();
    if (this.supClient !== undefined) unique.add(this.supClient);
    if (this.killClient !== undefined) unique.add(this.killClient);
    if (this.watchClient !== undefined) unique.add(this.watchClient);
    for (const client of unique) client.close();
    this.supClient = undefined;
    this.killClient = undefined;
    this.watchClient = undefined;
  }
}
