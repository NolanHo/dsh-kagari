/**
 * Shared helpers for identifying code-file paths modified by editing tools
 * (`edit`, `write`, `apply_patch`).
 * @module plugins/lib/code-files
 */

import { extname } from "node:path";

/** File extensions treated as source code for verification-first tracking. */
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

/**
 * Extract target file path(s) modified by `edit`, `write`, or `apply_patch`.
 * @param toolName - tool name.
 * @param args - tool call argument record.
 * @returns normalized non-empty paths targeted by the edit.
 */
export function editedPathsOf(
  toolName: string | undefined,
  args: Record<string, unknown> | undefined,
): string[] {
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
      const match = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/u.exec(line.trim());
      if (match !== null && match[1] !== undefined) paths.push(match[1].trim());
    }
    return paths;
  }
  return [];
}

/**
 * Filter paths to those matching `extensions` (defaults to `CODE_FILE_EXTENSIONS`).
 */
export function codeFilePathsOf(
  paths: readonly string[],
  extensions: ReadonlySet<string> = CODE_FILE_EXTENSIONS,
): string[] {
  const matched: string[] = [];
  for (const filePath of paths) {
    const ext = extname(filePath).toLowerCase();
    if (ext !== "" && extensions.has(ext)) matched.push(filePath);
  }
  return matched;
}

/** Whether any path in `paths` targets a recognized source-code file extension. */
export function hasCodeFilePath(
  paths: readonly string[],
  extensions: ReadonlySet<string> = CODE_FILE_EXTENSIONS,
): boolean {
  return codeFilePathsOf(paths, extensions).length > 0;
}
