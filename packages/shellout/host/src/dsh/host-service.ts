/**
 * Named-host bindings shared by the `shell` tool and the execution tools.
 *
 * The tool surface and the runtime adapters must reach a host through one
 * connection cache, one ssh-path decision, and one script upload path. This
 * class owns those facts; it is published as `shelloutHosts` so a plugin that
 * constructs python/node commands can execute them on the same host without
 * opening a second transport.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { basename } from "node:path";

import type { ShellExecRequest, ShellExecSpec, ShellExecution } from "@deepseek-ai/dsh-shell";

import type { ShelloutClient } from "../core/client.js";
import { startDirect, probePlatform } from "./direct.js";
import {
  attachArgv,
  resolveHost,
  sshWordsFor,
  splitTarget,
  type HostEntry,
  type Hosts,
} from "./hosts.js";
import { aliasesFromSshConfig } from "./ssh-aliases.js";
import { startOn, type ResolvedShelloutConfig } from "./provider.js";

/** One connection per host, kept for the life of the plugin. */
interface HostBinding {
  readonly client: ShelloutClient;
}

/** What an uploaded single script reports. */
export interface UploadedScript {
  /** Absolute path on the target host. */
  readonly path: string;
  /** Remove the per-execution directory; best effort. */
  cleanup(): Promise<void>;
}

/** Options needed to reach configured hosts. */
export interface ShelloutHostsOptions {
  readonly hosts: Hosts;
  readonly autoAliases?: boolean;
  readonly runnerPath?: string;
  readonly config: ResolvedShelloutConfig;
  readonly connect: (argv: readonly string[]) => Promise<ShelloutClient>;
}

/** Quote one word for a POSIX shell. */
function quote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Run one ssh command to completion, optionally writing stdin. */
async function sshRun(
  entry: HostEntry,
  script: string,
  input: Buffer | undefined,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<{ readonly stderr: string }> {
  options.signal?.throwIfAborted();
  const [program, ...rest] = sshWordsFor(entry);
  const child = spawn(program!, [...rest, "--", splitTarget(entry.target).destination, script], {
    stdio: [input === undefined ? "ignore" : "pipe", "ignore", "pipe"],
  });
  let stderr = "";
  const stderrCap = 64 * 1024;
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length >= stderrCap) return;
    stderr += chunk.toString();
    if (stderr.length > stderrCap) stderr = stderr.slice(0, stderrCap);
  });
  // A closed stdin after the remote side exits is an expected transport race.
  child.stdin?.on("error", () => {});
  if (input !== undefined) child.stdin?.end(input);
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
  }, options.timeoutMs ?? 60_000);
  const onAbort = (): void => {
    child.kill("SIGTERM");
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted === true) onAbort();
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => {
        if (timedOut) reject(new Error("shellout: ssh upload or cleanup timed out"));
        else if (options.signal?.aborted === true)
          reject(new Error("shellout: ssh upload or cleanup aborted"));
        else if (code === 0) resolve();
        else
          reject(new Error(`shellout: ssh exited ${String(code)}: ${stderr.trim().slice(0, 400)}`));
      });
    });
  } finally {
    clearTimeout(deadline);
    options.signal?.removeEventListener("abort", onAbort);
  }
  return { stderr };
}

/**
 * Persistent host bindings.
 *
 * A single script is uploaded over ssh with `cat`; the execution core does not
 * depend on rsync and never mirrors a directory. Multi-file workspace sync is
 * an explicit `bash` action by the caller.
 */
export class ShelloutHosts {
  private readonly bindings = new Map<string, HostBinding>();
  private readonly pending = new Map<string, Promise<HostBinding>>();
  private readonly paths = new Map<string, "runner" | "ssh">();
  private readonly live = new Map<
    ShelloutClient,
    Set<import("../core/execution.js").RemoteExecution>
  >();
  private readonly direct = new Set<ShellExecution>();
  private readonly lossTimers = new Map<ShelloutClient, NodeJS.Timeout>();
  private sshAliases: readonly string[];
  private closed = false;

  /** @param options - configured hosts and connector. */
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
  entryFor(alias: string): HostEntry {
    try {
      return resolveHost(this.options.hosts, alias, { aliases: this.sshAliases });
    } catch (error) {
      if (this.options.autoAliases === false) throw error;
      this.sshAliases = aliasesFromSshConfig();
      return resolveHost(this.options.hosts, alias, { aliases: this.sshAliases });
    }
  }

  /**
   * The transport a host uses. A declared mode wins; otherwise a Linux
   * x86_64/aarch64 host can run the runner and anything else uses ssh.
   * @param alias - host name.
   * @returns the selected path.
   */
  async pathFor(alias: string): Promise<"runner" | "ssh"> {
    const entry = this.entryFor(alias);
    if (entry.mode !== undefined) return entry.mode;
    const known = this.paths.get(alias);
    if (known !== undefined) return known;
    const platform = await probePlatform(entry);
    const chosen =
      platform === undefined
        ? "runner"
        : platform.os === "Linux" && (platform.arch === "x86_64" || platform.arch === "aarch64")
          ? "runner"
          : "ssh";
    this.paths.set(alias, chosen);
    return chosen;
  }

  /**
   * Execute one command on a host through the same handle vocabulary as the
   * local executor.
   * @param alias - host name.
   * @param request - command, cwd, deadline and cancellation.
   * @returns the execution handle.
   */
  async execute(alias: string, request: ShellExecRequest): Promise<ShellExecution> {
    if (this.closed) throw new Error("shellout: host service is closed");
    request.signal?.throwIfAborted();
    const entry = this.entryFor(alias);
    const timeoutMs = Math.min(
      request.timeoutMs ?? this.options.config.local.timeoutMs,
      this.options.config.local.maxTimeoutMs,
    );
    if ((await this.pathFor(alias)) === "ssh") {
      const cwd = request.workdir ?? entry.cwd;
      const execution = startDirect(entry, {
        command: request.command,
        ...(cwd === undefined ? {} : { cwd }),
        ...(entry.shell === undefined ? {} : { shell: entry.shell }),
        timeoutMs,
        ...(request.onExpiry === undefined ? {} : { onExpiry: request.onExpiry }),
        ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      this.direct.add(execution);
      void execution.done.finally(() => {
        this.direct.delete(execution);
      });
      return execution;
    }
    const binding = await this.bindingFor(alias);
    const descriptor = binding.client.descriptor;
    const effectiveTimeout = Math.min(timeoutMs, descriptor.maxTimeoutMs);
    const spec: ShellExecSpec = {
      command: request.command,
      workdir: request.workdir ?? entry.cwd ?? descriptor.cwd,
      timeoutMs: effectiveTimeout,
      onExpiry: request.onExpiry ?? "kill",
      stdoutMaxBytes: request.stdoutMaxBytes ?? descriptor.maxOutputBytes,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
      ...(request.env === undefined ? {} : { env: request.env }),
      ...(request.dshEnv === undefined ? {} : { dshEnv: request.dshEnv }),
      sandboxPolicy: undefined,
    };
    const started = await startOn(
      binding.client,
      { ...this.options.config, remoteHost: alias, remoteCwd: request.workdir ?? entry.cwd },
      spec,
      { remote: true },
    );
    this.track(binding.client, started.remote);
    return started.execution;
  }

  /**
   * Upload one local script to a per-execution remote directory.
   *
   * The upload is deliberately file-only: a directory, its imports, or a
   * workspace are the caller's sync responsibility. The returned cleanup
   * removes only the directory this call created.
   *
   * @param alias - host name.
   * @param source - local file path (used for the remote basename).
   * @param options - bytes already read through the harness fs service.
   * @returns the remote path and a cleanup function.
   */
  async upload(
    alias: string,
    source: string,
    options: {
      readonly bytes: Uint8Array;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<UploadedScript> {
    if (this.closed) throw new Error("shellout: host service is closed");
    const entry = this.entryFor(alias);
    const bytes = Buffer.from(options.bytes);
    if (bytes.byteLength > 16 * 1024 * 1024) {
      throw new Error("shellout: single-script upload is limited to 16 MiB");
    }
    const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const candidate = basename(source).replaceAll(/[^A-Za-z0-9._-]/g, "_") || "script";
    const name = candidate === "." || candidate === ".." ? "script" : candidate;
    const directory = `/tmp/dsh-shellout-scripts-${process.getuid?.() ?? "user"}-${digest}-${randomUUID()}`;
    const remotePath = `${directory}/${name}`;
    const uploadOptions = {
      timeoutMs: options.timeoutMs ?? 60_000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };
    try {
      await sshRun(
        entry,
        `umask 077 && mkdir ${quote(directory)} && [ -O ${quote(directory)} ] && [ ! -L ${quote(directory)} ] && cat > ${quote(remotePath)} && chmod 600 ${quote(remotePath)}`,
        bytes,
        uploadOptions,
      );
    } catch (error) {
      await sshRun(entry, `rm -rf ${quote(directory)}`, undefined, {
        timeoutMs: 5_000,
      }).catch(() => {});
      throw error;
    }
    return {
      path: remotePath,
      cleanup: async () => {
        await sshRun(entry, `rm -rf ${quote(directory)}`, undefined, {
          timeoutMs: 5_000,
        }).catch(() => {});
      },
    };
  }

  /** Close every cached host connection. */
  close(): void {
    this.closed = true;
    for (const client of this.live.keys()) this.abortClient(client);
    for (const execution of this.direct) execution.kill();
    this.direct.clear();
    for (const timer of this.lossTimers.values()) clearTimeout(timer);
    this.lossTimers.clear();
    for (const binding of this.bindings.values()) binding.client.close();
    this.bindings.clear();
  }

  private track(
    client: ShelloutClient,
    execution: import("../core/execution.js").RemoteExecution,
  ): void {
    const set = this.live.get(client) ?? new Set();
    set.add(execution);
    this.live.set(client, set);
    void execution.done.finally(() => {
      set.delete(execution);
      if (set.size === 0) this.live.delete(client);
    });
  }

  private abortClient(client: ShelloutClient): void {
    const timer = this.lossTimers.get(client);
    if (timer !== undefined) clearTimeout(timer);
    this.lossTimers.delete(client);
    const set = this.live.get(client);
    if (set === undefined) return;
    for (const execution of set) execution.abortLost("shellout: runner lost");
    this.live.delete(client);
  }

  private async bindingFor(alias: string): Promise<HostBinding> {
    const existing = this.bindings.get(alias);
    if (existing !== undefined) return existing;
    const pending = this.pending.get(alias);
    if (pending !== undefined) return await pending;
    const connection = (async () => {
      const client = await this.options.connect(
        attachArgv(this.entryFor(alias), this.options.runnerPath),
      );
      if (this.closed) {
        client.close();
        throw new Error("shellout: host service is closed");
      }
      const binding = { client };
      this.bindings.set(alias, binding);
      client.onClose(() => {
        this.abortClient(client);
        if (this.bindings.get(alias) === binding) this.bindings.delete(alias);
      });
      client.onDisconnect(() => {
        const timer = setTimeout(
          () => this.abortClient(client),
          this.options.config.disconnectGraceMs,
        );
        timer.unref();
        this.lossTimers.set(client, timer);
      });
      client.onReconnect(() => {
        const timer = this.lossTimers.get(client);
        if (timer !== undefined) clearTimeout(timer);
        this.lossTimers.delete(client);
        const held = new Map(client.executions.map((entry) => [entry.executionId, entry]));
        for (const execution of this.live.get(client) ?? []) {
          const facts = held.get(execution.executionId);
          if (facts === undefined) execution.abortLost("shellout: runner lost");
          else if (facts.state !== "running") execution.settleFromFacts(facts);
        }
      });
      return binding;
    })();
    this.pending.set(alias, connection);
    try {
      return await connection;
    } finally {
      this.pending.delete(alias);
    }
  }
}
