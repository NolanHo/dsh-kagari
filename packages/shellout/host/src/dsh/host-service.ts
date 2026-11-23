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
import { isAbsolute, join } from "node:path";

import type {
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

import type { ShelloutClient } from "../core/client.js";
import { resolveHost, sshWordsFor, splitTarget, type HostEntry, type Hosts } from "./hosts.js";
import { aliasesFromSshConfig } from "./ssh-aliases.js";
import type { ResolvedShelloutConfig } from "./provider.js";

/** Options needed to reach configured hosts. */
export interface ShelloutHostsOptions {
  readonly hosts: Hosts;
  readonly autoAliases?: boolean;
  readonly config: ResolvedShelloutConfig;
}

/**
 * Named host resolution plus the two service calls the tool needs.
 *
 * A tool call holds one `supRun` request; cancellation is sent on a second
 * connection so it is never queued behind the request it is cancelling.
 */
/** Expand a leading `~` in an env-file path without invoking a shell. */
function envFilePath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return isAbsolute(value) ? value : value;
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
  private supClient: ShelloutClient | undefined;
  private killClient: ShelloutClient | undefined;

  /** @param options - configured hosts and display limits. */
  constructor(private readonly options: ShelloutHostsOptions) {
    this.sshAliases = options.autoAliases === false ? [] : aliasesFromSshConfig();
  }

  /** Upper bound applied to a per-call deadline. */
  get maxTimeoutMs(): number {
    return this.options.config.maxTimeoutMs;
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
   * Bind the controller-side service connection used for per-command hosts.
   * @param client - the connected local service.
   * @param killClient - an independent connection used only for cancellation.
   */
  setServiceClient(client: ShelloutClient, killClient?: ShelloutClient): void {
    this.supClient = client;
    this.killClient = killClient;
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
      timeoutMs: request.timeoutMs,
      ...(request.tmux === undefined ? {} : { tmux: request.tmux }),
      ...(request.pty === undefined ? {} : { pty: request.pty }),
    };
    return await client.request<SupRunResponse>("supRun", payload);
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
      timeoutMs: request.timeoutMs,
      ...(request.tmux === undefined ? {} : { tmux: request.tmux }),
      ...(request.pty === undefined ? {} : { pty: request.pty }),
      ...(meta.owner === undefined ? {} : { owner: meta.owner }),
      ...(meta.jobRef === undefined ? {} : { jobRef: meta.jobRef }),
    };
    return await client.request<SupStartResponse>("supStart", payload);
  }

  /**
   * Read one run's new output from a caller-held cursor.
   * @param request - run id, cursors, byte budget and how long to wait for bytes.
   * @returns the increment plus the run's current facts.
   */
  async readRun(request: SupReadRequest): Promise<SupReadResponse> {
    const client = this.supClient;
    if (client === undefined) {
      throw new Error("shellout: the host execution service is not connected");
    }
    return await client.request<SupReadResponse>("supRead", request);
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
    const reply = await client.request<SupWriteResponse>("supWrite", request);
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
    return await client.request<SupResizeResponse>("supResize", request);
  }

  /**
   * List supervisor-plane rows, optionally by owner and liveness.
   * @param request - owner filter and whether to include settled rows.
   * @returns the matching rows.
   */
  async listRuns(request: SupListRequest = {}): Promise<readonly SupRunRow[]> {
    const client = this.supClient;
    if (client === undefined) return [];
    const reply = await client.request<SupListResponse>("supList", request);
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
    const reply = await client.request<SupClaimResponse>("supClaim", request);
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
      const reply = await client.request<SupKillResponse>("supKill", { runId });
      return reply.killed;
    } catch {
      return false;
    }
  }

  close(): void {
    this.closed = true;
    this.killClient?.close();
    this.killClient = undefined;
  }
}
