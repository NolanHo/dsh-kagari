/**
 * Interpreter resolution and POSIX command formatting for `kagari-bash`.
 * @module plugins/bash/interpreters
 */

import { accessSync, constants as fsConstants } from "node:fs";
import { join } from "node:path";

export type ScriptLanguage = "python" | "node";

export interface PythonReplConfig {
  /** Idle worker eviction timeout in ms (default: 600_000 = 10 minutes; <= 0 disables). */
  readonly idleTtlMs?: number;
  /** Maximum captured characters per stream (stdout/stderr) per call (default: 262_144). */
  readonly maxOutputChars?: number;
  /** Grace window in ms after SIGINT before escalating to SIGKILL (default: 500). */
  readonly interruptGraceMs?: number;
}

export interface BashPluginConfig {
  readonly interpreters?: {
    readonly python?: string | readonly string[];
    readonly node?: string | readonly string[];
  };
  readonly pythonRepl?: PythonReplConfig;
}

/** Quote one word for a POSIX shell. */
export function quote(word: string): string {
  return `'${String(word).replaceAll("'", "'\\''")}'`;
}

/** Resolve DSH home from an explicit env object without leaking host HOME into isolated tests. */
function dshHomeFromEnv(env: NodeJS.ProcessEnv | undefined): string | undefined {
  if (typeof env?.DSH_HOME === "string" && env.DSH_HOME !== "") return env.DSH_HOME;
  if (typeof env?.HOME === "string" && env.HOME !== "") return join(env.HOME, ".dsh");
  return undefined;
}

/** True when `path` exists and is executable by the current process. */
function isExecutable(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the configured interpreter argv for `python` or `node`.
 * Precedence:
 * 1. plugin `config.interpreters[language]`
 * 2. `KAGARI_PYTHON_BIN` / `KAGARI_NODE_BIN`
 * 3. `<DSH_HOME>/runtime/python/bin/python` or `<DSH_HOME>/runtime/node/bin/node` (if executable)
 * 4. `"python3"` / `"node"`
 * @param language - target script runtime language.
 * @param config - optional plugin configuration carrying interpreter overrides.
 * @param env - process environment to inspect.
 * @returns executable argv prefix for the requested runtime.
 */
export function resolveInterpreter(
  language: ScriptLanguage,
  config: BashPluginConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const configured = config?.interpreters?.[language];
  if (Array.isArray(configured) && configured.length > 0) {
    const words = configured.filter(
      (word): word is string => typeof word === "string" && word.trim() !== "",
    );
    if (words.length > 0) return words;
  }
  if (typeof configured === "string" && configured.trim() !== "") {
    return [configured.trim()];
  }
  const envKey = language === "python" ? "KAGARI_PYTHON_BIN" : "KAGARI_NODE_BIN";
  const fromEnv = env?.[envKey];
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") {
    return [fromEnv.trim()];
  }
  const home = dshHomeFromEnv(env);
  if (home !== undefined) {
    const bundled =
      language === "python"
        ? join(home, "runtime", "python", "bin", "python")
        : join(home, "runtime", "node", "bin", "node");
    if (isExecutable(bundled)) return [bundled];
  }
  return [language === "python" ? "python3" : "node"];
}

/** Format an interpreter argv prefix plus target path and optional script args. */
export function buildInterpreterCommand(
  interpreterWords: readonly string[],
  targetPath: string,
  scriptArgs?: readonly string[],
): string {
  const parts = interpreterWords.map(quote);
  parts.push(quote(targetPath));
  for (const arg of scriptArgs ?? []) parts.push(quote(arg));
  return parts.join(" ");
}

/** Ensure a script body sent to `sup` carries a shebang for the requested language. */
export function withShebang(body: string, language?: ScriptLanguage): string {
  if (body.startsWith("#!")) return body;
  if (language === "python") return `#!/usr/bin/env python3\n${body}`;
  if (language === "node") return `#!/usr/bin/env node\n${body}`;
  return body;
}
