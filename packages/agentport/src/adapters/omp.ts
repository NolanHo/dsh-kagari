import type { Context } from "@deepseek-ai/cordis";
import { access, constants, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { resolvePromptParts } from "../attachments.ts";
import { EventQueue } from "../event-queue.ts";
import { disposeManaged, spawnManaged, type ManagedProcess } from "../process.ts";
import type {
  ExternalAdapter,
  ResolvedPromptPart,
  ExternalEvent,
  ExternalSession,
  ProviderRuntimeOptions,
} from "../types.ts";

interface LiveOmp {
  readonly process: ManagedProcess;
  readonly lines: Interface;
  readonly sessionFile: string;
  readonly cwd: string;
  readonly listeners: Set<(frame: Frame) => void>;
  sink?: OmpSink;
}

interface PendingRequest {
  readonly resolve: (frame: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
}

interface OmpSink {
  readonly promptId: string;
  readonly queue: EventQueue;
}

type Frame = Record<string, unknown>;

/**
 * OMP's native RPC adapter (`omp --mode rpc`, newline-delimited JSON).
 * One child owns one OMP session; turn events are mapped into AgentPort's
 * normalized event vocabulary, and resume reattaches the OMP session file.
 */
export class OmpAdapter implements ExternalAdapter {
  readonly id = "omp";
  readonly label = "OMP";
  readonly #ctx: Context;
  readonly #live = new Map<string, LiveOmp>();
  readonly #pending = new Map<string, PendingRequest>();
  #nextId = 0;
  #permission: "allow" | "reject" = "reject";

  constructor(ctx: Context) {
    this.#ctx = ctx;
  }

  async available(options: ProviderRuntimeOptions): Promise<boolean> {
    return await executableExists(options.command);
  }

  async start(options: ProviderRuntimeOptions, cwd: string): Promise<ExternalSession> {
    this.#permission = readPermission(options.permissionMode);
    const live = await this.#launch(options, cwd, []);
    const state = await this.#request(
      live,
      { type: "get_state" },
      options.timeoutMs ?? 600_000,
    ).catch(async (error: unknown) => {
      await disposeManaged(live.process).catch(() => undefined);
      throw error;
    });
    const data = isObject(state.data) ? state.data : {};
    const sessionFile =
      typeof data.sessionFile === "string"
        ? data.sessionFile
        : typeof data.sessionId === "string"
          ? data.sessionId
          : undefined;
    if (sessionFile === undefined) {
      await disposeManaged(live.process);
      throw new Error("agentport/omp: get_state returned no session identity");
    }
    this.#live.set(sessionFile, { ...live, sessionFile, cwd });
    return { remoteId: sessionFile, cwd };
  }

  async resume(
    options: ProviderRuntimeOptions,
    remoteId: string,
    cwd: string,
  ): Promise<ExternalSession> {
    this.#permission = readPermission(options.permissionMode);
    const live = await this.#launch(options, cwd, ["--resume", remoteId]);
    this.#live.set(remoteId, { ...live, sessionFile: remoteId, cwd });
    return { remoteId, cwd };
  }

  async *prompt(
    session: ExternalSession,
    content: readonly ContentBlock[],
    signal: AbortSignal,
    _options: ProviderRuntimeOptions,
  ): AsyncIterable<ExternalEvent> {
    const live = this.#live.get(session.remoteId);
    if (live === undefined) {
      throw new Error(`agentport/omp: session "${session.remoteId}" is not live`);
    }
    const promptId = `prompt-${++this.#nextId}`;
    const queue = new EventQueue();
    const sink: OmpSink = { promptId, queue };
    live.sink = sink;
    const resolved = await resolvePromptParts(this.#ctx, content, signal);
    const promptInput = await ompPromptInput(resolved);
    const onAbort = (): void => {
      this.#write(live, { type: "abort" });
      queue.end();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const listener = (frame: Frame): void => this.#onFrame(frame, sink);
    live.listeners.add(listener);
    void this.#request(live, {
      id: promptId,
      type: "prompt",
      message: promptInput.message,
      ...(promptInput.images.length === 0 ? {} : { images: promptInput.images }),
    })
      .then((response) => {
        if (response.success === false) {
          queue.fail(new Error(readString(response, "error") ?? "OMP prompt failed"));
          return;
        }
        const data = isObject(response.data) ? response.data : {};
        if (data.agentInvoked === false) {
          queue.push({ kind: "turn_end", stopReason: "completed" });
          queue.end();
        }
      })
      .catch((error: unknown) => queue.fail(error));
    try {
      for (;;) {
        const next = await queue.next();
        if (next.done) break;
        yield next.value;
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      live.listeners.delete(listener);
      if (live.sink === sink) live.sink = undefined;
      await promptInput.cleanup();
    }
  }

  async cancel(session: ExternalSession): Promise<void> {
    const live = this.#live.get(session.remoteId);
    if (live !== undefined) this.#write(live, { type: "abort" });
  }

  async dispose(session: ExternalSession): Promise<void> {
    const live = this.#live.get(session.remoteId);
    if (live === undefined) return;
    this.#live.delete(session.remoteId);
    live.sink?.queue.end();
    this.#write(live, { type: "abort" });
    live.lines.close();
    await disposeManaged(live.process);
  }

  async #launch(
    options: ProviderRuntimeOptions,
    cwd: string,
    extra: string[],
  ): Promise<Omit<LiveOmp, "sessionFile">> {
    const managed = spawnManaged(
      this.#ctx,
      [options.command, ...options.args, ...ompHarnessArgs(options), ...extra],
      cwd,
      options.env,
      options.disposeGraceMs,
    );
    const lines = createInterface({ input: managed.stdout, crlfDelay: Infinity });
    const listeners = new Set<(frame: Frame) => void>();
    const live: Omit<LiveOmp, "sessionFile"> = { process: managed, lines, cwd, listeners };
    const ready = Promise.withResolvers<void>();
    lines.on("line", (line) => {
      let frame: Frame;
      try {
        frame = JSON.parse(line) as Frame;
      } catch {
        return;
      }
      this.#accept(frame, ready, live);
    });
    managed.handle.done.then(
      async (outcome) => {
        const detail = await managed.stderrTail().catch(() => "");
        const error = new Error(
          `agentport/omp: child exited (code ${outcome.exitCode ?? "null"}, signal ${outcome.signal ?? "null"})` +
            (detail === "" ? "" : `: ${detail}`),
        );
        ready.reject(error);
        for (const pending of this.#pending.values()) pending.reject(error);
        this.#pending.clear();
        live.sink?.queue.fail(error);
      },
      (error: unknown) => {
        const reason = error instanceof Error ? error : new Error(String(error));
        ready.reject(reason);
        for (const pending of this.#pending.values()) pending.reject(reason);
        this.#pending.clear();
        live.sink?.queue.fail(error);
      },
    );
    try {
      await ready.promise;
    } catch (error) {
      await disposeManaged(managed);
      throw error;
    }
    return live;
  }

  #accept(
    frame: Frame,
    ready: PromiseWithResolvers<void>,
    live: Omit<LiveOmp, "sessionFile">,
  ): void {
    const type = readString(frame, "type");
    if (type === "ready") {
      ready.resolve();
      return;
    }
    if (type === "response") {
      const id = readString(frame, "id");
      if (id === undefined) return;
      const pending = this.#pending.get(id);
      if (pending === undefined) return;
      this.#pending.delete(id);
      pending.resolve(frame);
      return;
    }
    if (type === "extension_ui_request") {
      void this.#handleUiRequest(frame, live);
      return;
    }
    for (const listener of live.listeners) listener(frame);
  }

  #onFrame(frame: Frame, sink: OmpSink): void {
    const type = readString(frame, "type");
    switch (type) {
      case "message_update": {
        const delta = isObject(frame.assistantMessageEvent)
          ? frame.assistantMessageEvent
          : undefined;
        if (delta === undefined) return;
        const deltaType = readString(delta, "type");
        const text = readString(delta, "delta");
        if (text === undefined) return;
        if (deltaType === "text_delta") {
          sink.queue.push({ kind: "text_delta", text });
        } else if (deltaType === "thinking_delta") {
          sink.queue.push({ kind: "thinking_delta", text });
        }
        return;
      }
      case "message_end": {
        const message = isObject(frame.message) ? frame.message : undefined;
        if (message === undefined || readString(message, "role") !== "assistant") return;
        const errorMessage = readString(message, "errorMessage");
        if (readString(message, "stopReason") === "error" && errorMessage !== undefined) {
          sink.queue.push({ kind: "status_note", message: errorMessage, level: "warn" });
        }
        const usage = isObject(message.usage) ? message.usage : undefined;
        if (usage === undefined) return;
        sink.queue.push({
          kind: "usage",
          inputTokens: numberField(usage, "input"),
          outputTokens: numberField(usage, "output"),
          cacheReadTokens: numberField(usage, "cacheRead"),
          cacheWriteTokens: numberField(usage, "cacheWrite"),
        });
        return;
      }
      case "tool_execution_start": {
        const id = readString(frame, "toolCallId");
        const name = readString(frame, "toolName");
        if (id === undefined || name === undefined) return;
        sink.queue.push({
          kind: "tool_start",
          id,
          name,
          input: frame.args,
        });
        return;
      }
      case "tool_execution_update": {
        const id = readString(frame, "toolCallId");
        if (id === undefined) return;
        sink.queue.push({
          kind: "tool_update",
          id,
          output: contentText(frame.partialResult),
        });
        return;
      }
      case "tool_execution_end": {
        const id = readString(frame, "toolCallId");
        if (id === undefined) return;
        sink.queue.push({
          kind: "tool_end",
          id,
          output: contentText(frame.result),
          isError:
            frame.isError === true || (isObject(frame.result) && frame.result.isError === true),
        });
        return;
      }
      case "prompt_result": {
        const id = readString(frame, "id");
        if (id !== undefined && id !== sink.promptId) return;
        const status = readString(frame, "status") ?? "completed";
        const errorMessage = ompErrorMessage(frame);
        sink.queue.push({
          kind: "turn_end",
          stopReason: status,
          ...(errorMessage === undefined ? {} : { error: { message: errorMessage } }),
        });
        sink.queue.end();
        return;
      }
      case "session_settled":
        sink.queue.end();
        return;
      default:
        return;
    }
  }

  async #handleUiRequest(frame: Frame, live: Omit<LiveOmp, "sessionFile">): Promise<void> {
    const id = readString(frame, "id");
    if (id === undefined) return;
    const method = readString(frame, "method");
    if (method === "confirm") {
      this.#respondUi(live, {
        type: "extension_ui_response",
        id,
        confirmed: this.#permission === "allow",
      });
      return;
    }
    if (method === "select") {
      const options = Array.isArray(frame.options)
        ? frame.options.filter((value): value is string => typeof value === "string")
        : [];
      const allow = this.#permission === "allow";
      const choice = options.find((option) =>
        allow ? /approve|allow|yes/i.test(option) : /deny|reject|no/i.test(option),
      );
      if (choice !== undefined) {
        this.#respondUi(live, { type: "extension_ui_response", id, value: choice });
      } else {
        this.#respondUi(live, { type: "extension_ui_response", id, cancelled: true });
      }
      return;
    }
    if (method === "input" || method === "editor") {
      this.#respondUi(live, { type: "extension_ui_response", id, value: "" });
      return;
    }
    if (method === "ask") {
      this.#respondUi(live, { type: "extension_ui_response", id, cancelled: true });
    }
  }

  #respondUi(live: Omit<LiveOmp, "sessionFile">, frame: Frame): void {
    this.#write(live, frame);
  }

  #request(live: Omit<LiveOmp, "sessionFile">, command: Frame, timeoutMs?: number): Promise<Frame> {
    const id = readString(command, "id") ?? `req-${++this.#nextId}`;
    const { promise, resolve, reject } = Promise.withResolvers<Frame>();
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            const pending = this.#pending.get(id);
            if (pending === undefined) return;
            this.#pending.delete(id);
            pending.reject(
              new Error(`agentport/omp: request "${id}" timed out after ${timeoutMs}ms`),
            );
          }, timeoutMs);
    this.#pending.set(id, {
      resolve: (frame) => {
        if (timer !== undefined) clearTimeout(timer);
        resolve(frame);
      },
      reject: (error) => {
        if (timer !== undefined) clearTimeout(timer);
        reject(error);
      },
    });
    this.#write(live, { ...command, id });
    return promise;
  }

  #write(live: Omit<LiveOmp, "sessionFile">, frame: Frame): void {
    live.process.stdin.write(`${JSON.stringify(frame)}\n`);
  }
}

interface OmpPromptInput {
  readonly message: string;
  readonly images: { type: "image"; data: string; mimeType: string }[];
  cleanup(): Promise<void>;
}

async function ompPromptInput(parts: readonly ResolvedPromptPart[]): Promise<OmpPromptInput> {
  const texts: string[] = [];
  const images: { type: "image"; data: string; mimeType: string }[] = [];
  let tempDir: string | undefined;
  for (const part of parts) {
    if (part.type === "text") {
      texts.push(part.text);
    } else if (part.type === "image") {
      images.push({ type: "image", data: part.data, mimeType: part.mediaType });
    } else {
      tempDir ??= await mkdtemp(join(tmpdir(), "agentport-omp-"));
      const path = join(tempDir, part.name);
      await writeFile(path, part.data);
      texts.push(`[attached file: ${part.name} (${part.bytes} bytes)]\n${path}`);
    }
  }
  return {
    message: texts.join("\n"),
    images,
    async cleanup() {
      if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true });
    },
  };
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .flatMap((block) => {
        if (!isObject(block)) return [];
        return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
      })
      .join("\n");
  }
  if (isObject(value) && Array.isArray(value.content)) {
    return contentText(value.content);
  }
  return value === undefined ? "" : JSON.stringify(value);
}

function numberField(value: Frame, key: string): number {
  const field = value[key];
  return typeof field === "number" && Number.isFinite(field) ? field : 0;
}

/**
 * Extract a structured error message from an OMP `prompt_result` frame when
 * the upstream turn fails or errors.
 */
export function ompErrorMessage(frame: Frame): string | undefined {
  const direct = readString(frame, "error");
  if (direct !== undefined && direct.trim() !== "") return direct.trim();
  if (isObject(frame.error)) {
    const nested = readString(frame.error, "message");
    if (nested !== undefined && nested.trim() !== "") return nested.trim();
  }
  const status = readString(frame, "status");
  if (status === "error" || status === "failed") {
    return readString(frame, "message") ?? `OMP turn ${status}`;
  }
  return undefined;
}

function readString(value: Frame, key: string): string | undefined {
  const field = value[key];
  return typeof field === "string" ? field : undefined;
}

function isObject(value: unknown): value is Frame {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPermission(value: string | undefined): "allow" | "reject" {
  return value === "allow" || value === "approve-for-me" ? "allow" : "reject";
}

async function executableExists(command: string): Promise<boolean> {
  if (command.includes("/") || command.includes("\\")) return await canExecute(command);
  const path = process.env.PATH ?? "";
  for (const entry of path.split(delimiter)) {
    if (entry === "") continue;
    if (await canExecute(join(entry, command))) return true;
  }
  return false;
}

async function canExecute(path: string): Promise<boolean> {
  try {
    await access(isAbsolute(path) ? path : join(process.cwd(), path), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function ompHarnessArgs(options: ProviderRuntimeOptions): string[] {
  const args: string[] = [];
  if (options.appendSystemPrompt !== undefined && options.appendSystemPrompt.trim() !== "") {
    args.push(`--append-system-prompt=${options.appendSystemPrompt}`);
  }
  if (options.model !== undefined) args.push(`--model=${options.model}`);
  if (options.reasoningEffort !== undefined) args.push(`--thinking=${options.reasoningEffort}`);
  return args;
}
