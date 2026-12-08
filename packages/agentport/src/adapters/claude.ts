import type { Context } from "@deepseek-ai/cordis";
import type { SubprocessHandle } from "@deepseek-ai/dsh-subprocess";
import { scrubbedParentEnv } from "@deepseek-ai/dsh-subprocess";
import { randomUUID } from "node:crypto";
import { access, constants, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import {
  query,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { resolvePromptParts, stagedAttachmentPath } from "../attachments.ts";
import { claudeSpawnSpec, ManagedClaudeCodeProcess } from "../claude-process.ts";
import type {
  ExternalAdapter,
  ResolvedPromptPart,
  ExternalEvent,
  ExternalSession,
  ProviderRuntimeOptions,
} from "../types.ts";

interface LiveClaude {
  readonly session: ExternalSession;
  realSessionId?: string;
  abort?: AbortController;
  query?: Query;
  child?: SubprocessHandle;
}

type JsonObject = Record<string, unknown>;

/**
 * Claude Code adapter over the official Agent SDK. The SDK owns the real CLI
 * process; one query per turn reattaches the persisted Claude session.
 */
export class ClaudeAdapter implements ExternalAdapter {
  readonly id = "claude";
  readonly label = "Claude Code";
  readonly supportsModel = true;
  readonly #ctx: Context;
  readonly #live = new Map<string, LiveClaude>();

  constructor(ctx: Context) {
    this.#ctx = ctx;
  }

  async available(options: ProviderRuntimeOptions): Promise<boolean> {
    return await executableExists(options.command);
  }

  async start(options: ProviderRuntimeOptions, cwd: string): Promise<ExternalSession> {
    this.#warnUnattendedPermission(options);
    const session: ExternalSession = { remoteId: randomUUID(), cwd };
    this.#live.set(session.remoteId, { session });
    return session;
  }

  async resume(
    options: ProviderRuntimeOptions,
    remoteId: string,
    cwd: string,
  ): Promise<ExternalSession> {
    this.#warnUnattendedPermission(options);
    const session: ExternalSession = { remoteId, cwd };
    this.#live.set(remoteId, { session, realSessionId: remoteId });
    return session;
  }

  #warnUnattendedPermission(options: ProviderRuntimeOptions): void {
    if (claudePermission(options.permissionMode) !== "dontAsk") return;
    this.#ctx.logger?.warn(
      "agentport/claude: permissionMode dontAsk denies Bash; set providers.claude.permissionMode to auto or bypassPermissions",
    );
  }

  async *prompt(
    session: ExternalSession,
    content: readonly ContentBlock[],
    signal: AbortSignal,
    options: ProviderRuntimeOptions,
  ): AsyncIterable<ExternalEvent> {
    const live = this.#live.get(session.remoteId);
    if (live === undefined) {
      throw new Error(`agentport/claude: session "${session.remoteId}" is not live`);
    }
    if (signal.aborted) return;
    const promptInput = await claudePromptInput(
      await resolvePromptParts(this.#ctx, content, signal),
    );
    const abort = new AbortController();
    const onAbort = (): void => {
      abort.abort(signal.reason);
      void live.query?.interrupt().catch(() => undefined);
    };
    let running: Query | undefined;
    let listenerAttached = false;
    try {
      if (signal.aborted || this.#live.get(session.remoteId) !== live) return;
      signal.addEventListener("abort", onAbort, { once: true });
      listenerAttached = true;
      if (signal.aborted) {
        onAbort();
        return;
      }
      const bypass = claudePermission(options.permissionMode) === "bypassPermissions";
      const systemPrompt = claudeSystemPrompt(options);
      const queryOptions: Options = {
        cwd: session.cwd,
        abortController: abort,
        env: { ...scrubbedParentEnv(), ...options.env },
        persistSession: true,
        permissionMode: claudePermission(options.permissionMode),
        disallowedTools:
          claudePermission(options.permissionMode) === "plan"
            ? ["AskUserQuestion", "ExitPlanMode"]
            : ["AskUserQuestion"],
        includePartialMessages: false,
        supportedDialogKinds: ["refusal_fallback_prompt"],
        onElicitation: () => Promise.resolve({ action: "decline" as const }),
        onUserDialog: () => Promise.resolve({ behavior: "cancelled" as const }),
        ...(bypass
          ? { allowDangerouslySkipPermissions: true }
          : {
              canUseTool: () =>
                Promise.resolve({
                  behavior: "deny" as const,
                  message: "AgentPort's unattended Claude child cannot request human approval.",
                }),
            }),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(systemPrompt === undefined ? {} : { systemPrompt }),
        ...(options.reasoningEffort === undefined
          ? {}
          : { effort: options.reasoningEffort as Options["effort"] }),
        ...(live.realSessionId === undefined ? {} : { resume: live.realSessionId }),
        spawnClaudeCodeProcess: (spawnOptions) => {
          const child = this.#ctx.subprocess.spawn(
            claudeSpawnSpec(spawnOptions, options.disposeGraceMs ?? 3_000),
          );
          live.child = child;
          return new ManagedClaudeCodeProcess(child);
        },
      };
      running = query({ prompt: promptInput.prompt, options: queryOptions });
      live.query = running;
      live.abort = abort;
      if (signal.aborted) {
        onAbort();
      }
      for await (const message of running) {
        const previous = session.remoteId;
        const events = mapClaudeMessage(message, live);
        if (session.remoteId !== previous) {
          this.#live.delete(previous);
          this.#live.set(session.remoteId, live);
        }
        // Yield every mapped event immediately so BridgeAgent.liveProgress()
        // observes live `llm-stream` / `tool:<name>` phases while the turn runs.
        for (const event of events) {
          yield event;
        }
      }
    } finally {
      if (listenerAttached) signal.removeEventListener("abort", onAbort);
      if (running !== undefined) {
        try {
          running.close();
        } catch {
          // the SDK may already have closed its transport
        }
      }
      if (live.query === running) live.query = undefined;
      if (live.abort === abort) live.abort = undefined;
      const child = live.child;
      live.child = undefined;
      if (child !== undefined) {
        child.terminate();
        await child.waitForExit().catch(() => undefined);
      }
      await promptInput.cleanup();
    }
  }

  async cancel(session: ExternalSession): Promise<void> {
    const live = this.#live.get(session.remoteId);
    await live?.query?.interrupt().catch(() => undefined);
  }

  async dispose(session: ExternalSession): Promise<void> {
    const live = this.#live.get(session.remoteId);
    if (live === undefined) return;
    this.#live.delete(session.remoteId);
    live.abort?.abort();
    try {
      live.query?.close();
    } catch {
      // the query may already be closed
    }
    await live.query?.interrupt().catch(() => undefined);
    const child = live.child;
    live.child = undefined;
    if (child !== undefined) {
      child.terminate();
      await child.waitForExit().catch(() => undefined);
    }
  }
}

interface ClaudePromptInput {
  readonly prompt: string | AsyncIterable<SDKUserMessage>;
  cleanup(): Promise<void>;
}

async function claudePromptInput(parts: readonly ResolvedPromptPart[]): Promise<ClaudePromptInput> {
  if (parts.every((part) => part.type === "text")) {
    const text = parts.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    if (text.trim().length === 0) {
      throw new Error("agentport/claude: a prompt must contain text");
    }
    return { prompt: text, cleanup: async () => undefined };
  }
  type PromptBlock =
    | { type: "text"; text: string }
    | { type: "image"; source: { type: "base64"; media_type: string; data: string } };
  const blocks: PromptBlock[] = [];
  let tempDir: string | undefined;
  try {
    let stagedIndex = 0;
    for (const part of parts) {
      if (part.type === "text") {
        blocks.push({ type: "text", text: part.text });
      } else if (part.type === "image") {
        // The pinned SDK narrows this union to text; it still accepts image
        // blocks at runtime and the CLI is given them below.
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: part.mediaType, data: part.data },
        });
      } else {
        tempDir ??= await mkdtemp(join(tmpdir(), "agentport-claude-"));
        const path = stagedAttachmentPath(tempDir, stagedIndex++, part.name);
        await writeFile(path, part.data);
        blocks.push({
          type: "text",
          text: `[attached file: ${part.name} (${part.bytes} bytes)]\n${path}`,
        });
      }
    }
  } catch (error) {
    if (tempDir !== undefined)
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  const message: SDKUserMessage = {
    type: "user",
    message: { role: "user", content: blocks as SDKUserMessage["message"]["content"] },
    parent_tool_use_id: null,
  };
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    yield message;
  }
  return {
    prompt: prompt(),
    async cleanup() {
      if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true });
    },
  };
}

function claudeSystemPrompt(options: ProviderRuntimeOptions): Options["systemPrompt"] | undefined {
  const appended = options.appendSystemPrompt;
  if (appended === undefined || appended.trim() === "") return undefined;
  return { type: "preset", preset: "claude_code", append: appended };
}

function claudePermission(mode: string | undefined): Options["permissionMode"] {
  if (mode === "dangerously-bypass-approvals-and-sandbox") return "bypassPermissions";
  if (
    mode === "dontAsk" ||
    mode === "acceptEdits" ||
    mode === "auto" ||
    mode === "plan" ||
    mode === "bypassPermissions"
  ) {
    return mode;
  }
  if (mode === "allow" || mode === "approve-for-me") return "acceptEdits";
  return "dontAsk";
}

/**
 * Map one Claude Agent SDK message into normalized AgentPort events.
 * Exported for unit testing live phase and error parity.
 */
export function mapClaudeMessage(message: SDKMessage, live: LiveClaude): ExternalEvent[] {
  const events: ExternalEvent[] = [];
  if (message.type === "system" && message.subtype === "init") {
    const sessionId = readString(message, "session_id");
    if (sessionId !== undefined) {
      live.realSessionId = sessionId;
      live.session.remoteId = sessionId;
    }
    return events;
  }
  if (message.type === "assistant") {
    const body = isObject(message.message) ? message.message : undefined;
    const content = body !== undefined && Array.isArray(body.content) ? body.content : [];
    for (const block of content) {
      if (!isObject(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        events.push({ kind: "text_delta", text: block.text });
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        events.push({ kind: "thinking_delta", text: block.thinking });
      } else if (
        block.type === "tool_use" &&
        typeof block.id === "string" &&
        typeof block.name === "string"
      ) {
        events.push({
          kind: "tool_start",
          id: block.id,
          name: block.name,
          input: block.input,
        });
      }
    }
    return events;
  }
  if (message.type === "user") {
    const body = isObject(message.message) ? message.message : undefined;
    const content = body !== undefined && Array.isArray(body.content) ? body.content : [];
    for (const block of content) {
      if (!isObject(block) || block.type !== "tool_result") continue;
      const id = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
      if (id === undefined) continue;
      events.push({
        kind: "tool_end",
        id,
        output: toolResultText(block.content),
        isError: block.is_error === true,
      });
    }
    return events;
  }
  if (message.type === "result") {
    const usage = isObject(message.usage) ? message.usage : undefined;
    if (usage !== undefined) {
      events.push({
        kind: "usage",
        inputTokens: numberField(usage, "input_tokens"),
        outputTokens: numberField(usage, "output_tokens"),
        cacheReadTokens: numberField(usage, "cache_read_input_tokens"),
        cacheWriteTokens: numberField(usage, "cache_creation_input_tokens"),
      });
    }
    const errorMessage = message.is_error ? claudeResultError(message) : undefined;
    events.push({
      kind: "turn_end",
      stopReason: message.is_error ? "error" : "completed",
      ...(errorMessage === undefined ? {} : { error: { message: errorMessage } }),
    });
  }
  return events;
}

function claudeResultError(message: unknown): string {
  if (!isObject(message)) return "Claude turn failed";
  const errors = Array.isArray(message.errors)
    ? message.errors.filter(
        (entry: unknown): entry is string => typeof entry === "string" && entry !== "",
      )
    : [];
  if (errors.length > 0) return errors.join("; ");
  const result = readString(message, "result");
  if (result !== undefined && result.trim() !== "") return result.trim();
  const subtype = readString(message, "subtype");
  return subtype !== undefined ? `Claude turn failed (${subtype})` : "Claude turn failed";
}

function toolResultText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .flatMap((block) => {
        if (!isObject(block)) return [];
        return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
      })
      .join("\n");
  }
  return JSON.stringify(value ?? "");
}

function numberField(value: JsonObject, key: string): number {
  const field = value[key];
  return typeof field === "number" && Number.isFinite(field) ? field : 0;
}

function readString(value: unknown, key: string): string | undefined {
  if (!isObject(value)) return undefined;
  const field = value[key];
  return typeof field === "string" ? field : undefined;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
