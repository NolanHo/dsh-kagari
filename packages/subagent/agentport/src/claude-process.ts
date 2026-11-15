import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { SubprocessHandle, SubprocessSpawnSpec } from "@deepseek-ai/dsh-subprocess";
import { scrubbedParentEnv } from "@deepseek-ai/dsh-subprocess";
import { EventEmitter } from "node:events";

/**
 * Project the SDK's composed environment onto the subprocess seam, preserving
 * the SDK's removals as explicit tombstones.
 */
export function sdkEnvironmentOverlay(env: SpawnOptions["env"]): NodeJS.ProcessEnv {
  const overlay: NodeJS.ProcessEnv = { ...env };
  for (const name of Object.keys(scrubbedParentEnv())) {
    if (!(name in env)) overlay[name] = undefined;
  }
  return overlay;
}

/** Translate one SDK custom-spawn request to the shared managed process owner. */
export function claudeSpawnSpec(options: SpawnOptions, graceMs: number): SubprocessSpawnSpec {
  if (options.cwd === undefined || options.cwd.length === 0) {
    throw new Error("agentport/claude: SDK spawn request omitted its workspace");
  }
  return {
    argv: [options.command, ...options.args],
    cwd: options.cwd,
    stdio: { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    graceMs,
    signal: options.signal,
    env: sdkEnvironmentOverlay(options.env),
  };
}

/** SDK-facing view of one managed Claude Code process. */
export class ManagedClaudeCodeProcess implements SpawnedProcess {
  readonly stdin;
  readonly stdout;
  readonly #events = new EventEmitter();
  #outcome: { exitCode: number | null; signal: NodeJS.Signals | null } | undefined;
  #killRequested = false;

  constructor(private readonly child: SubprocessHandle) {
    this.stdin = child.stdin as NonNullable<SubprocessHandle["stdin"]>;
    this.stdout = child.stdout as NonNullable<SubprocessHandle["stdout"]>;
    this.#events.on("error", () => {});
    void child.done.then(
      (outcome) => {
        this.#outcome = outcome;
        this.#events.emit("exit", outcome.exitCode, outcome.signal);
      },
      (error: unknown) => {
        this.#events.emit("error", error instanceof Error ? error : new Error(String(error)));
      },
    );
  }

  get killed(): boolean {
    return this.#killRequested;
  }

  get exitCode(): number | null {
    return this.#outcome?.exitCode ?? null;
  }

  get signalCode(): NodeJS.Signals | null {
    return this.#outcome?.signal ?? null;
  }

  kill(): boolean {
    if (this.#killRequested || this.#outcome !== undefined) return false;
    this.#killRequested = true;
    this.child.terminate();
    return true;
  }

  on(
    event: "exit" | "error",
    listener:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | ((error: Error) => void),
  ): void {
    this.#events.on(event, listener);
  }

  once(
    event: "exit" | "error",
    listener:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | ((error: Error) => void),
  ): void {
    this.#events.once(event, listener);
  }

  off(
    event: "exit" | "error",
    listener:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | ((error: Error) => void),
  ): void {
    this.#events.off(event, listener);
  }
}
