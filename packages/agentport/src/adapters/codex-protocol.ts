/**
 * Codex app-server JSON-RPC protocol types, request/approval handlers,
 * notification translation, prompt staging, and tool-card mapping helpers.
 * @module agentport/adapters/codex-protocol
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubprocessOutcome } from "@deepseek-ai/dsh-subprocess";
import { stagedAttachmentPath } from "../attachments.ts";
import { AgentPortError, isAgentPortError } from "../error.ts";
import { EventQueue } from "../event-queue.ts";
import type { JsonRpcPeer } from "../json-rpc.ts";
import type { ManagedProcess } from "../process.ts";
import type {
  AgentPortTurnError,
  ExternalEvent,
  ProviderRuntimeOptions,
  ResolvedPromptPart,
} from "../types.ts";
import { isObject, readString } from "./shared.ts";

export type JsonObject = Record<string, unknown>;

export interface CodexUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface CodexSink {
  readonly queue: EventQueue;
  readonly streamed: Set<string>;
  turnId?: string;
  closed: boolean;
  /** This adapter is ending the turn itself, so a late turn id still interrupts it. */
  cancelRequested: boolean;
  acknowledged: boolean;
  interruptSent?: string;
  idleTimer?: NodeJS.Timeout;
  /** Latest counts from a `thread/tokenUsage/updated` notification, if any. */
  reportedUsage?: CodexUsage;
}

export interface CodexPromptInput {
  readonly input: JsonObject[];
  cleanup(): Promise<void>;
}

export interface CodexDynamicToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
}

export interface CodexDynamicToolCall {
  readonly threadId?: string;
  readonly turnId?: string;
  readonly callId?: string;
  readonly tool: string;
  readonly arguments: unknown;
}

export type CodexDynamicToolContentItem =
  | { readonly type: "inputText"; readonly text: string }
  | { readonly type: "inputImage"; readonly imageUrl: string };

export interface CodexDynamicToolResult {
  readonly contentItems: readonly CodexDynamicToolContentItem[];
  readonly success: boolean;
}

export type CodexDynamicToolHandler = (
  call: CodexDynamicToolCall,
) => Promise<CodexDynamicToolResult> | CodexDynamicToolResult;

export interface CodexAdapterOptions {
  /** Dynamic tools advertised on `thread/start` when dynamic tools are active. */
  readonly dynamicTools?: readonly CodexDynamicToolSpec[];
  /** Callback invoked when Codex sends a server-initiated `item/tool/call` request. */
  readonly onToolCall?: CodexDynamicToolHandler;
}

export interface CodexNotificationCallbacks {
  readonly onWarn: (message: string) => void;
  readonly onTurnFailed: (
    status: "failed" | "interrupted",
    value: unknown,
    stage: string,
    extra?: Readonly<Record<string, unknown>>,
  ) => void;
  readonly onTurnCompleted: () => void;
}

/** JSON-RPC `initialize` request parameters sent to Codex app-server. */
export const CODEX_INITIALIZE_PARAMS = {
  clientInfo: {
    name: "dsh-agentport",
    title: "AgentPort",
    version: "0.1.0",
  },
  capabilities: { experimentalApi: false, requestAttestation: false },
} as const;

/** Build JSON-RPC `initialize` parameters, opting into `experimentalApi` when dynamic tools are enabled. */
export function buildCodexInitializeParams(experimentalApi = false): JsonObject {
  return {
    clientInfo: CODEX_INITIALIZE_PARAMS.clientInfo,
    capabilities: { experimentalApi, requestAttestation: false },
  };
}

/** Create a fresh active-turn sink for a Codex prompt. */
export function createCodexSink(): CodexSink {
  return {
    queue: new EventQueue(),
    streamed: new Set(),
    closed: false,
    cancelRequested: false,
    acknowledged: false,
  };
}

/** Build the error returned when spawning the Codex app-server fails. */
export function buildCodexSpawnError(
  adapterId: string,
  argv: readonly string[],
  cwd: string,
  error: unknown,
): AgentPortError {
  return new AgentPortError(
    "AGENTPORT_PROTOCOL_ERROR",
    `agentport/codex: failed to spawn app-server: ${
      error instanceof Error ? error.message : String(error)
    }`,
    {
      stage: "spawn",
      adapter: adapterId,
      details: { command: argv.join(" "), cwd },
      cause: error,
    },
  );
}

/** Build the error returned when a Codex turn exceeds its inactivity timeout. */
export function buildCodexIdleError(
  adapterId: string,
  threadId: string,
  turnId: string | undefined,
  idleTimeoutMs: number,
): AgentPortError {
  return new AgentPortError(
    "AGENTPORT_TURN_ABORTED",
    `agentport/codex: turn idle for ${idleTimeoutMs}ms`,
    {
      stage: "turn/idle",
      adapter: adapterId,
      details: {
        threadId,
        ...(turnId === undefined ? {} : { turnId }),
        idleTimeoutMs,
      },
    },
  );
}

/** Longest label the shell row keeps before it truncates. */
const COMMAND_LABEL_LIMIT = 80;

/** A command line another shell wrapper owns, so the label shows what ran inside it. */
const SHELL_WRAPPER = /^\/(?:\S*\/)?(?:zsh|bash|sh|dash)\s+-l?c\s+([\s\S]*)$/;

/**
 * Register all server-initiated Codex app-server JSON-RPC request handlers
 * (v2 per-item approvals, legacy v1 approvals, user-input/elicitation declines,
 * and dynamic tool dispatch/declines).
 */
export function registerCodexRequestHandlers(
  peer: JsonRpcPeer,
  decisionFor: (params: unknown) => { decision: "accept" | "decline" },
  onToolCall?: CodexDynamicToolHandler,
): void {
  peer.onRequest("item/commandExecution/requestApproval", (_method, params) =>
    Promise.resolve(decisionFor(params)),
  );
  peer.onRequest("item/fileChange/requestApproval", (_method, params) =>
    Promise.resolve(decisionFor(params)),
  );
  peer.onRequest("item/permissions/requestApproval", (_method, params) => {
    const decision = decisionFor(params).decision;
    const requested = isObject(params) && isObject(params.permissions) ? params.permissions : {};
    return Promise.resolve({
      permissions: decision === "accept" ? requested : {},
      scope: "turn",
    });
  });
  peer.onRequest("item/tool/requestUserInput", () => Promise.resolve({ answers: {} }));
  peer.onRequest("mcpServer/elicitation/request", () =>
    Promise.resolve({ action: "decline", content: null, _meta: null }),
  );
  // A dynamic tool is one the product expects its client to execute. Dispatch
  // to the registered callback when configured; otherwise answer with a clear
  // structured failure rather than `-32601` (protocol fault).
  peer.onRequest("item/tool/call", async (_method, params) => {
    const raw = isObject(params) ? params : undefined;
    const tool = raw === undefined ? undefined : readString(raw, "tool");
    if (onToolCall === undefined) {
      return {
        contentItems: [
          {
            type: "inputText",
            text:
              tool === undefined
                ? "Dynamic tools are not available: no dynamic tool handler is registered on this AgentPort session."
                : `Dynamic tool "${tool}" is not available: no dynamic tool handler is registered on this AgentPort session.`,
          },
        ],
        success: false,
      };
    }
    if (tool === undefined || tool.trim() === "") {
      return {
        contentItems: [
          {
            type: "inputText",
            text: "Invalid dynamic tool call: missing tool name.",
          },
        ],
        success: false,
      };
    }
    const threadId = raw === undefined ? undefined : readString(raw, "threadId");
    const turnId = raw === undefined ? undefined : readString(raw, "turnId");
    const callId = raw === undefined ? undefined : readString(raw, "callId");
    const call: CodexDynamicToolCall = {
      ...(threadId === undefined ? {} : { threadId }),
      ...(turnId === undefined ? {} : { turnId }),
      ...(callId === undefined ? {} : { callId }),
      tool,
      arguments: raw?.arguments,
    };
    try {
      return await onToolCall(call);
    } catch (error: unknown) {
      return {
        contentItems: [
          {
            type: "inputText",
            text: `Dynamic tool "${tool}" failed: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        success: false,
      };
    }
  });
  // Older app-servers ask for approval through the v1 methods instead of the
  // per-item ones above. Their decision vocabulary is the v1 `ReviewDecision`
  // (`approved` / `denied`), not the v2 `accept` / `decline`, so the answer is
  // translated rather than reused. Answering both keeps a version skew from
  // turning a permission prompt into a protocol error.
  const legacyApproval = (params: unknown): { decision: "approved" | "denied" } => ({
    decision: decisionFor(params).decision === "accept" ? "approved" : "denied",
  });
  peer.onRequest("execCommandApproval", (_method, params) =>
    Promise.resolve(legacyApproval(params)),
  );
  peer.onRequest("applyPatchApproval", (_method, params) =>
    Promise.resolve(legacyApproval(params)),
  );
}

function extractReasoningText(item: JsonObject): string {
  const summary = Array.isArray(item.summary)
    ? item.summary
        .map((part) => (isObject(part) ? readString(part, "text") : undefined))
        .filter((part): part is string => part !== undefined)
        .join("")
    : "";
  const content = Array.isArray(item.content)
    ? item.content
        .map((part) => (isObject(part) ? readString(part, "text") : undefined))
        .filter((part): part is string => part !== undefined)
        .join("")
    : "";
  return `${summary}${content}`;
}

function handleCompletedItem(item: JsonObject, sink: CodexSink): void {
  const event = codexToolEnd(item);
  if (event !== undefined) {
    sink.queue.push(event);
    return;
  }
  const type = readString(item, "type");
  if (type === "agentMessage") {
    const itemId = readString(item, "id");
    const text = readString(item, "text");
    if (text !== undefined && (itemId === undefined || !sink.streamed.has(itemId))) {
      sink.queue.push({ kind: "text_delta", text });
    }
    return;
  }
  if (type === "reasoning") {
    // Reasoning arrives as deltas only when the product streams it. When
    // it does not, the completed item is the sole copy — dropping it
    // leaves the child's thinking invisible in the session.
    const itemId = readString(item, "id");
    if (itemId !== undefined && sink.streamed.has(itemId)) return;
    const text = extractReasoningText(item);
    if (text !== "") sink.queue.push({ kind: "thinking_delta", text });
  }
}

function handleTurnCompleted(
  params: JsonObject,
  sink: CodexSink,
  callbacks: CodexNotificationCallbacks,
): void {
  const turn = isObject(params.turn) ? params.turn : undefined;
  // Codex reports the turn's token counts on the same payload that ends
  // it. Without this the child's session records no usage at all, and
  // every codex-backed subagent shows "0 tok" in the list — a number that
  // reads as "it did nothing" rather than "nobody measured".
  const usage = readUsage(turn?.usage ?? params.usage) ?? sink.reportedUsage;
  if (usage !== undefined) sink.queue.push({ kind: "usage", ...usage });
  const status = turn === undefined ? "completed" : (readString(turn, "status") ?? "completed");
  const turnError = turn === undefined ? undefined : turn.error;
  if (turn !== undefined) sink.turnId = readString(turn, "id") ?? sink.turnId;
  const failed =
    status === "failed" ||
    status === "interrupted" ||
    (turnError !== undefined && turnError !== null);
  if (failed) {
    callbacks.onTurnFailed(
      status === "interrupted" ? "interrupted" : "failed",
      turnError ?? params,
      "turn/completed",
    );
    return;
  }
  sink.streamed.clear();
  sink.queue.push({ kind: "turn_end", stopReason: status });
  callbacks.onTurnCompleted();
}

/**
 * Translate one active-turn Codex JSON-RPC notification into normalized
 * {@link ExternalEvent}s and terminal callbacks on `sink`.
 */
export function handleCodexNotification(
  method: string,
  params: JsonObject,
  sink: CodexSink,
  callbacks: CodexNotificationCallbacks,
): void {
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
      const itemId = readString(params, "itemId");
      // Marking the item streamed is what stops `item/completed` from adding
      // the same reasoning a second time.
      if (itemId !== undefined) sink.streamed.add(itemId);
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
      if (item !== undefined) handleCompletedItem(item, sink);
      return;
    }
    // Diagnostics the product reports about the run itself. They cannot be
    // written into the child session — the event surface has no notice kind —
    // but dropping them silently is how a child ends up "fine" in the UI while
    // the product rerouted its model or refused a config key. The host log is
    // the honest place for them.
    case "model/rerouted": {
      callbacks.onWarn(
        `agentport/codex: model rerouted from ${readString(params, "fromModel") ?? "?"} to ${readString(params, "toModel") ?? "?"} (${readString(params, "reason") ?? "no reason given"}); the child session still records the model it started with`,
      );
      return;
    }
    case "warning":
    case "configWarning":
    case "deprecationNotice": {
      const message =
        readString(params, "message") ?? readString(params, "text") ?? JSON.stringify(params);
      callbacks.onWarn(`agentport/codex: ${method}: ${message}`);
      sink.queue.push({ kind: "status_note", message: `${method}: ${message}`, level: "warn" });
      return;
    }
    case "account/rateLimits/updated": {
      const summary = JSON.stringify(params.rateLimits ?? params);
      callbacks.onWarn(`agentport/codex: rate limits updated: ${summary}`);
      sink.queue.push({
        kind: "status_note",
        message: `rate limits updated: ${summary.slice(0, 200)}`,
        level: "warn",
      });
      return;
    }
    case "error": {
      // A retry announcement is turn activity, not a failure: Codex emits
      // `Reconnecting... n/10` with `willRetry: true` and settles the turn
      // later. Only `willRetry: false` is terminal; a notification without
      // the flag is not enough to close a live turn.
      if (params.willRetry !== false) {
        const retryMsg =
          (isObject(params.error) ? readString(params.error, "message") : undefined) ??
          readString(params, "message") ??
          "reconnecting";
        sink.queue.push({ kind: "status_note", message: retryMsg, level: "warn" });
        return;
      }
      sink.turnId = readString(params, "turnId") ?? sink.turnId;
      const error = isObject(params.error) ? params.error : params;
      callbacks.onTurnFailed("failed", error, "error", { willRetry: false });
      return;
    }
    case "thread/tokenUsage/updated": {
      // Newer app-servers report counts as they change instead of only at the
      // end of a turn. Keep the last one; `turn/completed` still wins when it
      // carries its own, so a turn is never counted twice.
      const reported = readUsage(params.tokenUsage ?? params.usage);
      if (reported !== undefined) sink.reportedUsage = reported;
      return;
    }
    case "turn/completed": {
      handleTurnCompleted(params, sink, callbacks);
      return;
    }
    default:
      return;
  }
}

/** Build the normalized terminal failure payload and corresponding {@link AgentPortError}. */
export function buildTurnFailureError(
  adapterId: string,
  status: "failed" | "interrupted",
  value: unknown,
  stage: string,
  turnId: string | undefined,
  extra: Readonly<Record<string, unknown>> = {},
): { readonly failure: AgentPortTurnError; readonly error: AgentPortError } {
  const failure = readTurnFailure(value, status);
  const code = status === "interrupted" ? "AGENTPORT_TURN_ABORTED" : "AGENTPORT_TURN_FAILED";
  const details: Record<string, unknown> = {
    status,
    message: failure.message,
    ...(failure.codexErrorInfo === undefined ? {} : { codexErrorInfo: failure.codexErrorInfo }),
    ...(failure.additionalDetails === undefined
      ? {}
      : { additionalDetails: failure.additionalDetails }),
    ...(failure.willRetry === undefined ? {} : { willRetry: failure.willRetry }),
    ...(failure.httpStatusCode === undefined ? {} : { httpStatusCode: failure.httpStatusCode }),
    ...extra,
    ...(turnId === undefined ? {} : { turnId }),
  };
  return {
    failure,
    error: new AgentPortError(code, failure.message, { stage, adapter: adapterId, details }),
  };
}

/** Project a Codex turn failure into the normalized terminal error surface. */
export function readTurnFailure(
  value: unknown,
  status: "failed" | "interrupted",
): AgentPortTurnError {
  const source = isObject(value) ? value : undefined;
  const codexErrorInfo = source?.codexErrorInfo;
  const httpStatusCode =
    readHttpStatusCode(codexErrorInfo) ??
    (source === undefined ? undefined : readNumber(source, "httpStatusCode"));
  const message =
    (source === undefined ? undefined : readString(source, "message")) ??
    `agentport/codex: turn ${status}`;
  const additionalDetails =
    source === undefined ? undefined : readString(source, "additionalDetails");
  const willRetry = source?.willRetry;
  return {
    message,
    ...(codexErrorInfo === undefined ? {} : { codexErrorInfo }),
    ...(additionalDetails === undefined ? {} : { additionalDetails }),
    ...(typeof willRetry === "boolean" ? { willRetry } : {}),
    ...(httpStatusCode === undefined ? {} : { httpStatusCode }),
  };
}

export function readHttpStatusCode(value: unknown, depth = 0): number | undefined {
  if (depth > 3 || !isObject(value)) return undefined;
  for (const key of ["httpStatusCode", "http_status_code", "statusCode"]) {
    const status = readNumber(value, key);
    if (status !== undefined) return status;
  }
  for (const nested of Object.values(value)) {
    const status = readHttpStatusCode(nested, depth + 1);
    if (status !== undefined) return status;
  }
  return undefined;
}

export function readIdleTimeout(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  return value < 0 ? fallback : value;
}

export function codexPolicy(mode: string | undefined): JsonObject {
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

/** Stage resolved prompt parts into Codex `turn/start` input entries and temp-file cleanup. */
export async function codexPromptInput(
  parts: readonly ResolvedPromptPart[],
): Promise<CodexPromptInput> {
  const input: JsonObject[] = [];
  let tempDir: string | undefined;
  try {
    let stagedIndex = 0;
    for (const part of parts) {
      if (part.type === "text") {
        input.push({ type: "text", text: part.text, text_elements: [] });
        continue;
      }
      tempDir ??= await mkdtemp(join(tmpdir(), "agentport-codex-"));
      const path = stagedAttachmentPath(tempDir, stagedIndex++, part.name);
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
  } catch (error) {
    if (tempDir !== undefined)
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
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
  if (type === "dynamicToolCall") {
    // A dynamic tool call starts in `codexToolStart`; without this branch it
    // never ends, and the session closes it as a synthetic error at turn end —
    // reporting a tool that succeeded as failed.
    const status = readString(item, "status") ?? "completed";
    const contentItemsText = Array.isArray(item.contentItems)
      ? item.contentItems
          .map((entry) => (isObject(entry) ? readString(entry, "text") : undefined))
          .filter((entry): entry is string => entry !== undefined)
          .join("\n")
      : undefined;
    const output =
      typeof item.output === "string"
        ? item.output
        : contentItemsText !== undefined && contentItemsText !== ""
          ? contentItemsText
          : JSON.stringify(item.result ?? item.error ?? {});
    return {
      kind: "tool_end",
      id,
      output,
      isError: status === "failed" || item.success === false,
    };
  }
  return undefined;
}

export function codexDeveloperInstructions(options: ProviderRuntimeOptions): string | undefined {
  const text = options.appendSystemPrompt;
  return text === undefined || text.trim() === "" ? undefined : text;
}

/** Build shared JSON-RPC parameters for `thread/start` and `thread/resume`. */
export function buildCodexThreadParams(
  options: ProviderRuntimeOptions,
  cwd: string,
  threadId?: string,
  dynamicTools?: readonly CodexDynamicToolSpec[],
): JsonObject {
  const developerInstructions = codexDeveloperInstructions(options);
  return {
    ...(threadId === undefined ? { ephemeral: false } : { threadId }),
    cwd,
    ...codexPolicy(options.permissionMode),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
    ...(developerInstructions === undefined ? {} : { developerInstructions }),
    ...(threadId === undefined && dynamicTools !== undefined && dynamicTools.length > 0
      ? { dynamicTools }
      : {}),
  };
}

/**
 * Attach the facts that make a startup or turn-start failure actionable:
 * which adapter and request failed, the command and cwd, and stderr diagnosis.
 */
export async function enrichCodexError(
  adapterId: string,
  error: unknown,
  stage: string,
  command: readonly string[],
  cwd: string,
  managed: ManagedProcess,
  extra: Readonly<Record<string, unknown>> = {},
  capturedStderr?: string,
): Promise<AgentPortError> {
  const stderrTail = capturedStderr ?? (await managed.stderrTail().catch(() => ""));
  const base = isAgentPortError(error)
    ? error
    : new AgentPortError(
        "AGENTPORT_PROTOCOL_ERROR",
        error instanceof Error ? error.message : String(error),
        { stage, adapter: adapterId, cause: error },
      );
  const commandLine = command.join(" ");
  const details: Record<string, unknown> = {
    ...base.details,
    ...extra,
    command: commandLine,
    cwd,
    ...(stderrTail === "" ? {} : { stderrTail }),
  };
  const context = ` [adapter=${adapterId} cwd=${cwd} command=${commandLine}]`;
  const cause = base.cause ?? (base === error ? undefined : error);
  const startupStage =
    stage === "initialize" || stage === "thread/start" || stage === "thread/resume";
  const code =
    base.code === "AGENTPORT_REQUEST_TIMEOUT" && startupStage
      ? "AGENTPORT_STARTUP_TIMEOUT"
      : base.code;
  return new AgentPortError(code, `${base.message}${context}`, {
    stage: base.stage ?? stage,
    adapter: adapterId,
    details,
    ...(cause === undefined ? {} : { cause }),
  });
}

/** Build a terminal process-exit error with exit status and stderr tail. */
export async function codexProcessExitError(
  adapterId: string,
  managed: ManagedProcess,
  command: readonly string[],
  cwd: string,
  outcome?: SubprocessOutcome,
  cause?: unknown,
): Promise<AgentPortError> {
  const stderrTail = await managed.stderrTail().catch(() => "");
  const exit =
    outcome === undefined
      ? ""
      : ` (code ${outcome.exitCode ?? "null"}, signal ${outcome.signal ?? "null"})`;
  return new AgentPortError("AGENTPORT_PROCESS_EXIT", `agentport/codex: app-server exited${exit}`, {
    stage: "process",
    adapter: adapterId,
    details: {
      command: command.join(" "),
      cwd,
      ...(outcome === undefined ? {} : { exitCode: outcome.exitCode, signal: outcome.signal }),
      ...(stderrTail === "" ? {} : { stderrTail }),
    },
    ...(cause === undefined ? {} : { cause }),
  });
}

export function readThreadId(value: unknown): string {
  const thread = isObject(value) && isObject(value.thread) ? value.thread : undefined;
  const id = thread === undefined ? undefined : readString(thread, "id");
  if (id === undefined) throw new Error("agentport/codex: app-server returned no thread id");
  return id;
}

export function readTurnId(value: unknown): string | undefined {
  const turn = isObject(value) && isObject(value.turn) ? value.turn : undefined;
  return turn === undefined ? undefined : readString(turn, "id");
}

/** The turn a notification belongs to, from its direct or nested turn payload. */
export function turnIdOfNotification(params: JsonObject): string | undefined {
  const direct = readString(params, "turnId");
  if (direct !== undefined) return direct;
  const turn = isObject(params.turn) ? params.turn : undefined;
  return turn === undefined ? undefined : readString(turn, "id");
}

export function readNumber(value: JsonObject, key: string): number | undefined {
  const field = value[key];
  return typeof field === "number" && Number.isFinite(field) ? field : undefined;
}

/**
 * Read a turn's token counts from Codex's `usage` payload.
 *
 * Codex reports `input_tokens` as the whole prompt, cached part included, while
 * the session's usage buckets keep uncached input separate from cache reads. The
 * subtraction happens here so the recorded number means the same thing it means
 * for every other adapter.
 * @param value - the `usage` object from `turn/completed`, if any.
 * @returns normalized counts, or undefined when the payload carries none.
 */
export function readUsage(value: unknown): CodexUsage | undefined {
  if (!isObject(value)) return undefined;
  // `thread/tokenUsage/updated` nests the counts as `last` (this turn) and
  // `total` (the whole thread); a turn's own payload carries them flat. Only
  // `last` describes one turn — reading `total` would count every earlier turn
  // again on each report.
  const nested = isObject(value.last)
    ? value.last
    : isObject(value.total)
      ? value.total
      : undefined;
  if (nested !== undefined) return readUsage(nested);
  const totalInput = readNumber(value, "input_tokens") ?? readNumber(value, "inputTokens");
  const output = readNumber(value, "output_tokens") ?? readNumber(value, "outputTokens");
  if (totalInput === undefined || output === undefined) return undefined;
  const cached =
    readNumber(value, "cached_input_tokens") ?? readNumber(value, "cachedInputTokens") ?? 0;
  const cacheWrite =
    readNumber(value, "cache_write_input_tokens") ??
    readNumber(value, "cacheWriteInputTokens") ??
    0;
  const cacheRead = Math.min(Math.max(cached, 0), Math.max(totalInput, 0));
  return {
    inputTokens: Math.max(totalInput - cacheRead, 0),
    outputTokens: output,
    ...(cacheRead === 0 ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === 0 ? {} : { cacheWriteTokens: cacheWrite }),
  };
}
