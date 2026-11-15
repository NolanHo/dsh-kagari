import type { Context } from "@deepseek-ai/cordis";
import { access, constants, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { resolvePromptParts } from "../attachments.ts";
import { EventQueue } from "../event-queue.ts";
import { JsonRpcPeer } from "../json-rpc.ts";
import { disposeManaged, spawnManaged, type ManagedProcess } from "../process.ts";
import type {
  ExternalAdapter,
  ResolvedPromptPart,
  ExternalEvent,
  ExternalSession,
  ProviderRuntimeOptions,
} from "../types.ts";

interface LiveCodex {
  readonly peer: JsonRpcPeer;
  readonly process: ManagedProcess;
  readonly threadId: string;
  readonly cwd: string;
}

interface CodexSink {
  readonly queue: EventQueue;
  readonly streamed: Set<string>;
  turnId?: string;
}

type JsonObject = Record<string, unknown>;

/** Codex's official app-server (JSON-RPC over stdio) adapter. */
export class CodexAdapter implements ExternalAdapter {
  readonly id = "codex";
  readonly label = "Codex";
  readonly supportsModel = true;
  readonly #ctx: Context;
  readonly #live = new Map<string, LiveCodex>();
  readonly #sinks = new Map<string, CodexSink>();
  #permission: "allow" | "reject" = "reject";

  constructor(ctx: Context) {
    this.#ctx = ctx;
  }

  async available(options: ProviderRuntimeOptions): Promise<boolean> {
    return await executableExists(options.codexPath ?? process.env.CODEX_BIN ?? options.command);
  }

  async start(options: ProviderRuntimeOptions, cwd: string): Promise<ExternalSession> {
    this.#permission = readPermission(options.permissionMode);
    const launched = await this.#launch(options, cwd);
    const peer = launched.peer;
    const developerInstructions = codexDeveloperInstructions(options);
    try {
      const response = await peer.request("thread/start", {
        cwd,
        ephemeral: false,
        ...codexPolicy(options.permissionMode),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: options.reasoningEffort }),
        ...(developerInstructions === undefined ? {} : { developerInstructions }),
      });
      const threadId = readThreadId(response);
      this.#live.set(threadId, { peer, process: launched.process, threadId, cwd });
      return { remoteId: threadId, cwd };
    } catch (error) {
      peer.close();
      await disposeManaged(launched.process);
      throw error;
    }
  }

  async resume(
    options: ProviderRuntimeOptions,
    remoteId: string,
    cwd: string,
  ): Promise<ExternalSession> {
    this.#permission = readPermission(options.permissionMode);
    const launched = await this.#launch(options, cwd);
    const peer = launched.peer;
    const developerInstructions = codexDeveloperInstructions(options);
    try {
      await peer.request("thread/resume", {
        threadId: remoteId,
        cwd,
        ...codexPolicy(options.permissionMode),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: options.reasoningEffort }),
        ...(developerInstructions === undefined ? {} : { developerInstructions }),
      });
      this.#live.set(remoteId, { peer, process: launched.process, threadId: remoteId, cwd });
      return { remoteId, cwd };
    } catch (error) {
      peer.close();
      await disposeManaged(launched.process);
      throw error;
    }
  }

  async *prompt(
    session: ExternalSession,
    content: readonly ContentBlock[],
    signal: AbortSignal,
    _options: ProviderRuntimeOptions,
  ): AsyncIterable<ExternalEvent> {
    const live = this.#live.get(session.remoteId);
    if (live === undefined) {
      throw new Error(`agentport/codex: thread "${session.remoteId}" is not live`);
    }
    const sink: CodexSink = { queue: new EventQueue(), streamed: new Set() };
    this.#sinks.set(session.remoteId, sink);
    const promptInput = await codexPromptInput(
      await resolvePromptParts(this.#ctx, content, signal),
    );
    const onAbort = (): void => {
      const turnId = sink.turnId;
      if (turnId !== undefined) {
        void live.peer
          .request("turn/interrupt", { threadId: session.remoteId, turnId })
          .catch(() => undefined);
      }
      sink.queue.end();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const running = live.peer
      .request("turn/start", {
        threadId: session.remoteId,
        input: promptInput.input,
      })
      .then((response) => {
        sink.turnId = readTurnId(response) ?? sink.turnId;
      })
      .catch((error: unknown) => {
        sink.queue.fail(error);
      });
    try {
      for (;;) {
        const next = await sink.queue.next();
        if (next.done) break;
        yield next.value;
      }
      await running;
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.#sinks.delete(session.remoteId);
      await promptInput.cleanup();
    }
  }

  async cancel(session: ExternalSession): Promise<void> {
    const live = this.#live.get(session.remoteId);
    const sink = this.#sinks.get(session.remoteId);
    if (live === undefined || sink?.turnId === undefined) return;
    await live.peer
      .request("turn/interrupt", {
        threadId: session.remoteId,
        turnId: sink.turnId,
      })
      .catch(() => undefined);
  }

  async dispose(session: ExternalSession): Promise<void> {
    const live = this.#live.get(session.remoteId);
    if (live === undefined) return;
    this.#live.delete(session.remoteId);
    this.#sinks.delete(session.remoteId);
    live.peer.close();
    await disposeManaged(live.process);
  }

  async #launch(
    options: ProviderRuntimeOptions,
    cwd: string,
  ): Promise<{ peer: JsonRpcPeer; process: ManagedProcess }> {
    const command = options.codexPath ?? process.env.CODEX_BIN ?? options.command;
    const managed = spawnManaged(
      this.#ctx,
      [command, ...options.args],
      cwd,
      options.env,
      options.disposeGraceMs,
    );
    const peer = new JsonRpcPeer({
      stdin: managed.stdin,
      stdout: managed.stdout,
      done: managed.handle.done,
      close: () => managed.handle.terminate(),
    });
    peer.onNotification((method, params) => this.#onNotification(method, params));
    peer.onRequest("item/commandExecution/requestApproval", () =>
      Promise.resolve(this.#approvalDecision()),
    );
    peer.onRequest("item/fileChange/requestApproval", () =>
      Promise.resolve(this.#approvalDecision()),
    );
    peer.onRequest("item/permissions/requestApproval", () =>
      Promise.resolve({ permissions: {}, scope: "turn" }),
    );
    peer.onRequest("item/tool/requestUserInput", () => Promise.resolve({ answers: {} }));
    peer.onRequest("mcpServer/elicitation/request", () =>
      Promise.resolve({ action: "decline", content: null, _meta: null }),
    );
    await peer.request("initialize", {
      clientInfo: {
        name: "dsh-agentport",
        title: "AgentPort",
        version: "0.1.0",
      },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    peer.notify("initialized");
    return { peer, process: managed };
  }

  #approvalDecision(): { decision: "accept" | "decline" } {
    return { decision: this.#permission === "allow" ? "accept" : "decline" };
  }

  #onNotification(method: string, params: unknown): void {
    if (!isObject(params)) return;
    const threadId = readString(params, "threadId");
    if (threadId === undefined) return;
    const sink = this.#sinks.get(threadId);
    if (method === "turn/started") {
      const turn = isObject(params.turn) ? params.turn : undefined;
      if (sink !== undefined && turn !== undefined) {
        sink.turnId = readString(turn, "id") ?? sink.turnId;
      }
      return;
    }
    if (sink === undefined) return;
    switch (method) {
      case "item/agentMessage/delta": {
        const delta = readString(params, "delta");
        const itemId = readString(params, "itemId");
        if (itemId !== undefined) sink.streamed.add(itemId);
        if (delta !== undefined) sink.queue.push({ kind: "text_delta", text: delta });
        return;
      }
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta": {
        const delta = readString(params, "delta");
        if (delta !== undefined) sink.queue.push({ kind: "thinking_delta", text: delta });
        return;
      }
      case "item/commandExecution/outputDelta": {
        const itemId = readString(params, "itemId");
        const delta = readString(params, "delta");
        if (itemId !== undefined && delta !== undefined) {
          sink.queue.push({ kind: "tool_update", id: itemId, output: delta });
        }
        return;
      }
      case "item/started": {
        const item = isObject(params.item) ? params.item : undefined;
        if (item === undefined) return;
        const event = codexToolStart(item);
        if (event !== undefined) sink.queue.push(event);
        return;
      }
      case "item/completed": {
        const item = isObject(params.item) ? params.item : undefined;
        if (item === undefined) return;
        const event = codexToolEnd(item);
        if (event !== undefined) {
          sink.queue.push(event);
          return;
        }
        if (readString(item, "type") === "agentMessage") {
          const itemId = readString(item, "id");
          const text = readString(item, "text");
          if (text !== undefined && (itemId === undefined || !sink.streamed.has(itemId))) {
            sink.queue.push({ kind: "text_delta", text });
          }
        }
        return;
      }
      case "turn/completed": {
        const turn = isObject(params.turn) ? params.turn : undefined;
        const status =
          turn === undefined ? "completed" : (readString(turn, "status") ?? "completed");
        sink.streamed.clear();
        sink.queue.push({ kind: "turn_end", stopReason: status });
        sink.queue.end();
        return;
      }
      default:
        return;
    }
  }
}

function codexPolicy(mode: string | undefined): JsonObject {
  if (mode === "dangerously-bypass-approvals-and-sandbox") {
    return { approvalPolicy: "never", sandbox: "danger-full-access" };
  }
  if (mode === "allow" || mode === "approve-for-me") {
    return {
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandbox: "workspace-write",
    };
  }
  return { approvalPolicy: "never" };
}

interface CodexPromptInput {
  readonly input: JsonObject[];
  cleanup(): Promise<void>;
}

async function codexPromptInput(parts: readonly ResolvedPromptPart[]): Promise<CodexPromptInput> {
  const input: JsonObject[] = [];
  let tempDir: string | undefined;
  for (const part of parts) {
    if (part.type === "text") {
      input.push({ type: "text", text: part.text, text_elements: [] });
      continue;
    }
    tempDir ??= await mkdtemp(join(tmpdir(), "agentport-codex-"));
    const path = join(tempDir, part.name ?? "attachment");
    await writeFile(path, part.type === "image" ? Buffer.from(part.data, "base64") : part.data);
    if (part.type === "image") {
      input.push({ type: "localImage", path });
    } else {
      input.push({
        type: "text",
        text: `[attached file: ${part.name} (${part.bytes} bytes)]\n${path}`,
        text_elements: [],
      });
    }
  }
  if (input.length === 0) {
    input.push({ type: "text", text: "", text_elements: [] });
  }
  return {
    input,
    async cleanup() {
      if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true });
    },
  };
}

/** Longest label the shell row keeps before it truncates. */
const COMMAND_LABEL_LIMIT = 80;

/** A command line another shell wrapper owns, so the label shows what ran inside it. */
const SHELL_WRAPPER = /^\/(?:\S*\/)?(?:zsh|bash|sh|dash)\s+-l?c\s+([\s\S]*)$/;

/**
 * Derive the one-line label a shell row shows for a product command.
 * The host separates a foreground command from a persistent shell by the
 * presence of `description`, so a command projected without one falls back to
 * the generic card; this label therefore always exists for a reported command.
 * It strips the wrapper the product runs commands through and never alters the
 * command itself, which the card still shows verbatim.
 * @param command - product-reported command line.
 * @returns the first line without a shell wrapper or surrounding quotes, truncated.
 */
export function commandLabel(command: string): string {
  const trimmed = command.trim();
  const inner = SHELL_WRAPPER.exec(trimmed)?.[1]?.trim() ?? trimmed;
  const unquoted = /^(['"])([\s\S]*)\1$/.exec(inner)?.[2] ?? inner;
  const firstLine = unquoted.split(/\r?\n/, 1)[0] ?? "";
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  return collapsed.length > COMMAND_LABEL_LIMIT
    ? `${collapsed.slice(0, COMMAND_LABEL_LIMIT - 1)}…`
    : collapsed;
}

/**
 * Project one app-server item into the external tool-start event.
 * A `commandExecution` names no Tool of its own, so it is announced as the
 * host's `bash` Tool with the command line as its input: the transcript then
 * renders a shell card instead of a Tool whose name is the whole command, and
 * the product's workdir travels where the shell card reads it.
 * @param item - app-server thread item.
 * @returns the tool-start event, or undefined for item kinds without one.
 */
export function codexToolStart(item: JsonObject): ExternalEvent | undefined {
  const id = readString(item, "id");
  if (id === undefined) return undefined;
  switch (readString(item, "type")) {
    case "commandExecution": {
      const command = readString(item, "command");
      return {
        kind: "tool_start",
        id,
        name: "bash",
        input: {
          command,
          description: command === undefined ? undefined : commandLabel(command),
          workdir: readString(item, "cwd"),
        },
      };
    }
    case "fileChange":
      return { kind: "tool_start", id, name: "fileChange", input: item.changes };
    case "mcpToolCall":
      return {
        kind: "tool_start",
        id,
        name: `${readString(item, "server") ?? "mcp"}.${readString(item, "tool") ?? "tool"}`,
        input: item.arguments,
      };
    case "dynamicToolCall":
      return {
        kind: "tool_start",
        id,
        name: readString(item, "tool") ?? "dynamicToolCall",
        input: item.arguments,
      };
    default:
      return undefined;
  }
}

/**
 * Project one completed app-server item into the external tool-end event.
 * @param item - app-server thread item.
 * @returns the tool-end event, or undefined for item kinds that carry no result.
 */
export function codexToolEnd(item: JsonObject): ExternalEvent | undefined {
  const id = readString(item, "id");
  if (id === undefined) return undefined;
  const type = readString(item, "type");
  if (type === "commandExecution") {
    const status = readString(item, "status") ?? "completed";
    const output =
      readString(item, "aggregatedOutput") ??
      JSON.stringify({
        exitCode: item.exitCode,
        status,
      });
    return {
      kind: "tool_end",
      id,
      output,
      isError: status === "failed" || status === "declined",
    };
  }
  if (type === "fileChange") {
    const status = readString(item, "status") ?? "completed";
    return {
      kind: "tool_end",
      id,
      output: JSON.stringify(item.changes ?? []),
      isError: status === "failed" || status === "declined",
    };
  }
  if (type === "mcpToolCall") {
    const status = readString(item, "status") ?? "completed";
    return {
      kind: "tool_end",
      id,
      output: JSON.stringify(item.result ?? item.error ?? {}),
      isError: status === "failed",
    };
  }
  return undefined;
}

function codexDeveloperInstructions(options: ProviderRuntimeOptions): string | undefined {
  const text = options.appendSystemPrompt;
  return text === undefined || text.trim() === "" ? undefined : text;
}

function readThreadId(value: unknown): string {
  const thread = isObject(value) && isObject(value.thread) ? value.thread : undefined;
  const id = thread === undefined ? undefined : readString(thread, "id");
  if (id === undefined) throw new Error("agentport/codex: app-server returned no thread id");
  return id;
}

function readTurnId(value: unknown): string | undefined {
  const turn = isObject(value) && isObject(value.turn) ? value.turn : undefined;
  return turn === undefined ? undefined : readString(turn, "id");
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: JsonObject, key: string): string | undefined {
  const field = value[key];
  return typeof field === "string" ? field : undefined;
}

function readPermission(value: string | undefined): "allow" | "reject" {
  return value === "allow" ? "allow" : "reject";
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
