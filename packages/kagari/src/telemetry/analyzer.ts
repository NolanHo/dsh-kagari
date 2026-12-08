/**
 * Offline Harness telemetry analyzer & eval baseline comparator for DSH sessions.
 *
 * Reads DSH JSONL / multi-frame `.jsonl.zstd` session logs read-only and computes
 * strictly aggregated, zero-PII metrics covering:
 * - KV-Cache hit ratios (overall and warm-step excluding step 1)
 * - Context compaction (`compaction/prune` vs `compaction/summary`) and output spill rates
 * - Tool surface adoption (`tool_search` hit/zero-hit rates, `code_structure` vs `grep`/`bash`)
 * - Harness guard activity (`kagari-thrash-guard`, `kagari-admission`, `kagari-turn-guard`, `kagari-watchdog`)
 * - Verification-first hygiene (turns ending with code edits and no subsequent verification command)
 * - Subagent delegation & role distribution
 *
 * No file paths, session ids, workspace names, or prompt excerpts ever enter the report.
 * @module telemetry/analyzer
 */

import { readdirSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { isReadOnlyBashCommand, parseShellStatements } from "../plugins/lib/shell-lex.ts";
import { readSessionJsonlText } from "./zstd-frames.ts";

/** File extensions treated as source code for unverified-edit tracking. */
export const CODE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".pyi",
  ".rs",
  ".go",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hpp",
  ".java",
  ".kt",
  ".swift",
  ".rb",
  ".php",
  ".cs",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".vue",
  ".svelte",
  ".css",
  ".scss",
  ".less",
  ".zig",
  ".lua",
]);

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

export interface TelemetryOptions {
  /** Only include session files modified within the last `days` days (0 = all). */
  readonly days?: number;
  /** Maximum number of newest session files to scan (0 = unlimited). */
  readonly limit?: number;
  /** Keep only sessions that exhibit at least one Kagari preset signal. */
  readonly kagariOnly?: boolean;
  /** Reference timestamp in ms (defaults to `Date.now()`). */
  readonly nowMs?: number;
}

export interface ToolCallStats {
  calls: number;
  errors: number;
  spills: number;
}

export interface TelemetryReport {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly filter: {
    readonly days: number;
    readonly limit: number;
    readonly kagariOnly: boolean;
  };
  readonly corpus: {
    readonly filesDiscovered: number;
    readonly sessionsAnalyzed: number;
    readonly sessionsSkippedNonKagari: number;
    readonly parseErrors: number;
    readonly rootSessions: number;
    readonly subagentSessions: number;
    readonly totalTurns: number;
    readonly totalSteps: number;
    readonly llmRetries: number;
    readonly turnEndReasons: Record<string, number>;
  };
  readonly kvCache: {
    readonly stepsWithUsage: number;
    readonly warmStepsWithUsage: number;
    readonly totalInputTokens: number;
    readonly totalCacheReadTokens: number;
    readonly totalOutputTokens: number;
    readonly overallHitRate: number | null;
    readonly warmInputTokens: number;
    readonly warmCacheReadTokens: number;
    readonly warmHitRate: number | null;
  };
  readonly context: {
    readonly microCompactCount: number;
    readonly microCompactShadowedTokens: number;
    readonly fullCompactCount: number;
    readonly fullCompactShadowedTokens: number;
    readonly spillCount: number;
    readonly spillRate: number | null;
    readonly totalSpilledBytes: number;
  };
  readonly tools: {
    readonly totalCalls: number;
    readonly totalErrors: number;
    readonly errorRate: number | null;
    readonly byTool: Record<string, ToolCallStats>;
    readonly toolSearch: {
      readonly totalCalls: number;
      readonly listOnlyCalls: number;
      readonly hitCalls: number;
      readonly alreadyActiveCalls: number;
      readonly zeroHitCalls: number;
      readonly hitRate: number | null;
      readonly activatedTools: Record<string, number>;
    };
    readonly exploration: {
      readonly codeStructureOutline: number;
      readonly codeStructureSearch: number;
      readonly codeStructureZeroHit: number;
      readonly codeStructureErrors: number;
      readonly grepCalls: number;
      readonly readCalls: number;
      readonly lspCalls: number;
      readonly bashExploreCalls: number;
      readonly bashTotalCalls: number;
    };
  };
  readonly guards: {
    readonly thrash: {
      readonly total: number;
      readonly toolError: number;
      readonly cmdFail: number;
      readonly editFail: number;
      readonly busyPoll: number;
      readonly escalationHint: number;
    };
    readonly admission: {
      readonly forbidden: number;
      readonly held: number;
      readonly forbiddenByRule: Record<string, number>;
      readonly heldByRule: Record<string, number>;
      readonly bypassCalls: number;
      readonly bypassAccepted: number;
      readonly bypassRejected: number;
    };
    readonly turnGuard: {
      readonly activeWorkNudges: number;
      readonly unverifiedEditNudges: number;
    };
    readonly watchdog: {
      readonly streamStallCancels: number;
      readonly cancelIneffective: number;
      readonly monitorReminders: number;
      readonly jobAlerts: number;
    };
  };
  readonly verification: {
    readonly turnsWithCodeEdits: number;
    readonly turnsVerifiedAfterEdit: number;
    readonly turnsEndedUnverified: number;
    readonly unverifiedFinishRate: number | null;
  };
  readonly delegation: {
    readonly spawnCalls: number;
    readonly byRole: Record<string, number>;
    readonly childDescriptorsByProvider: Record<string, number>;
  };
}

interface SessionEventRecord {
  readonly type?: string;
  readonly data?: Record<string, unknown>;
}

interface MutableAccumulator {
  sessionsAnalyzed: number;
  sessionsSkippedNonKagari: number;
  parseErrors: number;
  rootSessions: number;
  subagentSessions: number;
  totalTurns: number;
  totalSteps: number;
  llmRetries: number;
  turnEndReasons: Map<string, number>;

  stepsWithUsage: number;
  warmStepsWithUsage: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  warmInputTokens: number;
  warmCacheReadTokens: number;

  microCompactCount: number;
  microCompactShadowedTokens: number;
  fullCompactCount: number;
  fullCompactShadowedTokens: number;
  spillCount: number;
  totalSpilledBytes: number;

  totalToolCalls: number;
  totalToolErrors: number;
  byTool: Map<string, ToolCallStats>;

  toolSearchTotal: number;
  toolSearchListOnly: number;
  toolSearchHit: number;
  toolSearchAlreadyActive: number;
  toolSearchZeroHit: number;
  toolSearchActivatedTools: Map<string, number>;

  codeStructureOutline: number;
  codeStructureSearch: number;
  codeStructureZeroHit: number;
  codeStructureErrors: number;
  grepCalls: number;
  readCalls: number;
  lspCalls: number;
  bashExploreCalls: number;
  bashTotalCalls: number;

  thrashTotal: number;
  thrashToolError: number;
  thrashCmdFail: number;
  thrashEditFail: number;
  thrashBusyPoll: number;
  thrashEscalationHint: number;

  admissionForbidden: number;
  admissionHeld: number;
  admissionForbiddenByRule: Map<string, number>;
  admissionHeldByRule: Map<string, number>;
  bypassCalls: number;
  bypassAccepted: number;
  bypassRejected: number;

  turnGuardActiveWork: number;
  turnGuardUnverifiedEdit: number;

  watchdogStreamCancels: number;
  watchdogCancelIneffective: number;
  watchdogMonitorReminders: number;
  watchdogJobAlerts: number;

  turnsWithCodeEdits: number;
  turnsVerifiedAfterEdit: number;
  turnsEndedUnverified: number;

  spawnCalls: number;
  byRole: Map<string, number>;
  childDescriptorsByProvider: Map<string, number>;
}

function createAccumulator(): MutableAccumulator {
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
    totalOutputTokens: 0,
    warmInputTokens: 0,
    warmCacheReadTokens: 0,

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

function mapToSortedRecord(map: Map<string, number>, topN = 0): Record<string, number> {
  const entries = [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const sliced = topN > 0 ? entries.slice(0, topN) : entries;
  const out: Record<string, number> = {};
  for (const [key, value] of sliced) out[key] = value;
  return out;
}

function ratio(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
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

/** Extract file paths modified by `edit`, `write`, or `apply_patch` tool arguments. */
function editedPathsOf(
  toolName: string,
  args: Record<string, unknown> | undefined,
): readonly string[] {
  if (args === undefined) return [];
  if (toolName === "edit" || toolName === "write") {
    const raw = args.path ?? args.file_path ?? args.filePath;
    return typeof raw === "string" && raw.trim() !== "" ? [raw.trim()] : [];
  }
  if (toolName === "apply_patch") {
    const raw = args.patch ?? args.input;
    if (typeof raw !== "string") return [];
    const paths: string[] = [];
    for (const line of raw.split(/\r?\n/u)) {
      const m = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/u.exec(line.trim());
      if (m !== null && m[1] !== undefined) paths.push(m[1].trim());
    }
    return paths;
  }
  return [];
}

/** Whether any path in `paths` targets a recognized source-code file extension. */
export function hasCodeFilePath(paths: readonly string[]): boolean {
  for (const p of paths) {
    const ext = extname(p).toLowerCase();
    if (ext !== "" && CODE_FILE_EXTENSIONS.has(ext)) return true;
  }
  return false;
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
function classifyNoticeText(
  acc: MutableAccumulator,
  sourceName: string | undefined,
  text: string,
): void {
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

/** Feed one session's parsed event sequence into `acc`. */
function accumulateSession(
  acc: MutableAccumulator,
  events: readonly SessionEventRecord[],
  kagariOnly: boolean,
): void {
  if (kagariOnly && !isKagariSession(events)) {
    acc.sessionsSkippedNonKagari += 1;
    return;
  }
  acc.sessionsAnalyzed += 1;

  const callsById = new Map<
    string,
    { readonly name: string; readonly args: Record<string, unknown> | undefined }
  >();
  let isSubagent = false;
  let stepIndex = 0;

  // Per-turn verification state (tracks code edits -> subsequent verification command).
  let turnHasCodeEdit = false;
  let turnUnverifiedCodeEdit = false;
  let turnVerified = false;

  const finalizeTurn = (reason: string): void => {
    if (turnHasCodeEdit) {
      acc.turnsWithCodeEdits += 1;
      if (turnVerified && !turnUnverifiedCodeEdit) {
        acc.turnsVerifiedAfterEdit += 1;
      } else if (reason === "completed" || reason === "stop" || reason === "end_turn") {
        acc.turnsEndedUnverified += 1;
      }
    }
    turnHasCodeEdit = false;
    turnUnverifiedCodeEdit = false;
    turnVerified = false;
  };

  for (const ev of events) {
    const type = ev.type;
    const data = ev.data;
    if (typeof type !== "string") continue;

    if (type === "session") {
      const parent = (ev as { readonly parentSession?: unknown }).parentSession;
      if (typeof parent === "string" && parent !== "") isSubagent = true;
      continue;
    }

    if (type === "subagent/descriptor" && data !== undefined) {
      const provider = typeof data.provider === "string" ? data.provider : "unknown";
      inc(acc.childDescriptorsByProvider, provider);
      continue;
    }

    if (type === "turn/start") {
      acc.totalTurns += 1;
      turnHasCodeEdit = false;
      turnUnverifiedCodeEdit = false;
      turnVerified = false;
      continue;
    }

    if (type === "turn/end") {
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
      finalizeTurn(reason);
      continue;
    }

    if (type === "step/start") {
      acc.totalSteps += 1;
      continue;
    }

    if (type === "llm/retry") {
      acc.llmRetries += 1;
      continue;
    }

    if (type === "compaction/prune") {
      acc.microCompactCount += 1;
      if (
        typeof data?.shadowedTokenCount === "number" &&
        Number.isFinite(data.shadowedTokenCount)
      ) {
        acc.microCompactShadowedTokens += data.shadowedTokenCount;
      }
      continue;
    }

    if (type === "compaction/summary") {
      acc.fullCompactCount += 1;
      if (
        typeof data?.shadowedTokenCount === "number" &&
        Number.isFinite(data.shadowedTokenCount)
      ) {
        acc.fullCompactShadowedTokens += data.shadowedTokenCount;
      }
      continue;
    }

    if (type === "plugin:kagari/turn-watchdog") {
      const action = data?.action;
      if (action === "cancel-requested") acc.watchdogStreamCancels += 1;
      else if (action === "cancel-ineffective") acc.watchdogCancelIneffective += 1;
      continue;
    }

    if (type === "assistant/message" && data !== undefined) {
      stepIndex += 1;
      const usage = data.usage as
        | {
            readonly inputTokens?: unknown;
            readonly outputTokens?: unknown;
            readonly cacheReadTokens?: unknown;
          }
        | undefined;
      if (usage !== undefined && typeof usage.inputTokens === "number" && usage.inputTokens > 0) {
        const input = usage.inputTokens;
        const output = typeof usage.outputTokens === "number" ? usage.outputTokens : 0;
        const cacheRead = typeof usage.cacheReadTokens === "number" ? usage.cacheReadTokens : 0;
        acc.stepsWithUsage += 1;
        acc.totalInputTokens += input;
        acc.totalOutputTokens += output;
        acc.totalCacheReadTokens += cacheRead;
        if (stepIndex > 1) {
          acc.warmStepsWithUsage += 1;
          acc.warmInputTokens += input;
          acc.warmCacheReadTokens += cacheRead;
        }
      }
      continue;
    }

    if (type === "user/message" && data !== undefined) {
      const source = data.source as
        | { readonly kind?: unknown; readonly name?: unknown }
        | undefined;
      const sourceName =
        typeof source?.name === "string"
          ? source.name
          : typeof source?.kind === "string"
            ? source.kind
            : undefined;
      const text = extractContentText(data.content);
      classifyNoticeText(acc, sourceName, text);
      continue;
    }

    if (type === "tool/call" && data !== undefined) {
      const toolName = typeof data.name === "string" ? data.name : "unknown";
      const callId = typeof data.callId === "string" ? data.callId : undefined;
      let args: Record<string, unknown> | undefined;
      if (data.arguments !== null && typeof data.arguments === "object") {
        args = data.arguments as Record<string, unknown>;
      } else if (typeof data.arguments === "string") {
        try {
          const parsed: unknown = JSON.parse(data.arguments);
          if (parsed !== null && typeof parsed === "object") {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          // Malformed JSON arguments from model.
        }
      }

      acc.totalToolCalls += 1;
      let stat = acc.byTool.get(toolName);
      if (stat === undefined) {
        stat = { calls: 0, errors: 0, spills: 0 };
        acc.byTool.set(toolName, stat);
      }
      stat.calls += 1;

      if (callId !== undefined) {
        callsById.set(callId, { name: toolName, args });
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
      continue;
    }

    if (type === "tool/result" && data !== undefined) {
      const msg = data.message as
        | {
            readonly toolCallId?: unknown;
            readonly isError?: unknown;
            readonly content?: unknown;
            readonly name?: unknown;
          }
        | undefined;
      if (msg === undefined) continue;
      const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
      const call = callId !== undefined ? callsById.get(callId) : undefined;
      const toolName = call?.name ?? (typeof msg.name === "string" ? msg.name : "unknown");
      const isError = msg.isError === true;
      const text = extractContentText(msg.content);

      const stat = acc.byTool.get(toolName);
      if (isError) {
        acc.totalToolErrors += 1;
        if (stat !== undefined) stat.errors += 1;
      }

      // Spill detection (exact DSH spill-policy notice marker).
      if (text.includes("Full formatted result stored at: ")) {
        acc.spillCount += 1;
        if (stat !== undefined) stat.spills += 1;
        const omittedMatch = /Omitted\s+(\d+)\s+bytes/u.exec(text);
        if (omittedMatch !== null && omittedMatch[1] !== undefined) {
          acc.totalSpilledBytes += Number(omittedMatch[1]);
        }
      }

      // Admission detection (`forbidden` / `held` / `job_bypass`).
      if (toolName === "bash" || toolName === "pwsh") {
        const forbiddenMatch = /KAGARI_FORBIDDEN:\s+matched rule "([^"]+)"/u.exec(text);
        if (forbiddenMatch !== null) {
          acc.admissionForbidden += 1;
          inc(acc.admissionForbiddenByRule, forbiddenMatch[1] ?? "unknown");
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

      // `tool_search` adoption & hit rate.
      if (toolName === "tool_search") {
        acc.toolSearchTotal += 1;
        const rawQuery = typeof call?.args?.query === "string" ? call.args.query.trim() : "";
        if (rawQuery === "" || rawQuery === "*") {
          acc.toolSearchListOnly += 1;
        } else {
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
      }

      // `code_structure` outcomes.
      if (toolName === "code_structure") {
        if (isError) {
          acc.codeStructureErrors += 1;
        } else if (
          text.startsWith("0 AST matches") ||
          text.includes("0 supported source files found")
        ) {
          acc.codeStructureZeroHit += 1;
        }
      }

      // Verification-first tracking within a turn:
      // - Successful code edit marks the turn as needing verification.
      // - Non-read-only bash/pwsh or lsp check clears the pending verification flag.
      if (!isError && (toolName === "edit" || toolName === "write" || toolName === "apply_patch")) {
        const paths = editedPathsOf(toolName, call?.args);
        if (hasCodeFilePath(paths)) {
          turnHasCodeEdit = true;
          turnUnverifiedCodeEdit = true;
          turnVerified = false;
        }
      } else if (turnUnverifiedCodeEdit) {
        if (toolName === "lsp") {
          turnUnverifiedCodeEdit = false;
          turnVerified = true;
        } else if (toolName === "bash" || toolName === "pwsh") {
          const cmd = typeof call?.args?.command === "string" ? call.args.command : "";
          const readOnly = cmd !== "" && isReadOnlyBashCommand(cmd);
          if (!readOnly) {
            turnUnverifiedCodeEdit = false;
            turnVerified = true;
          }
        }
      }
    }
  }

  if (isSubagent) acc.subagentSessions += 1;
  else acc.rootSessions += 1;
}

function finalizeReport(
  acc: MutableAccumulator,
  filesDiscovered: number,
  options: Required<Pick<TelemetryOptions, "days" | "limit" | "kagariOnly">>,
): TelemetryReport {
  const byToolEntries = [...acc.byTool.entries()].sort(
    (a, b) => b[1].calls - a[1].calls || a[0].localeCompare(b[0]),
  );
  const byTool: Record<string, ToolCallStats> = {};
  for (const [name, stats] of byToolEntries) {
    byTool[name] = { ...stats };
  }

  const nonListToolSearch = acc.toolSearchTotal - acc.toolSearchListOnly;

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    filter: {
      days: options.days,
      limit: options.limit,
      kagariOnly: options.kagariOnly,
    },
    corpus: {
      filesDiscovered,
      sessionsAnalyzed: acc.sessionsAnalyzed,
      sessionsSkippedNonKagari: acc.sessionsSkippedNonKagari,
      parseErrors: acc.parseErrors,
      rootSessions: acc.rootSessions,
      subagentSessions: acc.subagentSessions,
      totalTurns: acc.totalTurns,
      totalSteps: acc.totalSteps,
      llmRetries: acc.llmRetries,
      turnEndReasons: mapToSortedRecord(acc.turnEndReasons),
    },
    kvCache: {
      stepsWithUsage: acc.stepsWithUsage,
      warmStepsWithUsage: acc.warmStepsWithUsage,
      totalInputTokens: acc.totalInputTokens,
      totalCacheReadTokens: acc.totalCacheReadTokens,
      totalOutputTokens: acc.totalOutputTokens,
      overallHitRate: ratio(acc.totalCacheReadTokens, acc.totalInputTokens),
      warmInputTokens: acc.warmInputTokens,
      warmCacheReadTokens: acc.warmCacheReadTokens,
      warmHitRate: ratio(acc.warmCacheReadTokens, acc.warmInputTokens),
    },
    context: {
      microCompactCount: acc.microCompactCount,
      microCompactShadowedTokens: acc.microCompactShadowedTokens,
      fullCompactCount: acc.fullCompactCount,
      fullCompactShadowedTokens: acc.fullCompactShadowedTokens,
      spillCount: acc.spillCount,
      spillRate: ratio(acc.spillCount, acc.totalToolCalls),
      totalSpilledBytes: acc.totalSpilledBytes,
    },
    tools: {
      totalCalls: acc.totalToolCalls,
      totalErrors: acc.totalToolErrors,
      errorRate: ratio(acc.totalToolErrors, acc.totalToolCalls),
      byTool,
      toolSearch: {
        totalCalls: acc.toolSearchTotal,
        listOnlyCalls: acc.toolSearchListOnly,
        hitCalls: acc.toolSearchHit,
        alreadyActiveCalls: acc.toolSearchAlreadyActive,
        zeroHitCalls: acc.toolSearchZeroHit,
        hitRate: ratio(acc.toolSearchHit + acc.toolSearchAlreadyActive, nonListToolSearch),
        activatedTools: mapToSortedRecord(acc.toolSearchActivatedTools),
      },
      exploration: {
        codeStructureOutline: acc.codeStructureOutline,
        codeStructureSearch: acc.codeStructureSearch,
        codeStructureZeroHit: acc.codeStructureZeroHit,
        codeStructureErrors: acc.codeStructureErrors,
        grepCalls: acc.grepCalls,
        readCalls: acc.readCalls,
        lspCalls: acc.lspCalls,
        bashExploreCalls: acc.bashExploreCalls,
        bashTotalCalls: acc.bashTotalCalls,
      },
    },
    guards: {
      thrash: {
        total: acc.thrashTotal,
        toolError: acc.thrashToolError,
        cmdFail: acc.thrashCmdFail,
        editFail: acc.thrashEditFail,
        busyPoll: acc.thrashBusyPoll,
        escalationHint: acc.thrashEscalationHint,
      },
      admission: {
        forbidden: acc.admissionForbidden,
        held: acc.admissionHeld,
        forbiddenByRule: mapToSortedRecord(acc.admissionForbiddenByRule),
        heldByRule: mapToSortedRecord(acc.admissionHeldByRule),
        bypassCalls: acc.bypassCalls,
        bypassAccepted: acc.bypassAccepted,
        bypassRejected: acc.bypassRejected,
      },
      turnGuard: {
        activeWorkNudges: acc.turnGuardActiveWork,
        unverifiedEditNudges: acc.turnGuardUnverifiedEdit,
      },
      watchdog: {
        streamStallCancels: acc.watchdogStreamCancels,
        cancelIneffective: acc.watchdogCancelIneffective,
        monitorReminders: acc.watchdogMonitorReminders,
        jobAlerts: acc.watchdogJobAlerts,
      },
    },
    verification: {
      turnsWithCodeEdits: acc.turnsWithCodeEdits,
      turnsVerifiedAfterEdit: acc.turnsVerifiedAfterEdit,
      turnsEndedUnverified: acc.turnsEndedUnverified,
      unverifiedFinishRate: ratio(acc.turnsEndedUnverified, acc.turnsWithCodeEdits),
    },
    delegation: {
      spawnCalls: acc.spawnCalls,
      byRole: mapToSortedRecord(acc.byRole),
      childDescriptorsByProvider: mapToSortedRecord(acc.childDescriptorsByProvider),
    },
  };
}

/**
 * Parse a JSONL string into session event records, skipping malformed lines safely.
 * @param text - UTF-8 JSONL content.
 * @returns parsed event records and count of unparseable lines.
 */
export function parseSessionJsonl(text: string): {
  readonly events: readonly SessionEventRecord[];
  readonly badLines: number;
} {
  const events: SessionEventRecord[] = [];
  let badLines = 0;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "") continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed !== null && typeof parsed === "object") {
        events.push(parsed as SessionEventRecord);
      } else {
        badLines += 1;
      }
    } catch {
      badLines += 1;
    }
  }
  return { events, badLines };
}

/**
 * Analyze an in-memory sequence of parsed sessions (primarily for unit tests and evals).
 * @param sessions - array of session event arrays.
 * @param options - optional filter flags.
 * @returns aggregated zero-PII telemetry report.
 */
export function analyzeSessionList(
  sessions: readonly (readonly SessionEventRecord[])[],
  options: TelemetryOptions = {},
): TelemetryReport {
  const days = options.days ?? 0;
  const limit = options.limit ?? 0;
  const kagariOnly = options.kagariOnly === true;
  const acc = createAccumulator();
  const sliced = limit > 0 ? sessions.slice(0, limit) : sessions;
  for (const events of sliced) {
    accumulateSession(acc, events, kagariOnly);
  }
  return finalizeReport(acc, sessions.length, { days, limit, kagariOnly });
}

/** Discover `.jsonl` and `.jsonl.zstd` session files under `rootDir` (max depth 3). */
function discoverSessionFiles(
  rootDir: string,
  minMtimeMs: number,
): { readonly filePath: string; readonly mtimeMs: number }[] {
  const found: { readonly filePath: string; readonly mtimeMs: number }[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (
        entry.isFile() &&
        (entry.name.endsWith(".jsonl.zstd") || entry.name.endsWith(".jsonl"))
      ) {
        try {
          const st = statSync(fullPath);
          if (minMtimeMs === 0 || st.mtimeMs >= minMtimeMs) {
            found.push({ filePath: fullPath, mtimeMs: st.mtimeMs });
          }
        } catch {
          // File disappeared between readdir and stat.
        }
      }
    }
  };
  walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found;
}

/**
 * Scan a DSH `sessions-jsonl` directory read-only and compute a zero-PII telemetry report.
 * @param rootDir - path to a DSH `sessions-jsonl` directory (or any directory of `.jsonl`/`.jsonl.zstd` logs).
 * @param options - time window, limit, and Kagari-only filters.
 * @returns aggregated telemetry report.
 */
export function analyzeSessionsDir(
  rootDir: string,
  options: TelemetryOptions = {},
): TelemetryReport {
  const days = typeof options.days === "number" && options.days > 0 ? options.days : 0;
  const limit = typeof options.limit === "number" && options.limit > 0 ? options.limit : 0;
  const kagariOnly = options.kagariOnly === true;
  const nowMs = options.nowMs ?? Date.now();
  const minMtimeMs = days > 0 ? nowMs - days * 86_400_000 : 0;

  const files = discoverSessionFiles(rootDir, minMtimeMs);
  const selected = limit > 0 ? files.slice(0, limit) : files;
  const acc = createAccumulator();

  for (const file of selected) {
    try {
      const text = readSessionJsonlText(file.filePath);
      const { events } = parseSessionJsonl(text);
      if (events.length === 0) continue;
      accumulateSession(acc, events, kagariOnly);
    } catch {
      acc.parseErrors += 1;
    }
  }

  return finalizeReport(acc, files.length, { days, limit, kagariOnly });
}

export interface MetricDelta {
  readonly metric: string;
  readonly baseline: number | null;
  readonly current: number | null;
  readonly delta: number | null;
}

/**
 * Compare a current telemetry report against a saved baseline report.
 * @param baseline - previous report snapshot.
 * @param current - new report snapshot.
 * @returns key metric deltas for regression tracking.
 */
export function diffTelemetryReports(
  baseline: TelemetryReport,
  current: TelemetryReport,
): readonly MetricDelta[] {
  const pair = (metric: string, b: number | null, c: number | null): MetricDelta => ({
    metric,
    baseline: b,
    current: c,
    delta: b !== null && c !== null ? Math.round((c - b) * 10_000) / 10_000 : null,
  });

  const codeStructRate = (r: TelemetryReport): number | null => {
    const cs = r.tools.exploration.codeStructureOutline + r.tools.exploration.codeStructureSearch;
    const denom = cs + r.tools.exploration.grepCalls + r.tools.exploration.bashExploreCalls;
    return ratio(cs, denom);
  };

  return [
    pair("kvCache.warmHitRate", baseline.kvCache.warmHitRate, current.kvCache.warmHitRate),
    pair("kvCache.overallHitRate", baseline.kvCache.overallHitRate, current.kvCache.overallHitRate),
    pair("context.spillRate", baseline.context.spillRate, current.context.spillRate),
    pair("tools.errorRate", baseline.tools.errorRate, current.tools.errorRate),
    pair(
      "tools.toolSearch.hitRate",
      baseline.tools.toolSearch.hitRate,
      current.tools.toolSearch.hitRate,
    ),
    pair("tools.exploration.codeStructureShare", codeStructRate(baseline), codeStructRate(current)),
    pair(
      "verification.unverifiedFinishRate",
      baseline.verification.unverifiedFinishRate,
      current.verification.unverifiedFinishRate,
    ),
    pair("guards.thrash.total", baseline.guards.thrash.total, current.guards.thrash.total),
    pair(
      "guards.turnGuard.activeWorkNudges",
      baseline.guards.turnGuard.activeWorkNudges,
      current.guards.turnGuard.activeWorkNudges,
    ),
  ];
}

function fmtPct(value: number | null): string {
  if (value === null) return "n/a";
  return `${(value * 100).toFixed(1)}%`;
}

function fmtNum(value: number): string {
  return value.toLocaleString("en-US");
}

function fmtTopMap(record: Record<string, number>, max = 8): string {
  const entries = Object.entries(record).slice(0, max);
  if (entries.length === 0) return "(none)";
  return entries.map(([k, v]) => `${k}=${v}`).join(", ");
}

/**
 * Render a human-readable Markdown/terminal summary of a telemetry report.
 * @param report - computed telemetry report.
 * @param baseline - optional baseline report to append a regression diff table.
 * @returns formatted summary text.
 */
export function formatTelemetryReport(report: TelemetryReport, baseline?: TelemetryReport): string {
  const lines: string[] = [];
  const { corpus, kvCache, context, tools, guards, verification, delegation } = report;

  lines.push("# Kagari Harness Telemetry Report");
  lines.push(
    `Window: ${report.filter.days > 0 ? `last ${report.filter.days}d` : "all time"} | ` +
      `Sessions: ${fmtNum(corpus.sessionsAnalyzed)} (${fmtNum(corpus.rootSessions)} root, ${fmtNum(corpus.subagentSessions)} subagent; discovered ${fmtNum(corpus.filesDiscovered)}) | ` +
      `Turns: ${fmtNum(corpus.totalTurns)} | Steps: ${fmtNum(corpus.totalSteps)} | LLM retries: ${fmtNum(corpus.llmRetries)}`,
  );
  lines.push("");

  lines.push("## 1. KV-Cache & Context Health");
  lines.push(
    `- Cache hit rate: **${fmtPct(kvCache.warmHitRate)}** warm (steps>1, ${fmtNum(kvCache.warmStepsWithUsage)} steps) / **${fmtPct(kvCache.overallHitRate)}** overall (${fmtNum(kvCache.stepsWithUsage)} steps)`,
  );
  lines.push(
    `- Tokens: input=${fmtNum(kvCache.totalInputTokens)}, cache_read=${fmtNum(kvCache.totalCacheReadTokens)}, output=${fmtNum(kvCache.totalOutputTokens)}`,
  );
  lines.push(
    `- Compaction: micro-compact=${fmtNum(context.microCompactCount)} (${fmtNum(context.microCompactShadowedTokens)} tok), full-compact=${fmtNum(context.fullCompactCount)} (${fmtNum(context.fullCompactShadowedTokens)} tok)`,
  );
  lines.push(
    `- Spill: ${fmtNum(context.spillCount)} (${fmtPct(context.spillRate)} of tool calls, ${fmtNum(context.totalSpilledBytes)} omitted bytes)`,
  );
  lines.push("");

  lines.push("## 2. Tool Surface & Code Exploration");
  lines.push(
    `- Tool calls: ${fmtNum(tools.totalCalls)} total, ${fmtNum(tools.totalErrors)} errors (${fmtPct(tools.errorRate)})`,
  );
  const topTools = Object.entries(tools.byTool)
    .slice(0, 12)
    .map(
      ([name, s]) =>
        `${name}=${s.calls}(err:${s.errors}${s.spills > 0 ? `,spill:${s.spills}` : ""})`,
    )
    .join(", ");
  lines.push(`- Top tools: ${topTools || "(none)"}`);
  lines.push(
    `- tool_search: ${tools.toolSearch.totalCalls} calls (listOnly=${tools.toolSearch.listOnlyCalls}, hit=${tools.toolSearch.hitCalls}, alreadyActive=${tools.toolSearch.alreadyActiveCalls}, zeroHit=${tools.toolSearch.zeroHitCalls}, hitRate=${fmtPct(tools.toolSearch.hitRate)})`,
  );
  lines.push(`  - Activated tools: ${fmtTopMap(tools.toolSearch.activatedTools, 12)}`);
  const csTotal = tools.exploration.codeStructureOutline + tools.exploration.codeStructureSearch;
  lines.push(
    `- Exploration mix: code_structure=${csTotal} (outline=${tools.exploration.codeStructureOutline}, search=${tools.exploration.codeStructureSearch}, zeroHit=${tools.exploration.codeStructureZeroHit}, err=${tools.exploration.codeStructureErrors}), lsp=${tools.exploration.lspCalls}, grep=${tools.exploration.grepCalls}, read=${tools.exploration.readCalls}, bash_explore=${tools.exploration.bashExploreCalls}/${tools.exploration.bashTotalCalls}`,
  );
  lines.push("");

  lines.push("## 3. Harness Guards");
  lines.push(
    `- thrash-guard: ${guards.thrash.total} fires (toolError=${guards.thrash.toolError}, cmdFail=${guards.thrash.cmdFail}, editFail=${guards.thrash.editFail}, busyPoll=${guards.thrash.busyPoll}, escalationHint=${guards.thrash.escalationHint})`,
  );
  lines.push(
    `- admission: forbidden=${guards.admission.forbidden} [${fmtTopMap(guards.admission.forbiddenByRule)}], held=${guards.admission.held} [${fmtTopMap(guards.admission.heldByRule)}], bypass=${guards.admission.bypassCalls} (accepted=${guards.admission.bypassAccepted}, rejected=${guards.admission.bypassRejected})`,
  );
  lines.push(
    `- turn-guard: activeWork=${guards.turnGuard.activeWorkNudges}, unverifiedEdit=${guards.turnGuard.unverifiedEditNudges}`,
  );
  lines.push(
    `- watchdog: streamStallCancels=${guards.watchdog.streamStallCancels}, cancelIneffective=${guards.watchdog.cancelIneffective}, monitorReminders=${guards.watchdog.monitorReminders}, jobAlerts=${guards.watchdog.jobAlerts}`,
  );
  lines.push("");

  lines.push("## 4. Verification-First Hygiene & Delegation");
  lines.push(
    `- Code-edit turns: ${fmtNum(verification.turnsWithCodeEdits)} total, ${fmtNum(verification.turnsVerifiedAfterEdit)} verified, ${fmtNum(verification.turnsEndedUnverified)} ended unverified (**${fmtPct(verification.unverifiedFinishRate)}**)`,
  );
  lines.push(
    `- Delegation: ${fmtNum(delegation.spawnCalls)} spawns [${fmtTopMap(delegation.byRole)}] | Child providers: ${fmtTopMap(delegation.childDescriptorsByProvider)}`,
  );

  if (baseline !== undefined) {
    lines.push("");
    lines.push("## 5. Baseline Diff");
    for (const row of diffTelemetryReports(baseline, report)) {
      const bStr = row.baseline === null ? "n/a" : String(row.baseline);
      const cStr = row.current === null ? "n/a" : String(row.current);
      const dStr = row.delta === null ? "n/a" : `${row.delta >= 0 ? "+" : ""}${row.delta}`;
      lines.push(`- ${row.metric}: ${bStr} -> ${cStr} (${dStr})`);
    }
  }

  return lines.join("\n");
}
