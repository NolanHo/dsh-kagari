/**
 * In-process `@ast-grep/napi` backend with lazy dynamic-language registration.
 *
 * Returns `undefined` when `@ast-grep/napi` or a language grammar cannot load on
 * the current host so callers can fall back to the `ast-grep` CLI cleanly.
 * @module napi-backend
 */

import { readFile } from "node:fs/promises";
import type {
  DynamicLangRegistrations,
  FindConfig,
  NapiConfig,
  SgNode,
  SgRoot,
} from "@ast-grep/napi";
import type { AstMatchLike, LangSpec } from "./ast-outline.ts";

interface NapiModuleLike {
  readonly parse: (lang: string, src: string) => SgRoot;
  readonly findInFiles: (
    lang: string,
    config: FindConfig,
    callback: (err: null | Error, result: SgNode[]) => void,
  ) => Promise<number>;
  readonly registerDynamicLanguage: (langs: DynamicLangRegistrations) => void;
}

interface DynamicLangPackageLike {
  readonly libraryPath: string;
  readonly extensions: string[];
  readonly languageSymbol?: string;
  readonly expandoChar?: string;
}

interface NapiRuntimeState {
  readonly napi: NapiModuleLike | undefined;
  readonly supportedLangs: ReadonlySet<string>;
}

const BUILTIN_NAPI_LANGS = ["TypeScript", "Tsx", "JavaScript"] as const;

const DYNAMIC_LANG_LOADERS: readonly {
  readonly name: string;
  readonly extensions: readonly string[];
  readonly load: () => Promise<unknown>;
}[] = [
  {
    name: "Python",
    extensions: ["py", "pyi"],
    load: () => import("@ast-grep/lang-python"),
  },
  {
    name: "Rust",
    extensions: ["rs"],
    load: () => import("@ast-grep/lang-rust"),
  },
  {
    name: "Go",
    extensions: ["go"],
    load: () => import("@ast-grep/lang-go"),
  },
  {
    name: "C",
    extensions: ["c", "h"],
    load: () => import("@ast-grep/lang-c"),
  },
  {
    name: "Cpp",
    extensions: ["cc", "cpp", "cxx", "hpp", "hh"],
    load: () => import("@ast-grep/lang-cpp"),
  },
  {
    name: "Java",
    extensions: ["java"],
    load: () => import("@ast-grep/lang-java"),
  },
];

let runtimePromise: Promise<NapiRuntimeState> | undefined;

function extractDynamicLangExport(mod: unknown): DynamicLangPackageLike | undefined {
  if (typeof mod !== "object" || mod === null) return undefined;
  const record = mod as Record<string, unknown>;
  const candidate =
    typeof record.default === "object" && record.default !== null
      ? (record.default as Record<string, unknown>)
      : record;
  // Reading `libraryPath` triggers the getter in `@ast-grep/lang-*` which resolves
  // the platform prebuild or throws when unavailable.
  const libraryPath = candidate.libraryPath;
  if (typeof libraryPath !== "string" || libraryPath === "") return undefined;
  const extensions = Array.isArray(candidate.extensions)
    ? candidate.extensions.filter((item): item is string => typeof item === "string")
    : [];
  const languageSymbol =
    typeof candidate.languageSymbol === "string" ? candidate.languageSymbol : undefined;
  const expandoChar = typeof candidate.expandoChar === "string" ? candidate.expandoChar : undefined;
  return { libraryPath, extensions, languageSymbol, expandoChar };
}

async function initNapiRuntime(): Promise<NapiRuntimeState> {
  let napiMod: NapiModuleLike;
  try {
    const imported = (await import("@ast-grep/napi")) as unknown as Record<string, unknown>;
    const resolved =
      typeof imported.parse === "function"
        ? imported
        : typeof imported.default === "object" && imported.default !== null
          ? (imported.default as Record<string, unknown>)
          : undefined;
    if (
      resolved === undefined ||
      typeof resolved.parse !== "function" ||
      typeof resolved.findInFiles !== "function" ||
      typeof resolved.registerDynamicLanguage !== "function"
    ) {
      return { napi: undefined, supportedLangs: new Set() };
    }
    napiMod = resolved as unknown as NapiModuleLike;
  } catch {
    return { napi: undefined, supportedLangs: new Set() };
  }

  const supportedLangs = new Set<string>(BUILTIN_NAPI_LANGS);
  const registrations: DynamicLangRegistrations = {};

  await Promise.all(
    DYNAMIC_LANG_LOADERS.map(async (entry) => {
      try {
        const mod = await entry.load();
        const pkg = extractDynamicLangExport(mod);
        if (pkg === undefined) return;
        const mergedExtensions = [...new Set([...entry.extensions, ...pkg.extensions])];
        registrations[entry.name] = {
          libraryPath: pkg.libraryPath,
          extensions: mergedExtensions,
          ...(pkg.languageSymbol !== undefined ? { languageSymbol: pkg.languageSymbol } : {}),
          ...(pkg.expandoChar !== undefined ? { expandoChar: pkg.expandoChar } : {}),
        };
      } catch {
        // Missing platform prebuild or broken grammar: leave unregistered so CLI fallback handles it.
      }
    }),
  );

  const dynamicNames = Object.keys(registrations);
  if (dynamicNames.length > 0) {
    try {
      napiMod.registerDynamicLanguage(registrations);
      for (const langName of dynamicNames) {
        supportedLangs.add(langName);
      }
    } catch {
      // Dynamic registration failed as a batch; builtin languages remain usable and others fall back to CLI.
    }
  }

  return { napi: napiMod, supportedLangs };
}

function getNapiRuntime(): Promise<NapiRuntimeState> {
  if (runtimePromise === undefined) {
    runtimePromise = initNapiRuntime();
  }
  return runtimePromise;
}

/** Check whether `@ast-grep/napi` can handle the given `astGrepLang` in-process. */
export async function isNapiLanguageAvailable(astGrepLang: string): Promise<boolean> {
  const runtime = await getNapiRuntime();
  return runtime.napi !== undefined && runtime.supportedLangs.has(astGrepLang);
}

/** Precompute 0-based character offsets for the start of each line in `source`. */
function computeLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/** Extract full source lines `[startLine..endLine]` inclusive without trailing newline. */
function sliceSourceLines(
  source: string,
  lineStarts: readonly number[],
  startLine: number,
  endLine: number,
): string {
  const start = lineStarts[startLine] ?? 0;
  let end =
    endLine + 1 < lineStarts.length
      ? (lineStarts[endLine + 1] ?? source.length) - 1
      : source.length;
  if (end > start && source.charCodeAt(end - 1) === 13) {
    end -= 1;
  }
  return source.slice(start, end);
}

function nodeToMatch(
  node: SgNode,
  file: string,
  language: string,
  source: string,
  lineStarts: readonly number[],
  lineOffset: number,
  ruleId?: string,
): AstMatchLike {
  const range = node.range();
  const relStartLine = range.start.line - lineOffset;
  const relEndLine = range.end.line - lineOffset;
  const lines =
    relStartLine >= 0 && relEndLine >= relStartLine
      ? sliceSourceLines(source, lineStarts, relStartLine, relEndLine)
      : node.text();
  return {
    file,
    text: node.text(),
    lines,
    ...(ruleId !== undefined ? { ruleId } : {}),
    language,
    range: {
      byteOffset: { start: range.start.index, end: range.end.index },
      start: { line: range.start.line, column: range.start.column },
      end: { line: range.end.line, column: range.end.column },
    },
  };
}

function ruleIdForNode(spec: LangSpec, node: SgNode): string {
  const nodeKind = node.kind();
  return (
    (typeof nodeKind === "string" ? spec.ruleIdByNodeKind.get(nodeKind) : undefined) ?? "symbol"
  );
}

function outlineSourceWithNapi(
  napi: NapiModuleLike,
  spec: LangSpec,
  absFile: string,
  source: string,
): AstMatchLike[] {
  const root = napi.parse(spec.astGrepLang, source).root();
  const lineStarts = computeLineStarts(source);
  const hits = root.findAll(spec.combinedNapiRule);
  return hits.map((hit) =>
    nodeToMatch(hit, absFile, spec.astGrepLang, source, lineStarts, 0, ruleIdForNode(spec, hit)),
  );
}

/**
 * Run outline rules against a single file in-process via `@ast-grep/napi`.
 * Returns `undefined` when `@ast-grep/napi` or `spec.astGrepLang` is unavailable.
 */
export async function outlineFileWithNapi(
  spec: LangSpec,
  absFile: string,
  signal?: AbortSignal,
): Promise<AstMatchLike[] | undefined> {
  const runtime = await getNapiRuntime();
  if (runtime.napi === undefined || !runtime.supportedLangs.has(spec.astGrepLang)) {
    return undefined;
  }
  signal?.throwIfAborted();
  const source = await readFile(absFile, { encoding: "utf8", signal });
  return outlineSourceWithNapi(runtime.napi, spec, absFile, source);
}

/**
 * Run outline rules across multiple files of the same language in parallel via
 * `@ast-grep/napi`'s Rust `findInFiles` walker with a single combined rule pass.
 * Returns `undefined` when `@ast-grep/napi` or `spec.astGrepLang` is unavailable.
 */
export async function outlineFilesWithNapi(
  spec: LangSpec,
  absFiles: readonly string[],
  signal?: AbortSignal,
): Promise<AstMatchLike[] | undefined> {
  const runtime = await getNapiRuntime();
  if (runtime.napi === undefined || !runtime.supportedLangs.has(spec.astGrepLang)) {
    return undefined;
  }
  if (absFiles.length === 0) return [];
  signal?.throwIfAborted();

  if (absFiles.length === 1) {
    const only = absFiles[0];
    if (only === undefined) return [];
    return outlineFileWithNapi(spec, only, signal);
  }

  const matches: AstMatchLike[] = [];
  let callbackError: Error | undefined;
  try {
    await runtime.napi.findInFiles(
      spec.astGrepLang,
      { paths: [...absFiles], matcher: spec.combinedNapiRule },
      (err, nodes) => {
        if (err !== null) {
          callbackError ??= err;
          return;
        }
        const firstNode = nodes[0];
        if (firstNode === undefined) return;
        const sgRoot = firstNode.getRoot();
        const file = sgRoot.filename();
        const rootNode = sgRoot.root();
        const rootStartLine = rootNode.range().start.line;
        const rootText = rootNode.text();
        const lineStarts = computeLineStarts(rootText);
        for (const node of nodes) {
          matches.push(
            nodeToMatch(
              node,
              file,
              spec.astGrepLang,
              rootText,
              lineStarts,
              rootStartLine,
              ruleIdForNode(spec, node),
            ),
          );
        }
      },
    );
  } catch (error) {
    throw formatNapiError(error);
  }
  if (callbackError !== undefined) {
    throw formatNapiError(callbackError);
  }
  return matches;
}

function formatNapiError(error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`code_structure: ast-grep failed: ${detail}`);
}

/**
 * Run read-only AST `pattern` or `node_kind` search in-process via `@ast-grep/napi`.
 * Returns `undefined` when `@ast-grep/napi` or `spec.astGrepLang` is unavailable.
 */
export async function searchWithNapi(
  spec: LangSpec,
  absTarget: string,
  isFile: boolean,
  query: { readonly pattern?: string; readonly nodeKind?: string },
  signal?: AbortSignal,
): Promise<AstMatchLike[] | undefined> {
  const runtime = await getNapiRuntime();
  if (runtime.napi === undefined || !runtime.supportedLangs.has(spec.astGrepLang)) {
    return undefined;
  }
  signal?.throwIfAborted();

  const matcher: NapiConfig =
    query.pattern !== undefined
      ? { rule: { pattern: query.pattern } }
      : { rule: { kind: query.nodeKind } };

  if (isFile) {
    const source = await readFile(absTarget, { encoding: "utf8", signal });
    try {
      const root = runtime.napi.parse(spec.astGrepLang, source).root();
      const hits = root.findAll(matcher);
      const lineStarts = computeLineStarts(source);
      return hits.map((hit) =>
        nodeToMatch(hit, absTarget, spec.astGrepLang, source, lineStarts, 0),
      );
    } catch (error) {
      throw formatNapiError(error);
    }
  }

  const matches: AstMatchLike[] = [];
  let callbackError: Error | undefined;
  try {
    await runtime.napi.findInFiles(
      spec.astGrepLang,
      { paths: [absTarget], matcher },
      (err, nodes) => {
        if (err !== null) {
          callbackError ??= err;
          return;
        }
        const firstNode = nodes[0];
        if (firstNode === undefined) return;
        const sgRoot = firstNode.getRoot();
        const file = sgRoot.filename();
        const rootNode = sgRoot.root();
        const rootStartLine = rootNode.range().start.line;
        const rootText = rootNode.text();
        const lineStarts = computeLineStarts(rootText);
        for (const node of nodes) {
          matches.push(
            nodeToMatch(node, file, spec.astGrepLang, rootText, lineStarts, rootStartLine),
          );
        }
      },
    );
  } catch (error) {
    throw formatNapiError(error);
  }
  if (callbackError !== undefined) {
    throw formatNapiError(callbackError);
  }

  matches.sort((a, b) => {
    const byFile = a.file.localeCompare(b.file);
    if (byFile !== 0) return byFile;
    const byLine = a.range.start.line - b.range.start.line;
    if (byLine !== 0) return byLine;
    const byCol = a.range.start.column - b.range.start.column;
    if (byCol !== 0) return byCol;
    return a.range.byteOffset.start - b.range.byteOffset.start;
  });
  return matches;
}
