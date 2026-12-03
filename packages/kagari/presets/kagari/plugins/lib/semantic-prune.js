/**
 * Pure semantic tool-result pruning helpers (Unicode code-point safe).
 *
 * 中文说明：供 `kagari-micro-compact` 使用的语义剪枝纯函数（纳入 `lib/*.js` 100% 严格 `checkJs`）：
 * - 按工具语义区别折叠较早的大块输出（`read`/`code_structure` 折叠为单行位置指针，
 *   `grep`/`glob` 保留头 512 字符 + 命中统计，`kanon_search`/`mnemon_recall` 保留全部命中
 *   路径/记忆 ID 标题行并去掉冗长摘要体，`bash`/`job_output` 保留头 512 + 尾 1024 报错栈）；
 * - 强制完整保留 DSH `spill-policy` 生成的落盘恢复路径行，避免折叠后丢掉原始大文件指针；
 * - 严格按 Unicode 码点切片，不破坏代理对，且保证每次剪枝结果严格变小。
 */

/**
 * @typedef {{ type: string, text?: string, [key: string]: unknown }} ContentBlockLike
 * @typedef {{
 *   toolName?: string,
 *   args?: Record<string, unknown>,
 *   isError?: boolean,
 * }} ToolMetaLike
 * @typedef {{
 *   thresholdChars: number,
 *   searchHeadChars: number,
 *   bashHeadChars: number,
 *   bashTailChars: number,
 *   defaultHeadChars: number,
 *   defaultTailChars: number,
 * }} SemanticPruneConfig
 */

export const PRUNE_MARKER = "\n\n[... tool result pruned ...]\n\n";

/** @type {Readonly<SemanticPruneConfig>} */
export const DEFAULT_PRUNE_CONFIG = Object.freeze({
  thresholdChars: 2048,
  searchHeadChars: 512,
  bashHeadChars: 512,
  bashTailChars: 1024,
  defaultHeadChars: 1024,
  defaultTailChars: 512,
});

const SPILL_LINE = /\(Omitted\s+\d+\s+bytes\.\s+Full formatted result stored at:[^\n]+\)/gu;

/**
 * Count Unicode code points in a string.
 * @param {string} text
 * @returns {number}
 */
export function codePointLength(text) {
  let count = 0;
  for (const _cp of text) count += 1;
  return count;
}

/**
 * Measure combined Unicode code-point length across text blocks (non-text blocks cost 0).
 * @param {readonly ContentBlockLike[]} blocks
 * @returns {number}
 */
export function measureContent(blocks) {
  let chars = 0;
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      chars += codePointLength(block.text);
    }
  }
  return chars;
}

/**
 * Extract all DSH spill-policy recovery notice lines from combined text.
 * @param {string} text
 * @returns {string[]}
 */
export function extractSpillLines(text) {
  const matches = text.match(SPILL_LINE);
  if (matches === null) return [];
  return [...new Set(matches)];
}

/**
 * Slice head and tail Unicode code points cleanly.
 * @param {string} text
 * @param {number} headChars
 * @param {number} tailChars
 * @returns {string}
 */
function sliceHeadTail(text, headChars, tailChars) {
  const points = Array.from(text);
  const head = headChars > 0 ? points.slice(0, headChars).join("") : "";
  const tail = tailChars > 0 ? points.slice(Math.max(headChars, points.length - tailChars)).join("") : "";
  return `${head}${PRUNE_MARKER}${tail}`;
}

/**
 * Build a compact 1-line pointer for old `read` / `code_structure` results.
 * @param {string} toolName
 * @param {Record<string, unknown> | undefined} args
 * @param {number} totalChars
 * @returns {string}
 */
function locatorSummary(toolName, args, totalChars) {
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

/**
 * Compact memory/knowledge search output (`kanon_search` / `mnemon_recall`) by
 * keeping pointer/header lines (paths, titles, IDs) and dropping verbose snippet
 * lines so older lookups retain their recovery pointers in minimal tokens.
 * @param {string} toolName
 * @param {string} combined
 * @param {number} maxChars
 * @param {number} totalChars
 * @returns {string}
 */
function pruneMemorySearch(toolName, combined, maxChars, totalChars) {
  const lines = combined.split(/\r?\n/u);
  const kept = [];
  let chars = 0;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith(">")) continue;
    const clipped = codePointLength(trimmed) > 180 ? `${Array.from(trimmed).slice(0, 179).join("")}…` : trimmed;
    if (kept.length > 0 && chars + clipped.length + 1 > maxChars) break;
    kept.push(clipped);
    chars += clipped.length + 1;
  }
  const body = kept.length > 0 ? kept.join("\n") : Array.from(combined).slice(0, maxChars).join("");
  return `${body}\n[... pruned ${toolName} snippets (${totalChars} chars) — re-run or read matched path if needed ...]`;
}

/**
 * Semantically prune one tool result's content blocks while preserving non-text blocks
 * and any spill recovery notice lines. Returns `null` when content is within budget or
 * cannot be strictly shrunk.
 * @param {readonly ContentBlockLike[]} blocks
 * @param {ToolMetaLike} [meta]
 * @param {Partial<SemanticPruneConfig>} [overrides]
 * @returns {ContentBlockLike[] | null}
 */
export function pruneContentByTool(blocks, meta = {}, overrides = {}) {
  /** @type {SemanticPruneConfig} */
  const cfg = { ...DEFAULT_PRUNE_CONFIG, ...overrides };
  const totalChars = measureContent(blocks);
  if (totalChars <= cfg.thresholdChars) return null;

  /** @type {string[]} */
  const textParts = [];
  /** @type {ContentBlockLike[]} */
  const nonText = [];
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

  let summary;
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
