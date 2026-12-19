/**
 * `kagari-code-structure` — unified read-only AST outline, Repo Map, and safe syntax search.
 *
 * 中文说明：注册核心只读工具 `code_structure`（`isConcurrencySafe: () => true`），
 * 底层基于本机 `ast-grep`（Tree-sitter），把宏观骨架与语法检索收敛成一个工具面：
 * - `action: "outline"`：单文件返回按 `byteOffset` 构建的真实 AST 父子嵌套树，
 *   目录返回按导出符号密度排序的 Repo Map（受 `max_lines` 硬上限约束）；
 * - `action: "search"`：只读 `ast-grep` 语法模式 / 节点类型检索（绝不执行 `-U` 原地改写），
 *   定位后由 `edit` / `apply_patch` 完成单文件或批量改写；0 命中自动附复核清单。
 * @module dsh-code-structure
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { parseShellStatements } from "dsh-shell-policy";
import {
  buildAstTree,
  formatFileOutline,
  formatRepoMap,
  langByAlias,
  langByExtension,
  type AstMatchLike,
  type LangSpec,
  type OutlineNode,
} from "./ast-outline.ts";
import { outlineFilesWithNapi, outlineFileWithNapi, searchWithNapi } from "./napi-backend.ts";

export {
  buildAstTree,
  formatFileOutline,
  formatRepoMap,
  langByAlias,
  langByExtension,
  type AstMatchLike,
  type LangSpec,
  type OutlineNode,
};

type Disposer = () => void;

interface ContentBlockLike {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

interface AgentLike {
  readonly id: string;
  readonly [key: string]: unknown;
}

interface ToolExecLike {
  readonly agent?: AgentLike;
  readonly name?: string;
  readonly arguments?: Record<string, unknown>;
  readonly signal?: AbortSignal;
  readonly [key: string]: unknown;
}

interface ToolResultLike {
  readonly content?: readonly ContentBlockLike[];
  readonly value?: unknown;
  readonly isError?: boolean;
  readonly [key: string]: unknown;
}

interface ToolDefinitionLike {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: Record<string, unknown>;
  readonly output?: { readonly schema?: Record<string, unknown> };
  execute(args: Record<string, unknown>, exec: ToolExecLike): unknown;
}

interface PostExecuteDecisionWithContexts {
  readonly kind?: string;
  readonly additionalContexts?: readonly unknown[];
  readonly [key: string]: unknown;
}

export interface CodeStructureContext {
  readonly tools?: {
    register(definition: ToolDefinitionLike, options?: Record<string, unknown>): Disposer;
  };
  readonly workingDirectory?: {
    ensure(agent: AgentLike, signal?: AbortSignal): Promise<string>;
  };
  on?(event: string, listener: (...args: never[]) => unknown): Disposer;
  effect?(run: () => Disposer | void, label?: string): Disposer;
  readonly [key: string]: unknown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function attachOneShotJitNotice<T extends PostExecuteDecisionWithContexts>(
  decision: T,
  source: string,
  text: string,
  summary: string,
): T {
  const notice = {
    role: "user" as const,
    id: randomUUID(),
    content: [{ type: "text" as const, text }],
    source: { kind: source, form: "notice" as const, summary },
  };
  const existing = Array.isArray(decision?.additionalContexts) ? decision.additionalContexts : [];
  return {
    ...decision,
    additionalContexts: [notice, ...existing],
  };
}

const execFileAsync = promisify(execFile);

export const name = "kagari-code-structure";

export const inject = ["tools", "workingDirectory"];

export interface CodeStructureConfig {
  readonly binary?: string;
  /**
   * Number of raw shell exploration calls (`rg`/`grep`/`find`/`cat`/`sed`...)
   * in a session without any `code_structure` call before injecting a one-shot
   * JIT hint. Set to `0` to disable.
   */
  readonly exploreHintThreshold?: number;
}

const DEFAULT_EXPLORE_HINT_THRESHOLD = 5;

const RAW_SHELL_EXPLORE_COMMANDS = new Set([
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
  "tree",
]);

interface ExecFileErrorLike {
  readonly code?: string | number;
  readonly stdout?: unknown;
  readonly stderr?: unknown;
}

interface CodeStructureOutputValue {
  readonly action: "outline" | "search";
  readonly target: string;
  readonly text: string;
  readonly count: number;
  readonly truncated: boolean;
}

interface CodeStructureToolDefinition extends ToolDefinitionLike {
  readonly output: {
    readonly schema: Record<string, unknown>;
    readonly render: (
      args: Record<string, unknown>,
      value: CodeStructureOutputValue,
    ) => readonly ContentBlockLike[];
  };
  presentCall(args: Record<string, unknown> | undefined): {
    readonly card: string;
    readonly title: string;
  };
  presentResult(
    args: Record<string, unknown> | undefined,
    result: ToolResultLike,
  ): {
    readonly card: string;
    readonly title: string;
    readonly content: readonly ContentBlockLike[];
  };
  isConcurrencySafe(): boolean;
}

interface CollectedFiles {
  readonly byLang: Map<LangSpec, string[]>;
  readonly total: number;
  readonly capped: boolean;
}

const DEFAULT_MAX_LINES = 200;
const MIN_MAX_LINES = 20;
const MAX_MAX_LINES = 400;
const DEFAULT_DEPTH = 2;
const MAX_DEPTH = 4;
const DEFAULT_MAX_MATCHES = 50;
const MAX_MAX_MATCHES = 200;
const MAX_SCANNED_FILES = 400;
/** Per-invocation file-path argv budget, well below Windows' 32KB CreateProcess limit. */
const MAX_FILE_ARGV_CHARS = 16_000;
const EXEC_TIMEOUT_MS = 15_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * Split file arguments into batches whose combined argv length stays within `maxChars`.
 * Always emits at least one file per batch so a single long path still runs.
 */
export function batchFileArgs(
  files: readonly string[],
  maxChars = MAX_FILE_ARGV_CHARS,
): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const file of files) {
    const cost = file.length + 3;
    if (current.length > 0 && chars + cost > maxChars) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(file);
    chars += cost;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Normalize an ast-grep match file path relative to `cwd` whether absolute or cwd-relative. */
function normalizeMatchPath(cwd: string, file: string): string {
  const abs = isAbsolute(file) ? file : resolve(cwd, file);
  return relative(cwd, abs) || file;
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "lib",
  "build",
  ".venv",
  "__pycache__",
  ".next",
  ".cache",
  ".worktrees",
  "vendor",
]);

/**
 * Locate the `ast-grep` executable (never falls back to `/usr/bin/sg` which is Linux newgrp).
 */
function resolveAstGrepBinary(configured: string | undefined): string {
  if (typeof configured === "string" && configured.trim() !== "") return configured.trim();
  const candidates = [
    process.env.KAGARI_AST_GREP_BIN,
    join(homedir(), ".local", "bin", "ast-grep"),
    "/usr/local/bin/ast-grep",
    "/opt/homebrew/bin/ast-grep",
  ].filter((value): value is string => typeof value === "string" && value.trim() !== "");

  for (const candidate of candidates) {
    if (isAbsolute(candidate)) {
      if (existsSync(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  return "ast-grep";
}

/**
 * Run `ast-grep` and parse its `--json=compact` stdout.
 * Exit code 1 means "no matches" in ast-grep; real execution errors throw clearly.
 */
async function runAstGrepJson(
  binary: string,
  args: readonly string[],
  opts: { readonly cwd: string; readonly signal?: AbortSignal },
): Promise<AstMatchLike[]> {
  try {
    const { stdout } = await execFileAsync(binary, [...args], {
      cwd: opts.cwd,
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
      signal: opts.signal,
    });
    const trimmed = stdout.trim();
    if (trimmed === "") return [];
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? (parsed as AstMatchLike[]) : [];
  } catch (error) {
    if (error !== null && typeof error === "object") {
      if (errorCode(error) === "ENOENT") {
        throw new Error(
          `code_structure: "ast-grep" binary not found (tried "${binary}"). Install @ast-grep/cli or fall back to grep/lsp/read.`,
        );
      }
      const errObj = error as ExecFileErrorLike;
      const stdout = errObj.stdout;
      const stderr = errObj.stderr;
      // ast-grep exits with status 1 when a search yields zero matches.
      if (
        errObj.code === 1 &&
        typeof stdout === "string" &&
        (stdout.trim() === "" || stdout.trim() === "[]")
      ) {
        return [];
      }
      if (typeof stdout === "string" && stdout.trim().startsWith("[")) {
        try {
          const parsed: unknown = JSON.parse(stdout.trim());
          if (Array.isArray(parsed)) return parsed as AstMatchLike[];
        } catch {
          // Fall through to report stderr below.
        }
      }
      const detail =
        typeof stderr === "string" && stderr.trim() !== "" ? stderr.trim() : errorMessage(error);
      throw new Error(`code_structure: ast-grep failed: ${detail}`);
    }
    throw error;
  }
}

/**
 * Collect supported source files under `dir` up to `maxDepth`, honoring `.gitignore`
 * via `git ls-files` when inside a git worktree and falling back to bounded `readdirSync`.
 */
async function collectFilesByLang(
  dir: string,
  maxDepth: number,
  signal?: AbortSignal,
): Promise<CollectedFiles> {
  try {
    const [listed, deletedResult] = await Promise.all([
      execFileAsync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        cwd: dir,
        timeout: 5_000,
        maxBuffer: 8 * 1024 * 1024,
        signal,
      }),
      execFileAsync("git", ["ls-files", "-z", "--deleted"], {
        cwd: dir,
        timeout: 5_000,
        maxBuffer: 8 * 1024 * 1024,
        signal,
      }),
    ]);
    const deleted = new Set(deletedResult.stdout.split("\0").filter(Boolean));
    const byLang = new Map<LangSpec, string[]>();
    let total = 0;
    let capped = false;
    const entries = listed.stdout.split("\0").filter(Boolean).sort();
    for (const relPath of entries) {
      if (deleted.has(relPath)) continue;
      const segments = relPath.split("/");
      const dirDepth = segments.length - 1;
      if (dirDepth > maxDepth) continue;
      if (segments.slice(0, -1).some((seg) => SKIP_DIRS.has(seg) || seg.startsWith("."))) {
        continue;
      }
      const spec = langByExtension(extname(relPath));
      if (spec === undefined) continue;
      total += 1;
      if (total > MAX_SCANNED_FILES) {
        capped = true;
        break;
      }
      let bucket = byLang.get(spec);
      if (bucket === undefined) {
        bucket = [];
        byLang.set(spec, bucket);
      }
      bucket.push(join(dir, relPath));
    }
    return { byLang, total, capped };
  } catch {
    // Non-git directory or git unavailable: fall back to bounded readdir walk.
  }

  return walkFilesByLang(dir, maxDepth);
}

/** Fallback bounded directory walk when `dir` is not inside a git worktree. */
function walkFilesByLang(dir: string, maxDepth: number): CollectedFiles {
  const byLang = new Map<LangSpec, string[]>();
  let total = 0;
  let capped = false;
  const queue: { dir: string; depth: number }[] = [{ dir, depth: 0 }];

  while (queue.length > 0 && !capped) {
    const current = queue.shift();
    if (current === undefined) break;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (current.depth < maxDepth && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          queue.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 });
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const spec = langByExtension(extname(entry.name));
      if (spec === undefined) continue;
      total += 1;
      if (total > MAX_SCANNED_FILES) {
        capped = true;
        break;
      }
      let bucket = byLang.get(spec);
      if (bucket === undefined) {
        bucket = [];
        byLang.set(spec, bucket);
      }
      bucket.push(join(current.dir, entry.name));
    }
  }

  return { byLang, total, capped };
}

/** Clamp and validate a bounded integer parameter. */
function resolveInt(
  raw: unknown,
  field: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`code_structure: "${field}" must be an integer within ${min}-${max}`);
  }
  return raw;
}

export function apply(ctx: CodeStructureContext, config: CodeStructureConfig = {}): void {
  const hasExplicitBinary = typeof config.binary === "string" && config.binary.trim() !== "";
  const binary = resolveAstGrepBinary(config.binary);
  const exploreHintThreshold =
    typeof config.exploreHintThreshold === "number" && config.exploreHintThreshold >= 0
      ? Math.floor(config.exploreHintThreshold)
      : DEFAULT_EXPLORE_HINT_THRESHOLD;
  const usedCodeStructure = new WeakSet<object>();
  const rawExploreCounts = new WeakMap<object, number>();
  const hintedAgents = new WeakSet<object>();

  function shouldForceCli(): boolean {
    return (
      hasExplicitBinary || process.env.DSH_CODE_STRUCTURE_BACKEND?.trim().toLowerCase() === "cli"
    );
  }

  const codeStructureTool: CodeStructureToolDefinition = {
    name: "code_structure",
    // 中文：统一只读代码结构工具（AST 大纲/Repo Map + 安全 ast-grep 语法检索）。
    // 严格只读，找到目标后统一使用 edit / apply_patch 改写，不经 bash 原地批量替换。
    description:
      "Read-only Tree-sitter / ast-grep code structure tool. " +
      'Use `action: "outline"` on a file for its true AST parent-child symbol tree (with line ranges) or on a directory for a ranked Repo Map of exported signatures before reading full files. ' +
      'Use `action: "search"` for read-only AST syntax pattern (`pattern`) or node-kind (`node_kind`) queries with explicit `language` (returns exact `path:line` hits for follow-up `read`, `edit`, or `apply_patch`; never mutates files). ' +
      "For plain text/logs use `grep`; for cross-file type-resolved definitions/references use `lsp`.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["outline", "search"],
          description:
            '"outline" for AST file skeleton / directory Repo Map; "search" for read-only AST syntax/kind search.',
        },
        path: {
          type: "string",
          description:
            "Target file or directory path (relative to workspace or absolute). Defaults to the session workspace root.",
        },
        depth: {
          type: "integer",
          description: `Outline only: directory traversal depth or file nesting depth (1-${MAX_DEPTH}, default ${DEFAULT_DEPTH}).`,
        },
        max_lines: {
          type: "integer",
          description: `Outline only: maximum output lines (${MIN_MAX_LINES}-${MAX_MAX_LINES}, default ${DEFAULT_MAX_LINES}).`,
        },
        kind: {
          type: "string",
          enum: ["all", "exports", "functions", "classes", "types"],
          description: 'Outline only: filter symbol categories (default "all").',
        },
        pattern: {
          type: "string",
          description:
            'Search only: ast-grep pattern (e.g. "fetch($URL)", "foo($$$ARGS)"). Mutually exclusive with `node_kind`.',
        },
        node_kind: {
          type: "string",
          description:
            'Search only: Tree-sitter node kind (e.g. "function_definition", "class_declaration"). Mutually exclusive with `pattern`.',
        },
        language: {
          type: "string",
          description:
            "Search only: language alias (ts, tsx, js, py, rs, go, c, cpp, java). Auto-inferred when `path` is a single file.",
        },
        max_matches: {
          type: "integer",
          description: `Search only: max returned hits (1-${MAX_MAX_MATCHES}, default ${DEFAULT_MAX_MATCHES}).`,
        },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["action", "target", "text"],
        properties: {
          action: { type: "string", enum: ["outline", "search"] },
          target: { type: "string" },
          text: { type: "string" },
          count: { type: "number" },
          truncated: { type: "boolean" },
        },
      },
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    presentCall(args) {
      const action = args?.action === "search" ? "AST search" : "Code outline";
      const target = typeof args?.path === "string" && args.path !== "" ? args.path : ".";
      return { card: "generic", title: `${action}: ${target}` };
    },
    presentResult(_args, result) {
      const text = (result.content ?? []).map((block) => block.text ?? "").join("");
      return { card: "generic", title: "Code structure", content: [{ type: "text", text }] };
    },
    isConcurrencySafe: () => true,
    async execute(
      args: Record<string, unknown>,
      exec: ToolExecLike,
    ): Promise<CodeStructureOutputValue> {
      const action = args?.action;
      if (action !== "outline" && action !== "search") {
        throw new Error('code_structure: "action" must be "outline" or "search"');
      }
      const cwd =
        exec.agent !== undefined && ctx.workingDirectory !== undefined
          ? await ctx.workingDirectory.ensure(exec.agent, exec.signal)
          : process.cwd();
      const rawPath =
        typeof args.path === "string" && args.path.trim() !== "" ? args.path.trim() : ".";
      const absTarget = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath);
      if (!existsSync(absTarget)) {
        throw new Error(`code_structure: path does not exist: ${rawPath}`);
      }
      const st = statSync(absTarget);
      const displayTarget = relative(cwd, absTarget) || ".";

      if (action === "outline") {
        const depth = resolveInt(args.depth, "depth", DEFAULT_DEPTH, 1, MAX_DEPTH);
        const maxLines = resolveInt(
          args.max_lines,
          "max_lines",
          DEFAULT_MAX_LINES,
          MIN_MAX_LINES,
          MAX_MAX_LINES,
        );
        const kind = typeof args.kind === "string" ? args.kind : "all";

        if (st.isFile()) {
          const spec = langByExtension(extname(absTarget));
          if (spec === undefined) {
            return {
              action: "outline",
              target: displayTarget,
              text: `${displayTarget}: unsupported extension "${extname(absTarget) || "(none)"}" for AST outline; use read or grep.`,
              count: 0,
              truncated: false,
            };
          }
          const forceCli = shouldForceCli();
          const napiMatches = forceCli
            ? undefined
            : await outlineFileWithNapi(spec, absTarget, exec.signal);
          const matches =
            napiMatches ??
            (await runAstGrepJson(
              binary,
              ["scan", "--inline-rules", spec.inlineRules, "--json=compact", "--", absTarget],
              { cwd, signal: exec.signal },
            ));
          const tree = buildAstTree(matches, spec.id, { kind, maxDepth: depth });
          const rendered = formatFileOutline(displayTarget, spec.id, tree, maxLines);
          return {
            action: "outline",
            target: displayTarget,
            text: rendered.text,
            count: rendered.totalSymbols,
            truncated: rendered.truncated,
          };
        }

        const { byLang, total, capped } = await collectFilesByLang(absTarget, depth, exec.signal);
        if (total === 0) {
          return {
            action: "outline",
            target: displayTarget,
            text: `Repo map: ${displayTarget} (0 supported source files found within depth ${depth})`,
            count: 0,
            truncated: false,
          };
        }

        const forceCli = shouldForceCli();
        const scanResults = await Promise.all(
          [...byLang.entries()].map(async ([spec, files]) => {
            const napiMatches = forceCli
              ? undefined
              : await outlineFilesWithNapi(spec, files, exec.signal);
            if (napiMatches !== undefined) {
              return { spec, matches: napiMatches };
            }
            const relFiles = files.map((absFile) => relative(cwd, absFile) || ".");
            const batches = batchFileArgs(relFiles);
            const batchResults = await Promise.all(
              batches.map((batch) =>
                runAstGrepJson(
                  binary,
                  ["scan", "--inline-rules", spec.inlineRules, "--json=compact", "--", ...batch],
                  { cwd, signal: exec.signal },
                ),
              ),
            );
            return { spec, matches: batchResults.flat() };
          }),
        );
        const fileMap = new Map<
          string,
          {
            readonly relPath: string;
            readonly langId: string;
            readonly nodes: readonly OutlineNode[];
          }
        >();
        for (const { spec, matches } of scanResults) {
          const grouped = new Map<string, AstMatchLike[]>();
          for (const m of matches) {
            const rel = normalizeMatchPath(cwd, m.file);
            const list = grouped.get(rel) ?? [];
            list.push(m);
            grouped.set(rel, list);
          }
          for (const [rel, list] of grouped) {
            const tree = buildAstTree(list, spec.id, { kind, maxDepth: 2 });
            if (tree.length > 0) {
              fileMap.set(rel, { relPath: rel, langId: spec.id, nodes: tree });
            }
          }
        }

        const rendered = formatRepoMap([...fileMap.values()], {
          rootLabel: displayTarget,
          maxLines,
          totalScannedFiles: total,
          scanCapped: capped,
        });
        return {
          action: "outline",
          target: displayTarget,
          text: rendered.text,
          count: rendered.totalFiles,
          truncated: rendered.truncated,
        };
      }

      // action === "search" (strictly read-only ast-grep run)
      const pattern =
        typeof args.pattern === "string" && args.pattern.trim() !== ""
          ? args.pattern.trim()
          : undefined;
      const nodeKind =
        typeof args.node_kind === "string" && args.node_kind.trim() !== ""
          ? args.node_kind.trim()
          : undefined;
      if (
        (pattern === undefined && nodeKind === undefined) ||
        (pattern !== undefined && nodeKind !== undefined)
      ) {
        throw new Error('code_structure(search): pass exactly one of "pattern" or "node_kind"');
      }
      const maxMatches = resolveInt(
        args.max_matches,
        "max_matches",
        DEFAULT_MAX_MATCHES,
        1,
        MAX_MAX_MATCHES,
      );

      let spec = langByAlias(typeof args.language === "string" ? args.language : undefined);
      if (spec === undefined && st.isFile()) {
        spec = langByExtension(extname(absTarget));
      }
      if (spec === undefined) {
        throw new Error(
          'code_structure(search): specify "language" (ts, tsx, js, py, rs, go, c, cpp, java) when searching a directory or unknown extension',
        );
      }

      const forceCli = shouldForceCli();
      const napiMatches = forceCli
        ? undefined
        : await searchWithNapi(spec, absTarget, st.isFile(), { pattern, nodeKind }, exec.signal);
      let matches: AstMatchLike[];
      if (napiMatches !== undefined) {
        matches = napiMatches;
      } else {
        const cliArgs = ["run", "-l", spec.astGrepLang, "--json=compact"];
        if (pattern !== undefined) {
          cliArgs.push("-p", pattern);
        } else if (nodeKind !== undefined) {
          cliArgs.push("-k", nodeKind);
        }
        cliArgs.push("--", absTarget);
        matches = await runAstGrepJson(binary, cliArgs, { cwd, signal: exec.signal });
      }
      const queryDesc =
        pattern !== undefined ? `pattern \`${pattern}\`` : `node_kind \`${nodeKind}\``;

      if (matches.length === 0) {
        const text = [
          `0 AST matches for ${queryDesc} (${spec.id}) in ${displayTarget}.`,
          "Verify before concluding absent: (1) check `language` (`tsx` vs `ts`), (2) simplify pattern tails (e.g. Python return annotations `-> T:` can miss strict `def $F($$$A): $$$B`), (3) retry with `node_kind`, or cross-check text with `grep`.",
        ].join("\n");
        return {
          action: "search",
          target: displayTarget,
          text,
          count: 0,
          truncated: false,
        };
      }

      const truncated = matches.length > maxMatches;
      const shown = matches.slice(0, maxMatches);
      const lines = [
        `${matches.length} AST match${matches.length === 1 ? "" : "es"} for ${queryDesc} (${spec.id}) in ${displayTarget}${truncated ? ` (showing first ${maxMatches})` : ""}:`,
      ];
      for (const m of shown) {
        const rel = normalizeMatchPath(cwd, m.file);
        const startLine = m.range.start.line + 1;
        const endLine = m.range.end.line + 1;
        const loc =
          startLine === endLine ? `${rel}:${startLine}` : `${rel}:${startLine}-${endLine}`;
        const snippet = (String(m.lines ?? m.text ?? "").split(/\r?\n/u)[0] ?? "")
          .trim()
          .slice(0, 140);
        lines.push(`- ${loc}  ${snippet}`);
      }
      if (truncated) {
        lines.push(
          `... (${matches.length - maxMatches} more omitted; narrow \`path\` or raise \`max_matches\`)`,
        );
      }
      lines.push(
        "Use `read` to inspect context and `edit` or `apply_patch` for single-file or batch edits.",
      );
      return {
        action: "search",
        target: displayTarget,
        text: lines.join("\n"),
        count: matches.length,
        truncated,
      };
    },
  };

  ctx.tools?.register(codeStructureTool);

  // 中文：JIT 情境提示——若同一会话连续多次用裸 bash（rg/grep/find/cat 等）探索代码
  // 且尚未使用过 `code_structure`，在达到阈值时通过 `additionalContexts` 注入一次性提示，
  // 零系统提示词开销、不破 KV-Cache、不打扰已使用 `code_structure` 的会话。
  if (exploreHintThreshold > 0 && typeof ctx.on === "function") {
    ctx.effect?.((): Disposer | void => {
      return ctx.on?.(
        "tools/post-execute",
        async (
          exec: ToolExecLike,
          result: ToolResultLike | undefined,
          next: () => Promise<PostExecuteDecisionWithContexts>,
        ) => {
          const decision = await next();
          const agent = exec?.agent;
          if (agent === undefined || agent === null || typeof agent !== "object") return decision;

          if (exec.name === "code_structure") {
            usedCodeStructure.add(agent);
            return decision;
          }
          if (usedCodeStructure.has(agent) || hintedAgents.has(agent)) {
            return decision;
          }
          if ((exec.name !== "bash" && exec.name !== "pwsh") || result?.isError === true) {
            return decision;
          }
          const cmd = typeof exec.arguments?.command === "string" ? exec.arguments.command : "";
          if (cmd === "") return decision;
          const stmts = parseShellStatements(cmd);
          const isRawExplore = stmts.some((stmt) =>
            RAW_SHELL_EXPLORE_COMMANDS.has(basename(stmt.command)),
          );
          if (!isRawExplore) return decision;

          const count = (rawExploreCounts.get(agent) ?? 0) + 1;
          rawExploreCounts.set(agent, count);
          if (count < exploreHintThreshold) return decision;
          hintedAgents.add(agent);

          return attachOneShotJitNotice(
            decision,
            "kagari-code-structure",
            // 中文：一次性提示模型优先使用 `code_structure` 的 AST 大纲与语法检索，
            // 减少裸 shell 搜索产生的噪声与上下文消耗。
            '[jit-tip] You ran several raw shell search/read commands. For codebases, `code_structure({ action: "outline", path })` returns a compact AST symbol tree / Repo Map and `code_structure({ action: "search", pattern, language })` locates syntax matches cleanly before targeted `read`/`edit`.',
            "code exploration tip",
          );
        },
      );
    }, "kagari-code-structure.jit-explore-hint");
  }
}
