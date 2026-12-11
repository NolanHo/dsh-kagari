/**
 * Per-session event folding and accumulator helpers for offline telemetry.
 * @module telemetry/session-fold
 */

import { basename } from "node:path";
import {
  editedPathsOf,
  hasCodeFilePath,
  isReadOnlyBashCommand,
  parseShellStatements,
} from "dsh-shell-policy";
import type { MutableAccumulator, SessionEventRecord, ToolCallStats } from "./types.ts";

/** Read-only shell exploration commands compared against `code_structure` / `grep` / `read`. */
const SHELL_EXPLORE_FAMILIES = new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "find",
  "fd",
  "cat",
  "head",
  "tail",
  "sed",
  "awk",
  "ls",
  "tree",
  "wc",
]);

interface RecordedToolCall {
  readonly name: string;
  readonly args: Record<string, unknown> | undefined;
}

interface SessionFoldState {
  readonly callsById: Map<string, RecordedToolCall>;
  isSubagent: boolean;
  stepIndex: number;
  turnHasCodeEdit: boolean;
  turnUnverifiedCodeEdit: boolean;
  turnVerified: boolean;
}

/** Create a zeroed mutable telemetry accumulator. */
export function createAccumulator(): MutableAccumulator {
  return {
    sessionsAnalyzed: 0,
    sessionsSkippedNonKagari: 0,
    parseErrors: 0,
    rootSessions: 0,
    subagentSessions: 0,
    totalTurns: 0,
    totalSteps: 0,
    llmRetries: 0,
    turnEndReasons: new Map(),

    stepsWithUsage: 0,
    warmStepsWithUsage: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    totalPromptTokens: 0,
    totalOutputTokens: 0,
    warmInputTokens: 0,
    warmCacheReadTokens: 0,
    warmCacheWriteTokens: 0,
    warmPromptTokens: 0,

    microCompactCount: 0,
    microCompactShadowedTokens: 0,
    fullCompactCount: 0,
    fullCompactShadowedTokens: 0,
    spillCount: 0,
    totalSpilledBytes: 0,

    totalToolCalls: 0,
    totalToolErrors: 0,
    byTool: new Map(),

    toolSearchTotal: 0,
    toolSearchListOnly: 0,
    toolSearchHit: 0,
    toolSearchAlreadyActive: 0,
    toolSearchZeroHit: 0,
    toolSearchActivatedTools: new Map(),

    codeStructureOutline: 0,
    codeStructureSearch: 0,
    codeStructureZeroHit: 0,
    codeStructureErrors: 0,
    grepCalls: 0,
    readCalls: 0,
    lspCalls: 0,
    bashExploreCalls: 0,
    bashTotalCalls: 0,

    thrashTotal: 0,
    thrashToolError: 0,
    thrashCmdFail: 0,
    thrashEditFail: 0,
    thrashBusyPoll: 0,
    thrashEscalationHint: 0,

    admissionForbidden: 0,
    admissionHeld: 0,
    admissionForbiddenByRule: new Map(),
    admissionHeldByRule: new Map(),
    bypassCalls: 0,
    bypassAccepted: 0,
    bypassRejected: 0,

    turnGuardActiveWork: 0,
    turnGuardUnverifiedEdit: 0,

    watchdogStreamCancels: 0,
    watchdogCancelIneffective: 0,
    watchdogMonitorReminders: 0,
    watchdogJobAlerts: 0,

    turnsWithCodeEdits: 0,
    turnsVerifiedAfterEdit: 0,
    turnsEndedUnverified: 0,

    spawnCalls: 0,
    byRole: new Map(),
    childDescriptorsByProvider: new Map(),
  };
}

function inc(map: Map<string, number>, key: string, delta = 1): void {
  map.set(key, (map.get(key) ?? 0) + delta);
}

/** Extract plain text from a message content field (string or content-block array). */
function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block !== null && typeof block === "object") {
      const text = (block as { readonly text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

/** Whether a parsed session exhibits Kagari preset markers. */
function isKagariSession(events: readonly SessionEventRecord[]): boolean {
  for (const ev of events) {
    if (ev.type === "plugin:kagari/turn-watchdog") return true;
    if (ev.type === "tool/call") {
      const name = ev.data?.name;
      if (
        name === "tool_search" ||
        name === "code_structure" ||
        name === "job_bypass" ||
        name === "job_spawn" ||
        name === "wait_agent"
      ) {
        return true;
      }
    }
    if (ev.type === "system/message" || ev.type === "user/message") {
      const msg = (ev.data?.message ?? ev.data) as
        | { readonly content?: unknown; readonly source?: { readonly name?: unknown } }
        | undefined;
      const sourceName = msg?.source?.name;
      if (typeof sourceName === "string" && sourceName.includes("kagari")) return true;
      const text = extractContentText(msg?.content);
      if (
        text.includes("kagari") ||
        text.includes("Kagari") ||
        text.includes("[thrash-guard]") ||
        text.includes("kagari turn guard:")
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Check a notice text block for Kagari guard signals and accumulate counts. */
function handleNotice(acc: MutableAccumulator, sourceName: string | undefined, text: string): void {
  if (text === "") return;

  if (sourceName === "kagari-thrash-guard" || text.includes("[thrash-guard]")) {
    // One notice message may contain a single reminder; count each `[thrash-guard]` line.
    const matches = text.match(/\[thrash-guard\][^\n]*/gu) ?? [text];
    for (const line of matches) {
      acc.thrashTotal += 1;
      if (line.includes("consecutive tool errors")) acc.thrashToolError += 1;
      else if (line.includes("times in a row")) {
        if (line.includes("Polled")) acc.thrashBusyPoll += 1;
        else acc.thrashCmdFail += 1;
      } else if (line.includes("edited") && line.includes("without a passing check")) {
        acc.thrashEditFail += 1;
      }
      if (line.includes("subagent(") || line.includes("escalat")) {
        acc.thrashEscalationHint += 1;
      }
    }
    return;
  }

  if (sourceName === "plugin:kagari-turn-guard" || text.startsWith("kagari turn guard:")) {
    if (text.includes("unverified code edit") || text.includes("without running verification")) {
      acc.turnGuardUnverifiedEdit += 1;
    } else {
      acc.turnGuardActiveWork += 1;
    }
    return;
  }

  if (sourceName === "plugin:kagari-watchdog:stalled" || text.startsWith("kagari monitor:")) {
    if (text.startsWith("kagari monitor:")) {
      acc.watchdogMonitorReminders += 1;
    }
    return;
  }

  if (sourceName === "plugin:kagari-watchdog:job" || /^kagari job\s+\S+/u.test(text)) {
    acc.watchdogJobAlerts += 1;
  }
}

function resetTurnVerification(state: SessionFoldState): void {
  state.turnHasCodeEdit = false;
  state.turnUnverifiedCodeEdit = false;
  state.turnVerified = false;
}

function handleTurnEnd(
  acc: MutableAccumulator,
  state: SessionFoldState,
  data: Record<string, unknown> | undefined,
): void {
  const rawReason = data?.reason;
  const reason =
    typeof rawReason === "string"
      ? rawReason
      : rawReason !== null &&
          typeof rawReason === "object" &&
          typeof (rawReason as { readonly kind?: unknown }).kind === "string"
        ? (rawReason as { readonly kind: string }).kind
        : "unknown";
  inc(acc.turnEndReasons, reason);

  if (state.turnHasCodeEdit) {
    acc.turnsWithCodeEdits += 1;
    if (state.turnVerified && !state.turnUnverifiedCodeEdit) {
      acc.turnsVerifiedAfterEdit += 1;
    } else if (reason === "completed" || reason === "stop" || reason === "end_turn") {
      acc.turnsEndedUnverified += 1;
    }
  }
  resetTurnVerification(state);
}

function handleCompaction(
  acc: MutableAccumulator,
  kind: "prune" | "summary",
  data: Record<string, unknown> | undefined,
): void {
  const shadowed =
    typeof data?.shadowedTokenCount === "number" && Number.isFinite(data.shadowedTokenCount)
      ? data.shadowedTokenCount
      : 0;
  if (kind === "prune") {
    acc.microCompactCount += 1;
    acc.microCompactShadowedTokens += shadowed;
  } else {
    acc.fullCompactCount += 1;
    acc.fullCompactShadowedTokens += shadowed;
  }
}

function handleWatchdogEvent(
  acc: MutableAccumulator,
  data: Record<string, unknown> | undefined,
): void {
  const action = data?.action;
  if (action === "cancel-requested") acc.watchdogStreamCancels += 1;
  else if (action === "cancel-ineffective") acc.watchdogCancelIneffective += 1;
}

function handleAssistantMessage(
  acc: MutableAccumulator,
  state: SessionFoldState,
  data: Record<string, unknown>,
): void {
  state.stepIndex += 1;
  const usage = data.usage as
    | {
        readonly inputTokens?: unknown;
        readonly outputTokens?: unknown;
        readonly cacheReadTokens?: unknown;
        readonly cacheWriteTokens?: unknown;
      }
    | undefined;
  if (usage === undefined) return;
  const input =
    typeof usage.inputTokens === "number" && usage.inputTokens >= 0 ? usage.inputTokens : 0;
  const output =
    typeof usage.outputTokens === "number" && usage.outputTokens >= 0 ? usage.outputTokens : 0;
  const cacheRead =
    typeof usage.cacheReadTokens === "number" && usage.cacheReadTokens >= 0
      ? usage.cacheReadTokens
      : 0;
  const cacheWrite =
    typeof usage.cacheWriteTokens === "number" && usage.cacheWriteTokens >= 0
      ? usage.cacheWriteTokens
      : 0;
  if (input <= 0 && cacheRead <= 0 && cacheWrite <= 0) return;

  // DSH `TokenUsage` counts are disjoint: `inputTokens` is uncached input only,
  // so total billed prompt tokens are always `input + cacheRead + cacheWrite`.
  const stepPrompt = input + cacheRead + cacheWrite;
  acc.stepsWithUsage += 1;
  acc.totalInputTokens += input;
  acc.totalOutputTokens += output;
  acc.totalCacheReadTokens += cacheRead;
  acc.totalCacheWriteTokens += cacheWrite;
  acc.totalPromptTokens += stepPrompt;
  if (state.stepIndex > 1) {
    acc.warmStepsWithUsage += 1;
    acc.warmInputTokens += input;
    acc.warmCacheReadTokens += cacheRead;
    acc.warmCacheWriteTokens += cacheWrite;
    acc.warmPromptTokens += stepPrompt;
  }
}

function handleUserMessage(acc: MutableAccumulator, data: Record<string, unknown>): void {
  const source = data.source as { readonly kind?: unknown; readonly name?: unknown } | undefined;
  const sourceName =
    typeof source?.name === "string"
      ? source.name
      : typeof source?.kind === "string"
        ? source.kind
        : undefined;
  handleNotice(acc, sourceName, extractContentText(data.content));
}

function parseToolArgs(rawArgs: unknown): Record<string, unknown> | undefined {
  if (rawArgs !== null && typeof rawArgs === "object") {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs === "string") {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (parsed !== null && typeof parsed === "object") {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed JSON arguments from model.
    }
  }
  return undefined;
}

function handleToolCall(
  acc: MutableAccumulator,
  state: SessionFoldState,
  data: Record<string, unknown>,
): void {
  const toolName = typeof data.name === "string" ? data.name : "unknown";
  const callId = typeof data.callId === "string" ? data.callId : undefined;
  const args = parseToolArgs(data.arguments);

  acc.totalToolCalls += 1;
  let stat = acc.byTool.get(toolName);
  if (stat === undefined) {
    stat = { calls: 0, errors: 0, spills: 0 };
    acc.byTool.set(toolName, stat);
  }
  stat.calls += 1;

  if (callId !== undefined) {
    state.callsById.set(callId, { name: toolName, args });
  }

  if (toolName === "code_structure") {
    if (args?.action === "search") acc.codeStructureSearch += 1;
    else acc.codeStructureOutline += 1;
  } else if (toolName === "grep") {
    acc.grepCalls += 1;
  } else if (toolName === "read") {
    acc.readCalls += 1;
  } else if (toolName === "lsp") {
    acc.lspCalls += 1;
  } else if (toolName === "bash" || toolName === "pwsh") {
    acc.bashTotalCalls += 1;
    const cmd = typeof args?.command === "string" ? args.command : "";
    if (cmd !== "") {
      const stmts = parseShellStatements(cmd);
      if (stmts.some((s) => SHELL_EXPLORE_FAMILIES.has(basename(s.command)))) {
        acc.bashExploreCalls += 1;
      }
    }
  } else if (toolName === "subagent" || toolName === "spawn") {
    acc.spawnCalls += 1;
    const role =
      typeof args?.role === "string" && args.role.trim() !== "" ? args.role.trim() : "default";
    inc(acc.byRole, role);
  } else if (toolName === "job_bypass") {
    acc.bypassCalls += 1;
  }
}

function recordToolSpill(
  acc: MutableAccumulator,
  stat: ToolCallStats | undefined,
  text: string,
): void {
  if (!text.includes("Full formatted result stored at: ")) return;
  acc.spillCount += 1;
  if (stat !== undefined) stat.spills += 1;
  const omittedMatch = /Omitted\s+(\d+)\s+bytes/u.exec(text);
  if (omittedMatch !== null && omittedMatch[1] !== undefined) {
    acc.totalSpilledBytes += Number(omittedMatch[1]);
  }
}

function recordAdmissionOutcome(
  acc: MutableAccumulator,
  toolName: string,
  isError: boolean,
  text: string,
): void {
  if (toolName === "bash" || toolName === "pwsh") {
    if (isError) {
      const forbiddenMatch = /KAGARI_FORBIDDEN:\s+matched rule "([^"]+)"/u.exec(text);
      if (forbiddenMatch !== null) {
        acc.admissionForbidden += 1;
        inc(acc.admissionForbiddenByRule, forbiddenMatch[1] ?? "unknown");
        return;
      }
    } else if (text.includes("is held by kagari admission")) {
      acc.admissionHeld += 1;
      const ruleMatch = /- matched rule:\s+([^\s(]+)/u.exec(text);
      inc(acc.admissionHeldByRule, ruleMatch?.[1] ?? "unknown");
    }
  } else if (toolName === "job_bypass") {
    if (!isError && (text.includes("released") || text.includes("bypassed"))) {
      acc.bypassAccepted += 1;
    } else {
      acc.bypassRejected += 1;
    }
  }
}

function recordToolSearchOutcome(
  acc: MutableAccumulator,
  callArgs: Record<string, unknown> | undefined,
  text: string,
): void {
  acc.toolSearchTotal += 1;
  const rawQuery = typeof callArgs?.query === "string" ? callArgs.query.trim() : "";
  if (rawQuery === "" || rawQuery === "*") {
    acc.toolSearchListOnly += 1;
    return;
  }
  const activatedMatch = /^Activated tools \(available next step\):\s*(.+)$/mu.exec(text);
  const alreadyMatch = /^Already active:\s*(.+)$/mu.exec(text);
  if (activatedMatch !== null && activatedMatch[1] !== undefined) {
    acc.toolSearchHit += 1;
    for (const name of activatedMatch[1].split(",")) {
      const cleaned = name.trim();
      if (cleaned !== "") inc(acc.toolSearchActivatedTools, cleaned);
    }
  } else if (alreadyMatch !== null) {
    acc.toolSearchAlreadyActive += 1;
  } else {
    acc.toolSearchZeroHit += 1;
  }
}

function recordCodeStructureOutcome(acc: MutableAccumulator, isError: boolean, text: string): void {
  if (isError) {
    acc.codeStructureErrors += 1;
  } else if (text.startsWith("0 AST matches") || text.includes("0 supported source files found")) {
    acc.codeStructureZeroHit += 1;
  }
}

function updateTurnVerification(
  state: SessionFoldState,
  toolName: string,
  isError: boolean,
  callArgs: Record<string, unknown> | undefined,
): void {
  // Verification-first tracking within a turn:
  // - Successful code edit marks the turn as needing verification.
  // - Non-read-only bash/pwsh or lsp check clears the pending verification flag.
  if (!isError && (toolName === "edit" || toolName === "write" || toolName === "apply_patch")) {
    const paths = editedPathsOf(toolName, callArgs);
    if (hasCodeFilePath(paths)) {
      state.turnHasCodeEdit = true;
      state.turnUnverifiedCodeEdit = true;
      state.turnVerified = false;
    }
  } else if (state.turnUnverifiedCodeEdit) {
    if (toolName === "lsp") {
      state.turnUnverifiedCodeEdit = false;
      state.turnVerified = true;
    } else if (toolName === "bash" || toolName === "pwsh") {
      const cmd = typeof callArgs?.command === "string" ? callArgs.command : "";
      const readOnly = cmd !== "" && isReadOnlyBashCommand(cmd);
      if (!readOnly) {
        state.turnUnverifiedCodeEdit = false;
        state.turnVerified = true;
      }
    }
  }
}

function handleToolResult(
  acc: MutableAccumulator,
  state: SessionFoldState,
  data: Record<string, unknown>,
): void {
  const msg = data.message as
    | {
        readonly toolCallId?: unknown;
        readonly isError?: unknown;
        readonly content?: unknown;
        readonly name?: unknown;
      }
    | undefined;
  if (msg === undefined) return;

  const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
  const call = callId !== undefined ? state.callsById.get(callId) : undefined;
  const toolName = call?.name ?? (typeof msg.name === "string" ? msg.name : "unknown");
  const isError = msg.isError === true;
  const text = extractContentText(msg.content);

  const stat = acc.byTool.get(toolName);
  if (isError) {
    acc.totalToolErrors += 1;
    if (stat !== undefined) stat.errors += 1;
  }

  recordToolSpill(acc, stat, text);
  recordAdmissionOutcome(acc, toolName, isError, text);
  if (toolName === "tool_search") recordToolSearchOutcome(acc, call?.args, text);
  if (toolName === "code_structure") recordCodeStructureOutcome(acc, isError, text);
  updateTurnVerification(state, toolName, isError, call?.args);
}

/**
 * Feed one session's parsed event sequence into `acc`.
 * @param acc - corpus-wide mutable telemetry accumulator.
 * @param events - ordered event sequence for a single session.
 * @param kagariOnly - whether to skip sessions without Kagari preset markers.
 */
export function accumulateSession(
  acc: MutableAccumulator,
  events: readonly SessionEventRecord[],
  kagariOnly: boolean,
): void {
  if (kagariOnly && !isKagariSession(events)) {
    acc.sessionsSkippedNonKagari += 1;
    return;
  }
  acc.sessionsAnalyzed += 1;

  const state: SessionFoldState = {
    callsById: new Map(),
    isSubagent: false,
    stepIndex: 0,
    turnHasCodeEdit: false,
    turnUnverifiedCodeEdit: false,
    turnVerified: false,
  };

  for (const ev of events) {
    const type = ev.type;
    const data = ev.data;
    if (typeof type !== "string") continue;

    switch (type) {
      case "session": {
        const parent = (ev as { readonly parentSession?: unknown }).parentSession;
        if (typeof parent === "string" && parent !== "") state.isSubagent = true;
        break;
      }
      case "subagent/descriptor":
        if (data !== undefined) {
          inc(
            acc.childDescriptorsByProvider,
            typeof data.provider === "string" ? data.provider : "unknown",
          );
        }
        break;
      case "turn/start":
        acc.totalTurns += 1;
        resetTurnVerification(state);
        break;
      case "turn/end":
        handleTurnEnd(acc, state, data);
        break;
      case "step/start":
        acc.totalSteps += 1;
        break;
      case "llm/retry":
        acc.llmRetries += 1;
        break;
      case "compaction/prune":
        handleCompaction(acc, "prune", data);
        break;
      case "compaction/summary":
        handleCompaction(acc, "summary", data);
        break;
      case "plugin:kagari/turn-watchdog":
        handleWatchdogEvent(acc, data);
        break;
      case "assistant/message":
        if (data !== undefined) handleAssistantMessage(acc, state, data);
        break;
      case "user/message":
        if (data !== undefined) handleUserMessage(acc, data);
        break;
      case "tool/call":
        if (data !== undefined) handleToolCall(acc, state, data);
        break;
      case "tool/result":
        if (data !== undefined) handleToolResult(acc, state, data);
        break;
      default:
        break;
    }
  }

  if (state.isSubagent) acc.subagentSessions += 1;
  else acc.rootSessions += 1;
}
