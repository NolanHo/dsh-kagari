/**
 * Pure AST outline, Repo Map ranking, and ast-grep rule helpers.
 * @module ast-outline
 */

import type { NapiConfig, Rule } from "@ast-grep/napi";

export interface AstMatchLike {
  readonly file: string;
  readonly text: string;
  readonly lines?: string;
  readonly ruleId?: string;
  readonly language?: string;
  readonly range: {
    readonly byteOffset: { readonly start: number; readonly end: number };
    readonly start: { readonly line: number; readonly column: number };
    readonly end: { readonly line: number; readonly column: number };
  };
}

export interface OutlineNode {
  readonly kind: string;
  readonly signature: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly exported: boolean;
  readonly children: OutlineNode[];
}

export interface OutlineRuleSpec {
  readonly id: string;
  readonly config: NapiConfig;
}

export interface LangSpec {
  readonly id: string;
  readonly astGrepLang: string;
  readonly extensions: readonly string[];
  readonly aliases: readonly string[];
  readonly inlineRules: string;
  readonly napiRules: readonly OutlineRuleSpec[];
  readonly combinedNapiRule: NapiConfig;
  readonly ruleIdByNodeKind: ReadonlyMap<string, string>;
}

interface RuleBundle {
  readonly inlineRules: string;
  readonly napiRules: readonly OutlineRuleSpec[];
  readonly combinedNapiRule: NapiConfig;
  readonly ruleIdByNodeKind: ReadonlyMap<string, string>;
}

function buildRuleBundle(
  language: string,
  groups: readonly (readonly [string, readonly string[]])[],
): RuleBundle {
  const inlineRules = groups
    .map(([id, kinds]) => {
      if (kinds.length === 1) {
        return `id: ${id}\nlanguage: ${language}\nrule:\n  kind: ${kinds[0]}`;
      }
      const items = kinds.map((k) => `    - kind: ${k}`).join("\n");
      return `id: ${id}\nlanguage: ${language}\nrule:\n  any:\n${items}`;
    })
    .join("\n---\n");

  const napiRules: OutlineRuleSpec[] = [];
  const allSubrules: Rule[] = [];
  const ruleIdByNodeKind = new Map<string, string>();

  for (const [id, kinds] of groups) {
    const firstKind = kinds[0];
    const config: NapiConfig =
      kinds.length === 1 && firstKind !== undefined
        ? { rule: { kind: firstKind } }
        : { rule: { any: kinds.map((k) => ({ kind: k })) } };
    napiRules.push(Object.freeze({ id, config }));
    for (const kind of kinds) {
      allSubrules.push({ kind });
      ruleIdByNodeKind.set(kind, id);
    }
  }

  return {
    inlineRules,
    napiRules: Object.freeze(napiRules),
    combinedNapiRule: Object.freeze({ rule: { any: allSubrules } }),
    ruleIdByNodeKind,
  };
}

function buildJsTsRuleBundle(language: string, includeTypes: boolean): RuleBundle {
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

  const lexicalFnRule: Rule = {
    all: [
      { kind: "lexical_declaration" },
      {
        inside: {
          any: [{ kind: "program" }, { kind: "export_statement" }],
        },
      },
      {
        has: {
          kind: "variable_declarator",
          has: {
            any: [{ kind: "arrow_function" }, { kind: "function_expression" }],
          },
        },
      },
    ],
  };

  const napiRules: OutlineRuleSpec[] = [
    Object.freeze({
      id: "class",
      config: includeTypes
        ? {
            rule: {
              any: [{ kind: "class_declaration" }, { kind: "abstract_class_declaration" }],
            },
          }
        : { rule: { kind: "class_declaration" } },
    }),
    Object.freeze({
      id: "fn",
      config: {
        rule: {
          any: [{ kind: "function_declaration" }, lexicalFnRule],
        },
      },
    }),
    Object.freeze({
      id: "method",
      config: { rule: { kind: "method_definition" } },
    }),
  ];

  const allSubrules: Rule[] = [
    { kind: "class_declaration" },
    ...(includeTypes ? [{ kind: "abstract_class_declaration" }] : []),
    { kind: "function_declaration" },
    lexicalFnRule,
    { kind: "method_definition" },
  ];

  const ruleIdByNodeKind = new Map<string, string>([
    ["class_declaration", "class"],
    ["function_declaration", "fn"],
    ["lexical_declaration", "fn"],
    ["method_definition", "method"],
  ]);

  if (includeTypes) {
    docs.push(
      `id: type\nlanguage: ${language}\nrule:\n  any:\n    - kind: interface_declaration\n    - kind: type_alias_declaration\n    - kind: enum_declaration`,
    );
    napiRules.push(
      Object.freeze({
        id: "type",
        config: {
          rule: {
            any: [
              { kind: "interface_declaration" },
              { kind: "type_alias_declaration" },
              { kind: "enum_declaration" },
            ],
          },
        },
      }),
    );
    allSubrules.push(
      { kind: "interface_declaration" },
      { kind: "type_alias_declaration" },
      { kind: "enum_declaration" },
    );
    ruleIdByNodeKind.set("abstract_class_declaration", "class");
    ruleIdByNodeKind.set("interface_declaration", "type");
    ruleIdByNodeKind.set("type_alias_declaration", "type");
    ruleIdByNodeKind.set("enum_declaration", "type");
  }

  return {
    inlineRules: docs.join("\n---\n"),
    napiRules: Object.freeze(napiRules),
    combinedNapiRule: Object.freeze({ rule: { any: allSubrules } }),
    ruleIdByNodeKind,
  };
}

export const LANG_SPECS: readonly LangSpec[] = Object.freeze([
  Object.freeze({
    id: "ts",
    astGrepLang: "TypeScript",
    extensions: Object.freeze([".ts", ".mts", ".cts"]),
    aliases: Object.freeze(["ts", "typescript"]),
    ...buildJsTsRuleBundle("TypeScript", true),
  }),
  Object.freeze({
    id: "tsx",
    astGrepLang: "Tsx",
    extensions: Object.freeze([".tsx"]),
    aliases: Object.freeze(["tsx"]),
    ...buildJsTsRuleBundle("Tsx", true),
  }),
  Object.freeze({
    id: "js",
    astGrepLang: "JavaScript",
    extensions: Object.freeze([".js", ".jsx", ".mjs", ".cjs"]),
    aliases: Object.freeze(["js", "jsx", "javascript"]),
    ...buildJsTsRuleBundle("JavaScript", false),
  }),
  Object.freeze({
    id: "py",
    astGrepLang: "Python",
    extensions: Object.freeze([".py", ".pyi"]),
    aliases: Object.freeze(["py", "python"]),
    ...buildRuleBundle("Python", [
      ["class", ["class_definition"]],
      ["fn", ["function_definition"]],
    ]),
  }),
  Object.freeze({
    id: "rs",
    astGrepLang: "Rust",
    extensions: Object.freeze([".rs"]),
    aliases: Object.freeze(["rs", "rust"]),
    ...buildRuleBundle("Rust", [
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
    ...buildRuleBundle("Go", [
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
    ...buildRuleBundle("C", [
      ["type", ["struct_specifier", "enum_specifier", "type_definition"]],
      ["fn", ["function_definition"]],
    ]),
  }),
  Object.freeze({
    id: "cpp",
    astGrepLang: "Cpp",
    extensions: Object.freeze([".cc", ".cpp", ".cxx", ".hpp", ".hh"]),
    aliases: Object.freeze(["cpp", "cxx", "c++"]),
    ...buildRuleBundle("Cpp", [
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
    ...buildRuleBundle("Java", [
      ["class", ["class_declaration", "interface_declaration", "enum_declaration"]],
      ["method", ["method_declaration", "constructor_declaration"]],
    ]),
  }),
]);

export function langByExtension(ext: string): LangSpec | undefined {
  const lower = ext.toLowerCase();
  return LANG_SPECS.find((spec) => spec.extensions.includes(lower));
}

export function langByAlias(raw: string | undefined): LangSpec | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase();
  if (key === "") return undefined;
  return LANG_SPECS.find(
    (spec) => spec.aliases.includes(key) || spec.astGrepLang.toLowerCase() === key,
  );
}

function findBodyBraceIndex(text: string): number {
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

export function extractSignature(match: AstMatchLike): string {
  const source = typeof match.lines === "string" && match.lines !== "" ? match.lines : match.text;
  const rawLines = source.split(/\r?\n/u);
  let acc = "";
  for (let i = 0; i < Math.min(rawLines.length, 6); i += 1) {
    const piece = rawLines[i]?.trim() ?? "";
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

export function isExportedSignature(signature: string, langId: string): boolean {
  if (langId === "ts" || langId === "tsx" || langId === "js") {
    return /^export\b/u.test(signature);
  }
  if (langId === "rs") {
    return /^pub(?:\([^)]*\))?\s+/u.test(signature);
  }
  if (langId === "py") {
    const m = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(signature);
    return m !== null && !(m[1]?.startsWith("_") ?? true);
  }
  if (langId === "go") {
    return /^(?:func\s+(?:\([^)]*\)\s*)?|type\s+)([A-Z])/u.test(signature);
  }
  if (langId === "java") {
    return /\bpublic\b/u.test(signature);
  }
  return true;
}

export function buildAstTree(
  matches: readonly AstMatchLike[],
  langId: string,
  options: { readonly kind?: string; readonly maxDepth?: number } = {},
): OutlineNode[] {
  const kindFilter = options.kind ?? "all";
  const maxDepth = options.maxDepth ?? 4;

  const sorted = [...matches].sort((a, b) => {
    const dStart = a.range.byteOffset.start - b.range.byteOffset.start;
    if (dStart !== 0) return dStart;
    return b.range.byteOffset.end - a.range.byteOffset.end;
  });

  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];
  const seenSpans = new Set<string>();

  for (const match of sorted) {
    const byteStart = match.range.byteOffset.start;
    const byteEnd = match.range.byteOffset.end;
    const spanKey = `${byteStart}:${byteEnd}`;
    if (seenSpans.has(spanKey)) continue;
    seenSpans.add(spanKey);

    const signature = extractSignature(match);
    if (signature === "") continue;

    const node: OutlineNode = {
      kind: match.ruleId ?? "symbol",
      signature,
      startLine: match.range.start.line + 1,
      endLine: match.range.end.line + 1,
      byteStart,
      byteEnd,
      exported: isExportedSignature(signature, langId),
      children: [],
    };

    while (stack.length > 0 && (stack[stack.length - 1]?.byteEnd ?? -1) < byteEnd) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) roots.push(node);
    else parent.children.push(node);
    stack.push(node);
  }

  function filterTree(list: readonly OutlineNode[], depth: number): OutlineNode[] {
    const out: OutlineNode[] = [];
    for (const node of list) {
      const keptChildren = depth < maxDepth ? filterTree(node.children, depth + 1) : [];
      const selfMatches =
        kindFilter === "all" ||
        (kindFilter === "exports" && node.exported) ||
        (kindFilter === "functions" && (node.kind === "fn" || node.kind === "method")) ||
        (kindFilter === "classes" && node.kind === "class") ||
        (kindFilter === "types" && node.kind === "type");
      if (selfMatches) out.push({ ...node, children: keptChildren });
      else if (keptChildren.length > 0) out.push(...keptChildren);
    }
    return out;
  }

  return filterTree(roots, 1);
}

export function countNodes(nodes: readonly OutlineNode[]): number {
  let total = 0;
  for (const node of nodes) total += 1 + countNodes(node.children);
  return total;
}

export function formatFileOutline(
  relPath: string,
  langId: string,
  nodes: readonly OutlineNode[],
  maxLines: number,
): { readonly text: string; readonly totalSymbols: number; readonly truncated: boolean } {
  const totalSymbols = countNodes(nodes);
  const lines = [`${relPath} (${langId}, ${totalSymbols} symbols)`];
  let truncated = false;

  function visit(list: readonly OutlineNode[], indent: number): void {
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

function repoMapScore(entry: {
  readonly relPath: string;
  readonly nodes: readonly OutlineNode[];
}): number {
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

export function formatRepoMap(
  entries: readonly {
    readonly relPath: string;
    readonly langId: string;
    readonly nodes: readonly OutlineNode[];
  }[],
  opts: {
    readonly rootLabel: string;
    readonly maxLines: number;
    readonly totalScannedFiles: number;
    readonly scanCapped: boolean;
  },
): {
  readonly text: string;
  readonly filesShown: number;
  readonly totalFiles: number;
  readonly truncated: boolean;
} {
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
    const exportedOnly = entry.nodes.filter((n) => n.exported);
    const chosen = exportedOnly.length > 0 ? exportedOnly : entry.nodes;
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
