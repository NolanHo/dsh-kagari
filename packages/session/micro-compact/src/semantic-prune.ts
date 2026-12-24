/**
 * Pure semantic tool-result pruning helpers (Unicode code-point safe).
 * @module semantic-prune
 */

export interface ContentBlockLike {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface ToolMetaLike {
  readonly toolName?: string;
  readonly args?: Record<string, unknown>;
  readonly isError?: boolean;
  readonly observationPackId?: string;
}

export interface SemanticPruneConfig {
  readonly thresholdChars: number;
  readonly minSavingsChars: number;
  readonly searchHeadChars: number;
  readonly bashHeadChars: number;
  readonly bashTailChars: number;
  readonly defaultHeadChars: number;
  readonly defaultTailChars: number;
}

export const PRUNE_MARKER = "\n\n[... tool result pruned ...]\n\n";

export const DEFAULT_PRUNE_CONFIG: Readonly<SemanticPruneConfig> = Object.freeze({
  thresholdChars: 2048,
  minSavingsChars: 512,
  searchHeadChars: 512,
  bashHeadChars: 256,
  bashTailChars: 512,
  defaultHeadChars: 512,
  defaultTailChars: 256,
});

const SPILL_LINE = /\(Omitted\s+\d+\s+bytes\.\s+Full formatted result stored at:[^\n]+\)/gu;
const EXACT_RECALL_LINE = /\[exact recall:\s*obs_recall\([^\n\]]+\)\]/gu;
const EVIDENCE_RECEIPT_MARKERS = [
  "kagari_evidence_receipt_v1",
  "sol_pi_evidence_receipt_v1",
] as const;

export function isEvidenceReceipt(text: string): boolean {
  for (const marker of EVIDENCE_RECEIPT_MARKERS) {
    if (text.includes(marker)) return true;
  }
  return false;
}

export function formatObservationRecallPointer(observationPackId: string): string {
  return `[exact recall: obs_recall({ id: ${JSON.stringify(observationPackId)}, offset: 0 })]`;
}

function extractRecallLines(text: string): string[] {
  const matches = text.match(EXACT_RECALL_LINE);
  if (matches === null) return [];
  return [...new Set(matches)];
}

export function codePointLength(text: string): number {
  let count = 0;
  for (const _cp of text) count += 1;
  return count;
}

export function measureContent(blocks: readonly ContentBlockLike[]): number {
  let chars = 0;
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      chars += codePointLength(block.text);
    }
  }
  return chars;
}

export function extractSpillLines(text: string): string[] {
  const matches = text.match(SPILL_LINE);
  if (matches === null) return [];
  return [...new Set(matches)];
}

function sliceHeadTail(text: string, headChars: number, tailChars: number): string {
  const points = Array.from(text);
  const head = headChars > 0 ? points.slice(0, headChars).join("") : "";
  const tail =
    tailChars > 0 ? points.slice(Math.max(headChars, points.length - tailChars)).join("") : "";
  return `${head}${PRUNE_MARKER}${tail}`;
}

function locatorSummary(
  toolName: string,
  args: Record<string, unknown> | undefined,
  totalChars: number,
): string {
  const rawPath = args?.path ?? args?.file_path ?? args?.filePath ?? ".";
  const path = typeof rawPath === "string" && rawPath !== "" ? rawPath : ".";
  const startLine =
    typeof args?.start_line === "number"
      ? args.start_line
      : typeof args?.startLine === "number"
        ? args.startLine
        : undefined;
  const endLine =
    typeof args?.end_line === "number"
      ? args.end_line
      : typeof args?.endLine === "number"
        ? args.endLine
        : undefined;
  const offset = typeof args?.offset === "number" ? args.offset : undefined;
  const limit = typeof args?.limit === "number" ? args.limit : undefined;
  const action = typeof args?.action === "string" ? `(${args.action})` : "";
  const range =
    startLine !== undefined
      ? endLine !== undefined
        ? ` L${startLine}-${endLine}`
        : ` from L${startLine}`
      : offset !== undefined
        ? limit !== undefined
          ? ` L${offset}-${offset + limit}`
          : ` from L${offset}`
        : "";
  return `[pruned ${toolName}${action}: ${path}${range} (${totalChars} chars) — re-read if needed]`;
}

function pruneSessionRecall(
  combined: string,
  args: Record<string, unknown> | undefined,
  maxChars: number,
  totalChars: number,
): string {
  const lines = combined.split(/\r?\n/u);
  const kept: string[] = [];
  let chars = 0;
  for (const rawLine of lines) {
    // Session recall renders 3-space-indented body lines under unindented
    // `recall ...`, `expand ...`, `1. seq N · ... · session <id>`, and
    // `<speaker> · seq N` anchor headers.
    if (/^\s{2,}/u.test(rawLine)) continue;
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;
    const isAnchor =
      trimmed.startsWith("recall ") ||
      trimmed.startsWith("expand ") ||
      /^\d+\.\s+seq\s+\d+/u.test(trimmed) ||
      /^(?:user|assistant|presented)\b.*seq\s+\d+/u.test(trimmed) ||
      /\bsession\s+\S+/u.test(trimmed) ||
      /\bseq\s+\d+/u.test(trimmed);
    if (!isAnchor) continue;
    const clipped =
      codePointLength(trimmed) > 200 ? `${Array.from(trimmed).slice(0, 199).join("")}…` : trimmed;
    if (kept.length > 0 && chars + clipped.length + 1 > maxChars) break;
    kept.push(clipped);
    chars += clipped.length + 1;
  }
  const argAnchorParts: string[] = [];
  if (typeof args?.session === "string" && args.session.trim() !== "") {
    argAnchorParts.push(`session ${args.session.trim()}`);
  }
  if (typeof args?.seq === "number") {
    argAnchorParts.push(`seq ${args.seq}`);
  }
  if (typeof args?.query === "string" && args.query.trim() !== "") {
    argAnchorParts.push(`query=${JSON.stringify(args.query.trim().slice(0, 80))}`);
  }
  const header =
    kept.length > 0
      ? kept.join("\n")
      : argAnchorParts.length > 0
        ? `session_recall (${argAnchorParts.join(" · ")})`
        : Array.from(combined).slice(0, Math.min(maxChars, 256)).join("");
  return `${header}\n[... pruned session_recall bodies (${totalChars} chars) — re-run session_recall with session + seq to expand ...]`;
}

function pruneMemorySearch(
  toolName: string,
  combined: string,
  maxChars: number,
  totalChars: number,
): string {
  const lines = combined.split(/\r?\n/u);
  const kept: string[] = [];
  let chars = 0;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith(">")) continue;
    const clipped =
      codePointLength(trimmed) > 180 ? `${Array.from(trimmed).slice(0, 179).join("")}…` : trimmed;
    if (kept.length > 0 && chars + clipped.length + 1 > maxChars) break;
    kept.push(clipped);
    chars += clipped.length + 1;
  }
  const body = kept.length > 0 ? kept.join("\n") : Array.from(combined).slice(0, maxChars).join("");
  return `${body}\n[... pruned ${toolName} snippets (${totalChars} chars) — re-run or read matched path if needed ...]`;
}

export function pruneContentByTool(
  blocks: readonly ContentBlockLike[],
  meta: ToolMetaLike = {},
  overrides: Partial<SemanticPruneConfig> = {},
): ContentBlockLike[] | null {
  const cfg: SemanticPruneConfig = { ...DEFAULT_PRUNE_CONFIG, ...overrides };
  const totalChars = measureContent(blocks);
  if (totalChars <= cfg.thresholdChars) return null;

  const textParts: string[] = [];
  const nonText: ContentBlockLike[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else {
      nonText.push(block);
    }
  }
  const combined = textParts.join("\n");
  if (isEvidenceReceipt(combined)) return null;
  const spillLines = extractSpillLines(combined);
  const existingRecallLines = extractRecallLines(combined);
  const toolName = meta.toolName ?? "";

  let summary: string;
  if (toolName === "read" || toolName === "code_structure") {
    summary = locatorSummary(toolName, meta.args, totalChars);
  } else if (toolName === "web_fetch") {
    const rawUrl = meta.args?.url ?? meta.args?.uri;
    const url = typeof rawUrl === "string" && rawUrl.trim() !== "" ? `: ${rawUrl.trim()}` : "";
    summary = `[pruned web_fetch${url} (${totalChars} chars) — re-fetch if needed]`;
  } else if (toolName === "web_search") {
    const lineCount = combined.split(/\r?\n/u).length;
    const rawQueries = meta.args?.queries;
    const queries = Array.isArray(rawQueries)
      ? rawQueries
          .filter((item): item is string => typeof item === "string" && item.trim() !== "")
          .map((item) => item.trim())
      : [];
    let rawText = "";
    if (queries.length > 0) {
      rawText = queries.join("; ");
    } else {
      const rawQuery = meta.args?.query ?? meta.args?.q;
      if (typeof rawQuery === "string" && rawQuery.trim() !== "") {
        rawText = rawQuery.trim();
      }
    }
    const bounded =
      codePointLength(rawText) > 120 ? `${Array.from(rawText).slice(0, 119).join("")}…` : rawText;
    const query = bounded !== "" ? `: ${JSON.stringify(bounded)}` : "";
    summary = `[pruned web_search${query} (${lineCount} lines, ${totalChars} chars) — re-run if needed]`;
  } else if (toolName === "list_agents") {
    const lineCount = combined.split(/\r?\n/u).length;
    const rawAgent = meta.args?.agent;
    const target =
      typeof rawAgent === "string" && rawAgent.trim() !== "" ? `(${rawAgent.trim()})` : "";
    summary = `[pruned list_agents${target} (${lineCount} lines, ${totalChars} chars) — call list_agents for current status]`;
  } else if (toolName === "job_list") {
    const lineCount = combined.split(/\r?\n/u).length;
    const rawStatus = meta.args?.status;
    const status =
      typeof rawStatus === "string" && rawStatus.trim() !== "" ? ` status=${rawStatus.trim()}` : "";
    summary = `[pruned job_list${status} (${lineCount} lines, ${totalChars} chars) — call job_list for current jobs]`;
  } else if (toolName === "grep" || toolName === "glob") {
    const lineCount = combined.split(/\r?\n/u).length;
    const head = Array.from(combined).slice(0, cfg.searchHeadChars).join("");
    summary = `${head}\n\n[... pruned ${toolName} output (${lineCount} lines, ${totalChars} chars) — re-run with narrower path/pattern if needed ...]`;
  } else if (toolName === "session_recall") {
    summary = pruneSessionRecall(combined, meta.args, cfg.searchHeadChars * 2, totalChars);
  } else if (toolName === "kanon_search" || toolName === "mnemon_recall") {
    summary = pruneMemorySearch(toolName, combined, cfg.searchHeadChars * 2, totalChars);
  } else if (toolName === "bash" || toolName === "job_output") {
    summary = sliceHeadTail(combined, cfg.bashHeadChars, cfg.bashTailChars);
  } else {
    summary = sliceHeadTail(combined, cfg.defaultHeadChars, cfg.defaultTailChars);
  }

  for (const spill of spillLines) {
    if (!summary.includes(spill)) {
      summary = `${summary}\n${spill}`;
    }
  }

  const observationPackId =
    typeof meta.observationPackId === "string" ? meta.observationPackId.trim() : "";
  if (observationPackId !== "") {
    const recallLine = formatObservationRecallPointer(observationPackId);
    if (!summary.includes(recallLine)) {
      summary = `${summary}\n${recallLine}`;
    }
  } else {
    for (const recallLine of existingRecallLines) {
      if (!summary.includes(recallLine)) {
        summary = `${summary}\n${recallLine}`;
      }
    }
  }

  const charsAfter = codePointLength(summary);
  if (charsAfter >= totalChars || totalChars - charsAfter < cfg.minSavingsChars) return null;

  return [{ type: "text", text: summary }, ...nonText];
}
