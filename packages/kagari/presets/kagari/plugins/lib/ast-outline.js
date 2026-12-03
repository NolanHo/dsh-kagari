/**
 * Pure AST outline, Repo Map ranking, and ast-grep rule helpers.
 *
 * 中文说明：供 `code_structure` 工具复用的纯函数层（纳入 `lib/*.js` 100% `checkJs`）：
 * - 维护语言扩展名、别名与多文档 `ast-grep scan --inline-rules` 声明规则表；
 * - 严格基于 `byteOffset` 包含关系用栈构建真实 AST 父子嵌套树（不靠行号猜归属）；
 * - 清洗多行签名、识别导出符号、按重要度排序目录 Repo Map 并按行数硬裁剪。
 */

/**
 * @typedef {object} AstMatchLike
 * @property {string} file
 * @property {string} text
 * @property {string} [lines]
 * @property {string} [ruleId]
 * @property {string} [language]
 * @property {{
 *   byteOffset: { start: number, end: number },
 *   start: { line: number, column: number },
 *   end: { line: number, column: number },
 * }} range
 */

/**
 * @typedef {object} OutlineNode
 * @property {string} kind
 * @property {string} signature
 * @property {number} startLine
 * @property {number} endLine
 * @property {number} byteStart
 * @property {number} byteEnd
 * @property {boolean} exported
 * @property {OutlineNode[]} children
 */

/**
 * @typedef {object} LangSpec
 * @property {string} id
 * @property {string} astGrepLang
 * @property {readonly string[]} extensions
 * @property {readonly string[]} aliases
 * @property {string} inlineRules
 */

/**
 * Build a multi-document `ast-grep scan --inline-rules` YAML string from rule pairs.
 * @param {string} language
 * @param {readonly [string, readonly string[]][]} groups
 * @returns {string}
 */
function buildRules(language, groups) {
  return groups
    .map(([id, kinds]) => {
      if (kinds.length === 1) {
        return `id: ${id}\nlanguage: ${language}\nrule:\n  kind: ${kinds[0]}`;
      }
      const items = kinds.map((k) => `    - kind: ${k}`).join("\n");
      return `id: ${id}\nlanguage: ${language}\nrule:\n  any:\n${items}`;
    })
    .join("\n---\n");
}

/**
 * Build a TS/TSX/JS multi-document `ast-grep scan --inline-rules` YAML string.
 * Captures classes, function declarations, methods, types, AND top-level/exported
 * arrow functions or function expressions (`export const Foo = (...) => ...`).
 * @param {string} language
 * @param {boolean} includeTypes
 * @returns {string}
 */
function buildJsTsRules(language, includeTypes) {
  const docs = [
    includeTypes
      ? `id: class\nlanguage: ${language}\nrule:\n  any:\n    - kind: class_declaration\n    - kind: abstract_class_declaration`
      : `id: class\nlanguage: ${language}\nrule:\n  kind: class_declaration`,
    [
      "id: fn",
      `language: ${language}`,
      "rule:",
      "  any:",
      "    - kind: function_declaration",
      "    - all:",
      "        - kind: lexical_declaration",
      "        - inside:",
      "            any:",
      "              - kind: program",
      "              - kind: export_statement",
      "        - has:",
      "            kind: variable_declarator",
      "            has:",
      "              any:",
      "                - kind: arrow_function",
      "                - kind: function_expression",
    ].join("\n"),
    `id: method\nlanguage: ${language}\nrule:\n  kind: method_definition`,
  ];
  if (includeTypes) {
    docs.push(
      `id: type\nlanguage: ${language}\nrule:\n  any:\n    - kind: interface_declaration\n    - kind: type_alias_declaration\n    - kind: enum_declaration`,
    );
  }
  return docs.join("\n---\n");
}

/** @type {readonly LangSpec[]} */
export const LANG_SPECS = Object.freeze([
  Object.freeze({
    id: "ts",
    astGrepLang: "TypeScript",
    extensions: Object.freeze([".ts", ".mts", ".cts"]),
    aliases: Object.freeze(["ts", "typescript"]),
    inlineRules: buildJsTsRules("TypeScript", true),
  }),
  Object.freeze({
    id: "tsx",
    astGrepLang: "Tsx",
    extensions: Object.freeze([".tsx"]),
    aliases: Object.freeze(["tsx"]),
    inlineRules: buildJsTsRules("Tsx", true),
  }),
  Object.freeze({
    id: "js",
    astGrepLang: "JavaScript",
    extensions: Object.freeze([".js", ".jsx", ".mjs", ".cjs"]),
    aliases: Object.freeze(["js", "jsx", "javascript"]),
    inlineRules: buildJsTsRules("JavaScript", false),
  }),
  Object.freeze({
    id: "py",
    astGrepLang: "Python",
    extensions: Object.freeze([".py", ".pyi"]),
    aliases: Object.freeze(["py", "python"]),
    inlineRules: buildRules("Python", [
      ["class", ["class_definition"]],
      ["fn", ["function_definition"]],
    ]),
  }),
  Object.freeze({
    id: "rs",
    astGrepLang: "Rust",
    extensions: Object.freeze([".rs"]),
    aliases: Object.freeze(["rs", "rust"]),
    inlineRules: buildRules("Rust", [
      ["type", ["struct_item", "enum_item", "trait_item", "type_item"]],
      ["class", ["impl_item", "mod_item"]],
      ["fn", ["function_item"]],
    ]),
  }),
  Object.freeze({
    id: "go",
    astGrepLang: "Go",
    extensions: Object.freeze([".go"]),
    aliases: Object.freeze(["go", "golang"]),
    inlineRules: buildRules("Go", [
      ["type", ["type_spec"]],
      ["fn", ["function_declaration"]],
      ["method", ["method_declaration"]],
    ]),
  }),
  Object.freeze({
    id: "c",
    astGrepLang: "C",
    extensions: Object.freeze([".c", ".h"]),
    aliases: Object.freeze(["c"]),
    inlineRules: buildRules("C", [
      ["type", ["struct_specifier", "enum_specifier", "type_definition"]],
      ["fn", ["function_definition"]],
    ]),
  }),
  Object.freeze({
    id: "cpp",
    astGrepLang: "Cpp",
    extensions: Object.freeze([".cc", ".cpp", ".cxx", ".hpp", ".hh"]),
    aliases: Object.freeze(["cpp", "cxx", "c++"]),
    inlineRules: buildRules("Cpp", [
      ["class", ["class_specifier", "struct_specifier"]],
      ["type", ["enum_specifier", "alias_declaration"]],
      ["fn", ["function_definition"]],
    ]),
  }),
  Object.freeze({
    id: "java",
    astGrepLang: "Java",
    extensions: Object.freeze([".java"]),
    aliases: Object.freeze(["java"]),
    inlineRules: buildRules("Java", [
      ["class", ["class_declaration", "interface_declaration", "enum_declaration"]],
      ["method", ["method_declaration", "constructor_declaration"]],
    ]),
  }),
]);

/**
 * Resolve a language spec by file extension (e.g. `.ts`).
 * @param {string} ext
 * @returns {LangSpec | undefined}
 */
export function langByExtension(ext) {
  const lower = ext.toLowerCase();
  return LANG_SPECS.find((spec) => spec.extensions.includes(lower));
}

/**
 * Resolve a language spec by user-facing alias (e.g. `py`, `ts`, `rust`).
 * @param {string | undefined} raw
 * @returns {LangSpec | undefined}
 */
export function langByAlias(raw) {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase();
  if (key === "") return undefined;
  return LANG_SPECS.find(
    (spec) => spec.aliases.includes(key) || spec.astGrepLang.toLowerCase() === key,
  );
}

/**
 * Find the index of the first body-opening `{` outside parentheses/brackets
 * (so destructured params like `({ label }: { label: string }) => {` keep their full signature).
 * @param {string} text
 * @returns {number}
 */
function findBodyBraceIndex(text) {
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === "{" && parenDepth === 0 && bracketDepth === 0) return i;
  }
  return -1;
}

/**
 * Extract one clean, bounded signature line from an ast-grep match.
 * Merges multi-line parameter lists up to the body-opening `{` or `:` (max 140 chars).
 * @param {AstMatchLike} match
 * @returns {string}
 */
export function extractSignature(match) {
  const source = typeof match.lines === "string" && match.lines !== "" ? match.lines : match.text;
  const rawLines = source.split(/\r?\n/u);
  let acc = "";
  for (let i = 0; i < Math.min(rawLines.length, 6); i += 1) {
    const piece = rawLines[i].trim();
    if (piece === "") continue;
    acc = acc === "" ? piece : `${acc} ${piece}`;
    if (
      findBodyBraceIndex(acc) >= 0 ||
      acc.endsWith(":") ||
      acc.endsWith(";") ||
      acc.length >= 140
    ) {
      break;
    }
  }
  const brace = findBodyBraceIndex(acc);
  if (brace > 0) acc = acc.slice(0, brace).trim();
  if (acc.endsWith(":")) acc = acc.slice(0, -1).trim();
  if (acc.length > 140) return `${acc.slice(0, 137)}...`;
  return acc;
}

/**
 * Heuristic export check per language family for `kind: "exports"` and Repo Map ranking.
 * @param {string} signature
 * @param {string} langId
 * @returns {boolean}
 */
export function isExportedSignature(signature, langId) {
  if (langId === "ts" || langId === "tsx" || langId === "js") {
    return /^export\b/u.test(signature);
  }
  if (langId === "rs") {
    return /^pub(?:\([^)]*\))?\s+/u.test(signature);
  }
  if (langId === "py") {
    const m = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(signature);
    return m !== null && !m[1].startsWith("_");
  }
  if (langId === "go") {
    const m = /^(?:func\s+(?:\([^)]*\)\s*)?|type\s+)([A-Z])/u.exec(signature);
    return m !== null;
  }
  if (langId === "java") {
    return /\bpublic\b/u.test(signature);
  }
  return true;
}

/**
 * Build a true AST parent-child nesting tree from flat ast-grep matches using byteOffset containment.
 * Never guesses hierarchy by line proximity.
 * @param {readonly AstMatchLike[]} matches
 * @param {string} langId
 * @param {{ kind?: string, maxDepth?: number }} [options]
 * @returns {OutlineNode[]}
 */
export function buildAstTree(matches, langId, options = {}) {
  const kindFilter = options.kind ?? "all";
  const maxDepth = options.maxDepth ?? 4;

  // Sort by byteStart asc, then wider spans first (parent before child).
  const sorted = [...matches].sort((a, b) => {
    const dStart = a.range.byteOffset.start - b.range.byteOffset.start;
    if (dStart !== 0) return dStart;
    return b.range.byteOffset.end - a.range.byteOffset.end;
  });

  /** @type {OutlineNode[]} */
  const roots = [];
  /** @type {OutlineNode[]} */
  const stack = [];
  /** @type {Set<string>} */
  const seenSpans = new Set();

  for (const match of sorted) {
    const byteStart = match.range.byteOffset.start;
    const byteEnd = match.range.byteOffset.end;
    const spanKey = `${byteStart}:${byteEnd}`;
    if (seenSpans.has(spanKey)) continue;
    seenSpans.add(spanKey);

    const signature = extractSignature(match);
    if (signature === "") continue;

    /** @type {OutlineNode} */
    const node = {
      kind: match.ruleId ?? "symbol",
      signature,
      startLine: match.range.start.line + 1,
      endLine: match.range.end.line + 1,
      byteStart,
      byteEnd,
      exported: isExportedSignature(signature, langId),
      children: [],
    };

    while (stack.length > 0 && stack[stack.length - 1].byteEnd < byteEnd) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].children.push(node);
    }
    stack.push(node);
  }

  /**
   * Filter nodes by `kind` and prune beyond `maxDepth`.
   * @param {readonly OutlineNode[]} list
   * @param {number} depth
   * @returns {OutlineNode[]}
   */
  function filterTree(list, depth) {
    /** @type {OutlineNode[]} */
    const out = [];
    for (const node of list) {
      const keptChildren = depth < maxDepth ? filterTree(node.children, depth + 1) : [];
      const selfMatches =
        kindFilter === "all" ||
        (kindFilter === "exports" && node.exported) ||
        (kindFilter === "functions" && (node.kind === "fn" || node.kind === "method")) ||
        (kindFilter === "classes" && node.kind === "class") ||
        (kindFilter === "types" && node.kind === "type");
      if (selfMatches) {
        out.push({ ...node, children: keptChildren });
      } else if (keptChildren.length > 0) {
        out.push(...keptChildren);
      }
    }
    return out;
  }

  return filterTree(roots, 1);
}

/**
 * Count total nodes in an outline tree.
 * @param {readonly OutlineNode[]} nodes
 * @returns {number}
 */
export function countNodes(nodes) {
  let total = 0;
  for (const node of nodes) {
    total += 1 + countNodes(node.children);
  }
  return total;
}

/**
 * Render one file's AST outline with indentation and a hard line budget.
 * @param {string} relPath
 * @param {string} langId
 * @param {readonly OutlineNode[]} nodes
 * @param {number} maxLines
 * @returns {{ text: string, totalSymbols: number, truncated: boolean }}
 */
export function formatFileOutline(relPath, langId, nodes, maxLines) {
  const totalSymbols = countNodes(nodes);
  const lines = [`${relPath} (${langId}, ${totalSymbols} symbols)`];
  let truncated = false;

  /**
   * @param {readonly OutlineNode[]} list
   * @param {number} indent
   */
  function visit(list, indent) {
    for (const node of list) {
      if (lines.length >= maxLines - 1) {
        truncated = true;
        return;
      }
      const pad = "  ".repeat(indent);
      const range =
        node.startLine === node.endLine
          ? `L${node.startLine}`
          : `L${node.startLine}-${node.endLine}`;
      lines.push(`${pad}${range.padEnd(10)} ${node.kind.padEnd(6)} ${node.signature}`);
      if (node.children.length > 0) visit(node.children, indent + 1);
      if (truncated) return;
    }
  }

  visit(nodes, 0);
  if (totalSymbols === 0) lines.push("  (no top-level declarations matched)");
  if (truncated) {
    lines.push(
      `... (truncated at ${maxLines} lines; narrow with kind="exports" or read specific line ranges)`,
    );
  }
  return { text: lines.join("\n"), totalSymbols, truncated };
}

/**
 * Priority score for directory Repo Map ranking (entry files and export-rich files first).
 * @param {{ relPath: string, nodes: readonly OutlineNode[] }} entry
 * @returns {number}
 */
function repoMapScore(entry) {
  let exported = 0;
  for (const n of entry.nodes) {
    if (n.exported) exported += 1;
  }
  const base = entry.relPath.split("/").pop() ?? "";
  const isEntry =
    base === "index.ts" ||
    base === "index.js" ||
    base === "main.rs" ||
    base === "lib.rs" ||
    base === "mod.rs" ||
    base === "__init__.py" ||
    base === "main.go";
  return exported * 10 + entry.nodes.length + (isEntry ? 15 : 0);
}

/**
 * Render a directory Repo Map ranked by export density within `maxLines`.
 * @param {readonly { relPath: string, langId: string, nodes: readonly OutlineNode[] }[]} entries
 * @param {{ rootLabel: string, maxLines: number, totalScannedFiles: number, scanCapped: boolean }} opts
 * @returns {{ text: string, filesShown: number, totalFiles: number, truncated: boolean }}
 */
export function formatRepoMap(entries, opts) {
  const ranked = [...entries].sort((a, b) => {
    const diff = repoMapScore(b) - repoMapScore(a);
    return diff !== 0 ? diff : a.relPath.localeCompare(b.relPath);
  });

  const lines = [
    `Repo map: ${opts.rootLabel} (${ranked.length} files with symbols / ${opts.totalScannedFiles} scanned${opts.scanCapped ? ", scan capped" : ""})`,
  ];
  let filesShown = 0;
  let truncated = false;

  for (const entry of ranked) {
    if (lines.length >= opts.maxLines - 2) {
      truncated = true;
      break;
    }
    filesShown += 1;
    lines.push("", `${entry.relPath} (${entry.langId})`);
    const topNodes = entry.nodes;
    const exportedOnly = topNodes.filter((n) => n.exported);
    const chosen = exportedOnly.length > 0 ? exportedOnly : topNodes;
    const perFileCap = 12;
    let shownInFile = 0;
    for (const node of chosen) {
      if (lines.length >= opts.maxLines - 2 || shownInFile >= perFileCap) {
        if (shownInFile < chosen.length) {
          lines.push(`  ... (+${chosen.length - shownInFile} more symbols)`);
        }
        break;
      }
      const range =
        node.startLine === node.endLine
          ? `L${node.startLine}`
          : `L${node.startLine}-${node.endLine}`;
      lines.push(`  ${range.padEnd(10)} ${node.kind.padEnd(6)} ${node.signature}`);
      shownInFile += 1;
    }
  }

  if (truncated) {
    lines.push(
      "",
      `... (${ranked.length - filesShown} more files omitted; call code_structure on a subdirectory or specific file for full details)`,
    );
  }
  return { text: lines.join("\n"), filesShown, totalFiles: ranked.length, truncated };
}
