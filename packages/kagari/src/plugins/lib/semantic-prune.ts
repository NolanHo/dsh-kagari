/**
 * Pure semantic tool-result pruning helpers (Unicode code-point safe).
 * @module plugins/lib/semantic-prune
 */
import type { ContentBlockLike } from "../../types/dsh.ts";

export interface ToolMetaLike {
  readonly toolName?: string;
  readonly args?: Record<string, unknown>;
  readonly isError?: boolean;
}

export interface SemanticPruneConfig {
  readonly thresholdChars: number;
  readonly searchHeadChars: number;
  readonly bashHeadChars: number;
  readonly bashTailChars: number;
  readonly defaultHeadChars: number;
  readonly defaultTailChars: number;
}

export const PRUNE_MARKER = "\n\n[... tool result pruned ...]\n\n";

export const DEFAULT_PRUNE_CONFIG: Readonly<SemanticPruneConfig> = Object.freeze({
  thresholdChars: 2048,
  searchHeadChars: 512,
  bashHeadChars: 512,
  bashTailChars: 1024,
  defaultHeadChars: 1024,
  defaultTailChars: 512,
});

const SPILL_LINE = /\(Omitted\s+\d+\s+bytes\.\s+Full formatted result stored at:[^\n]+\)/gu;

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
  const offset = typeof args?.offset === "number" ? args.offset : undefined;
  const limit = typeof args?.limit === "number" ? args.limit : undefined;
  const action = typeof args?.action === "string" ? `(${args.action})` : "";
  const range =
    offset !== undefined
      ? limit !== undefined
        ? ` L${offset}-${offset + limit}`
        : ` from L${offset}`
      : "";
  return `[pruned ${toolName}${action}: ${path}${range} (${totalChars} chars) — re-read if needed]`;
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
      codePointLength(trimmed) > 180
        ? `${Array.from(trimmed).slice(0, 179).join("")}…`
        : trimmed;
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
  const spillLines = extractSpillLines(combined);
  const toolName = meta.toolName ?? "";

  let summary: string;
  if (toolName === "read" || toolName === "code_structure") {
    summary = locatorSummary(toolName, meta.args, totalChars);
  } else if (toolName === "grep" || toolName === "glob") {
    const lineCount = combined.split(/\r?\n/u).length;
    const head = Array.from(combined).slice(0, cfg.searchHeadChars).join("");
    summary = `${head}\n\n[... pruned ${toolName} output (${lineCount} lines, ${totalChars} chars) — re-run with narrower path/pattern if needed ...]`;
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

  const charsAfter = codePointLength(summary);
  if (charsAfter >= totalChars) return null;

  return [{ type: "text", text: summary }, ...nonText];
}
