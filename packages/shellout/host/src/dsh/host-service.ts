/**
 * Named-host bindings shared by the `shell` tool and other host-aware plugins.
 *
 * The service owns installation, supervision, and output; this class only
 * resolves a configured alias and forwards one structured request over the
 * controller's service connection.
 */
import { randomUUID } from "node:crypto";

import type { SupKillResponse, SupRunRequest, SupRunResponse } from "dsh-shellout-protocol";
import type { ShelloutClient } from "../core/client.js";
import { resolveHost, sshWordsFor, splitTarget, type Hosts } from "./hosts.js";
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
    return this.options.config.local.maxTimeoutMs;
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
      host: {
        target: splitTarget(entry.target).destination,
        ssh: sshWordsFor(entry),
        ...(entry.root === undefined ? {} : { root: entry.root }),
        ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
      },
      ...(request.command === undefined ? {} : { command: request.command }),
      ...(request.script === undefined ? {} : { script: request.script }),
      ...(request.args === undefined ? {} : { args: request.args }),
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      timeoutMs: request.timeoutMs,
      ...(request.tmux === undefined ? {} : { tmux: request.tmux }),
    };
    return await client.request<SupRunResponse>("supRun", payload);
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

  /** Close the service connections owned by this binding. */
  close(): void {
    this.closed = true;
    this.killClient?.close();
    this.killClient = undefined;
  }
}
