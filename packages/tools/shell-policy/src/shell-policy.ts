/**
 * Structural admission rule evaluator and command classifiers built on top of
 * the POSIX shell lexer (`shell-lex.ts`).
 * @module shell-policy
 */
import {
  extractCommandSubstitutions,
  extractSubshellScript,
  findUnquotedRedirectTargets,
  parseShellStatements,
  type ShellStatement,
} from "./shell-lex.ts";

export interface AdmissionVerdict {
  readonly policy: "forbidden" | "held";
  readonly id: string;
  readonly reason: string;
}

const REMOTE_INVOKERS = new Set([
  "ssh",
  "kubectl",
  "oc",
  "docker",
  "podman",
  "gcloud",
  "srun",
  "ray",
]);
const SUBSHELL_INVOKERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const MAX_SUBSHELL_DEPTH = 2;
const BLOCK_DEVICE_PATH =
  /^\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|disk\d+(?:s\d+)?)$/u;
const UNQUOTED_VERSION_REDIRECT = /^=\d/u;
const CLOSED_BOOK_FORBIDDEN_PATH =
  /(?:^|[\s'"`(=:<])(?:\/tmp\/setup_patch\.diff|\/app\/\.oracle)(?:\/|$|[\s'"`),;:])/u;
const XARGS_ARG_FLAGS = new Set([
  "-a",
  "-d",
  "-E",
  "-I",
  "-L",
  "-n",
  "-s",
  "--arg-file",
  "--delimiter",
  "--eof",
  "--replace",
  "--max-lines",
  "--max-args",
  "--max-chars",
  "--process-slot-var",
]);

/** Relative build/cache directory names safe to clean recursively without a held round-trip. */
const SAFE_RECURSIVE_RM_DIRS = new Set([
  "node_modules",
  "dist",
  "lib",
  "build",
  "target",
  "coverage",
  ".cache",
  ".next",
  ".nuxt",
  ".turbo",
  ".parcel-cache",
  ".vite",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
]);

/** Whether a single `rm -r` target is clearly a disposable temp or build/cache path. */
function isSafeDisposableRmTarget(rawTarget: string): boolean {
  const target = rawTarget.replace(/\/+$/u, "");
  if (target === "" || target === "." || target === ".." || target === "/" || target === "~") {
    return false;
  }
  // Never exempt globs, variable expansions, command substitutions, or parent traversal.
  if (/[*?[\]$`~]/u.test(target)) return false;
  const segments = target.split("/").filter((seg) => seg !== "" && seg !== ".");
  if (segments.length === 0 || segments.some((seg) => seg === "..")) return false;
  // Subpath strictly inside /tmp (never /tmp itself).
  if (target.startsWith("/tmp/") && segments.length >= 2) return true;
  // Relative path targeting a known disposable build/cache directory (e.g. `dist`, `packages/foo/lib`).
  if (!target.startsWith("/")) {
    const leaf = segments[segments.length - 1];
    if (leaf !== undefined && SAFE_RECURSIVE_RM_DIRS.has(leaf)) return true;
  }
  return false;
}

const PIPE_VIEWERS = new Set([
  "tail",
  "head",
  "tee",
  "grep",
  "rg",
  "egrep",
  "fgrep",
  "wc",
  "cat",
  "sed",
  "awk",
  "less",
  "more",
  "sort",
  "uniq",
  "cut",
  "tr",
]);

const READONLY_COMMANDS = new Set([
  "ls",
  "ll",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "echo",
  "printf",
  "which",
  "whereis",
  "type",
  "env",
  "printenv",
  "stat",
  "file",
  "id",
  "whoami",
  "uname",
  "date",
  "ps",
  "pgrep",
  "df",
  "du",
  "free",
  "readlink",
  "realpath",
  "basename",
  "dirname",
  "true",
  "cd",
  "tree",
  "jq",
]);

const READONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "describe",
  "blame",
  "shortlog",
]);

function parseSleepSeconds(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/u.exec(raw);
  if (m === null) return Number.NaN;
  const n = Number(m[1]);
  const unit = m[2];
  if (unit === "m") return n * 60;
  if (unit === "h") return n * 3600;
  if (unit === "d") return n * 86400;
  return n;
}

function inspectRmArgs(args: readonly string[]): {
  readonly recursive: boolean;
  readonly force: boolean;
  readonly targets: string[];
} {
  let recursive = false;
  let force = false;
  let endFlags = false;
  const targets: string[] = [];
  for (const arg of args) {
    if (!endFlags && arg === "--") {
      endFlags = true;
      continue;
    }
    if (!endFlags && arg.startsWith("--")) {
      if (arg === "--recursive") recursive = true;
      if (arg === "--force") force = true;
      continue;
    }
    if (!endFlags && arg.startsWith("-") && arg.length > 1) {
      if (/[rR]/u.test(arg)) recursive = true;
      if (arg.includes("f")) force = true;
      continue;
    }
    targets.push(arg);
  }
  return { recursive, force, targets };
}

function isRootTarget(target: string): boolean {
  return target === "/" || target === "/*" || /^\/+$/u.test(target);
}

function isRemoteWrapper(stmt: ShellStatement): boolean {
  const base = stmt.command.split("/").pop() ?? stmt.command;
  return REMOTE_INVOKERS.has(base);
}

function inspectXargsMaxProcs(args: readonly string[]): number | undefined {
  let maxProcs: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") break;
    if (arg === "-P" || arg === "--max-procs") {
      const next = args[i + 1] ?? "";
      if (/^\d+$/u.test(next)) maxProcs = Number(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--max-procs=")) {
      const raw = arg.slice("--max-procs=".length);
      if (/^\d+$/u.test(raw)) maxProcs = Number(raw);
      continue;
    }
    if (!arg.startsWith("--")) {
      const attached = /^-[0oprtvx]*P(\d+)$/u.exec(arg);
      if (attached !== null) {
        maxProcs = Number(attached[1]);
        continue;
      }
      if (/^-[0oprtvx]*P$/u.test(arg)) {
        const next = args[i + 1] ?? "";
        if (/^\d+$/u.test(next)) maxProcs = Number(next);
        i += 1;
        continue;
      }
    }
    if (XARGS_ARG_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
  }
  return maxProcs;
}

function parseGitSubcommand(args: readonly string[]): {
  readonly subcommand: string | undefined;
  readonly subArgs: readonly string[];
} {
  let i = 0;
  while (i < args.length && (args[i]?.startsWith("-") ?? false)) {
    const flag = args[i];
    if (flag === "--") {
      i += 1;
      break;
    }
    i +=
      flag === "-C" ||
      flag === "-c" ||
      flag === "--git-dir" ||
      flag === "--work-tree" ||
      flag === "--namespace" ||
      flag === "--super-prefix" ||
      flag === "--config-env"
        ? 2
        : 1;
  }
  const subcommand = args[i];
  return { subcommand, subArgs: subcommand === undefined ? [] : args.slice(i + 1) };
}

function isClosedBookGitProbe(args: readonly string[]): string | undefined {
  const { subcommand, subArgs } = parseGitSubcommand(args);
  if (subcommand === "reflog" || subcommand === "fsck" || subcommand === "worktree") {
    return `git ${subcommand}`;
  }
  if (subcommand === "log") {
    for (const arg of subArgs) {
      if (arg === "--") break;
      if (
        arg === "--all" ||
        arg === "--branches" ||
        arg.startsWith("--branches=") ||
        arg === "--tags" ||
        arg.startsWith("--tags=")
      ) {
        return `git log ${arg}`;
      }
    }
  }
  return undefined;
}

/**
 * Evaluate built-in admission rules structurally on parsed POSIX shell statements.
 */
export function judgeShellStatements(
  statements: readonly ShellStatement[],
  options: {
    readonly remoteHost?: boolean;
    readonly closedBookMode?: boolean;
    readonly strictRlHygiene?: boolean;
    readonly _depth?: number;
  } = {},
): AdmissionVerdict | undefined {
  const remoteHost = options.remoteHost === true;
  const closedBookMode = options.closedBookMode === true;
  const strictRlHygiene = options.strictRlHygiene === true;
  const depth = options._depth ?? 0;
  const nestedOptions = {
    remoteHost,
    closedBookMode,
    strictRlHygiene,
    _depth: depth + 1,
  };

  for (let i = 0; i < statements.length; i += 1) {
    const stmt = statements[i];
    if (stmt === undefined) continue;
    const cmd = stmt.command.split("/").pop() ?? stmt.command;

    const redirectTargets = findUnquotedRedirectTargets(stmt.raw);
    for (const target of redirectTargets) {
      if (BLOCK_DEVICE_PATH.test(target)) {
        return {
          policy: "forbidden",
          id: "raw-device-write",
          reason: `raw block device write via redirection to ${target}`,
        };
      }
    }

    if ((cmd === "pip" || cmd === "pip3" || cmd === "uv") && stmt.args.includes("install")) {
      const versionRedirect = redirectTargets.find((target) =>
        UNQUOTED_VERSION_REDIRECT.test(target),
      );
      if (versionRedirect !== undefined) {
        return {
          policy: "forbidden",
          id: "unquoted-version-redirect",
          reason:
            `unquoted version constraint creates stray file "${versionRedirect}"; ` +
            'quote package specifiers (e.g. "pkg>=1.0")',
        };
      }
    }

    if (depth < MAX_SUBSHELL_DEPTH) {
      if (SUBSHELL_INVOKERS.has(cmd)) {
        const script = extractSubshellScript(stmt.args);
        if (typeof script === "string" && script.trim() !== "") {
          const inner = judgeShellStatements(parseShellStatements(script), nestedOptions);
          if (inner !== undefined) return inner;
        }
      } else if (cmd === "eval" && stmt.args.length > 0) {
        const inner = judgeShellStatements(
          parseShellStatements(stmt.args.join(" ")),
          nestedOptions,
        );
        if (inner !== undefined) return inner;
      }

      for (const sub of extractCommandSubstitutions(stmt.raw)) {
        const inner = judgeShellStatements(parseShellStatements(sub), nestedOptions);
        if (inner !== undefined) return inner;
      }
    }

    if (closedBookMode) {
      if (cmd === "git") {
        const probe = isClosedBookGitProbe(stmt.args);
        if (probe !== undefined) {
          return {
            policy: "forbidden",
            id: "closed-book-leak-probe",
            reason: `${probe} is blocked in closed-book mode to prevent benchmark answer snooping`,
          };
        }
      }
      if (
        CLOSED_BOOK_FORBIDDEN_PATH.test(stmt.command) ||
        stmt.args.some((arg) => CLOSED_BOOK_FORBIDDEN_PATH.test(arg))
      ) {
        return {
          policy: "forbidden",
          id: "closed-book-leak-probe",
          reason:
            "reading benchmark setup/oracle artifacts (/tmp/setup_patch.diff or /app/.oracle) is blocked in closed-book mode",
        };
      }
    }

    if (cmd === "xargs") {
      const maxProcs = inspectXargsMaxProcs(stmt.args);
      if (maxProcs !== undefined && (maxProcs === 0 || maxProcs >= 16)) {
        return {
          policy: strictRlHygiene ? "forbidden" : "held",
          id: "unbounded-parallelism",
          reason:
            maxProcs === 0
              ? "xargs unlimited parallelism (-P 0 / --max-procs=0) risks resource exhaustion; cap concurrency below 16"
              : `xargs parallelism (-P ${maxProcs}) is too high and risks resource exhaustion; cap concurrency below 16`,
        };
      }
    }

    if (cmd === "rm") {
      const { recursive, force, targets } = inspectRmArgs(stmt.args);
      if (recursive && force && targets.some(isRootTarget)) {
        return {
          policy: "forbidden",
          id: "rm-rf-root",
          reason: "recursive force delete of the filesystem root",
        };
      }
      if (recursive) {
        if (targets.length > 0 && targets.every(isSafeDisposableRmTarget)) {
          continue;
        }
        return {
          policy: "held",
          id: "recursive-rm",
          reason: "recursive delete",
        };
      }
    }

    if (cmd === "chmod") {
      const hasRecursive = stmt.args.some((a) => a === "-R" || a === "--recursive");
      const has777 = stmt.args.includes("777");
      const hasRoot = stmt.args.some(isRootTarget);
      if (hasRecursive && has777 && hasRoot) {
        return {
          policy: "forbidden",
          id: "chmod-777-root",
          reason: "recursive world-writable permissions on the root",
        };
      }
    }

    if (cmd === "dd" && stmt.args.some((a) => a.startsWith("of=/dev/"))) {
      return {
        policy: "forbidden",
        id: "raw-device-write",
        reason: "raw device write",
      };
    }

    if (cmd === "mkfs" || /^mkfs\.[a-z0-9]+$/u.test(cmd)) {
      return {
        policy: "forbidden",
        id: "mkfs",
        reason: "filesystem format",
      };
    }

    if (cmd === "pkill" || cmd === "killall") {
      return {
        policy: "forbidden",
        id: "pattern-kill",
        reason:
          "pattern-based process kill; locate the PID with pgrep -a, verify it, then kill <PID>",
      };
    }

    if ((cmd === "nohup" || cmd === "disown") && !remoteHost) {
      return {
        policy: "forbidden",
        id: "detached-process",
        reason:
          "detaching a local background process; use run_in_background (a managed job) instead — a detach inside a remote command is exempt",
      };
    }

    if (cmd === "find" || cmd === "rg" || cmd === "du") {
      if (stmt.args.some((a) => a === "/")) {
        return {
          policy: "held",
          id: "unbounded-scan",
          reason: "unbounded disk scan",
        };
      }
    }

    if (cmd === "timeout") {
      let durationIdx = 0;
      while (durationIdx < stmt.args.length) {
        const flag = stmt.args[durationIdx] ?? "";
        if (flag === "--") {
          durationIdx += 1;
          break;
        }
        if (!flag.startsWith("-") || flag === "-") break;
        durationIdx +=
          flag === "-s" || flag === "-k" || flag === "--signal" || flag === "--kill-after" ? 2 : 1;
      }
      const seconds = parseSleepSeconds(stmt.args[durationIdx] ?? "");
      const bodyText = stmt.args.slice(durationIdx + 1).join(" ");
      if (
        Number.isFinite(seconds) &&
        seconds >= 100 &&
        /\b(?:while|until)\b/u.test(bodyText) &&
        /\bsleep\b/u.test(bodyText)
      ) {
        return {
          policy: "held",
          id: "poll-loop",
          reason:
            "a long timeout wrapper around a poll loop cannot see its producer die; " +
            "start the work as a background job and wait on it with job_output({ job_id, match })",
        };
      }
    }

    if (cmd === "sleep" && !remoteHost && !isRemoteWrapper(stmt)) {
      let totalSeconds = 0;
      for (const arg of stmt.args) {
        const secs = parseSleepSeconds(arg);
        if (Number.isFinite(secs)) totalSeconds += secs;
      }
      if (totalSeconds >= 60) {
        return {
          policy: "held",
          id: "silent-wait",
          reason:
            "a long silent sleep is indistinguishable from a hung command; " +
            "start it as a background job when the wait itself must be watchable",
        };
      }
    }

    if (stmt.pipedFromPrev && (cmd === "sh" || cmd === "bash" || cmd === "zsh")) {
      let prevIdx = i - 1;
      while (prevIdx >= 0 && statements[prevIdx]?.raw === stmt.raw) {
        prevIdx -= 1;
      }
      const prev = prevIdx >= 0 ? statements[prevIdx] : undefined;
      const prevCmd = prev?.command.split("/").pop() ?? "";
      if (prevCmd === "curl" || prevCmd === "wget") {
        return {
          policy: "held",
          id: "pipe-to-shell",
          reason: "piping a download into a shell",
        };
      }
    }
  }

  return undefined;
}

/** Catastrophic-only guard for inline `bash({ code, language })` scripts (Python / Node). */
export function judgeInlineCode(code: string, language?: string): AdmissionVerdict | undefined {
  if (typeof code !== "string" || code.trim() === "") return undefined;

  if (
    /\brmtree\s*\(\s*['"]\/+['"]/u.test(code) ||
    /\brm(?:Sync)?\s*\(\s*['"]\/+['"][^)]*recursive\s*:\s*true/u.test(code)
  ) {
    return {
      policy: "forbidden",
      id: "inline-root-delete",
      reason: `recursive delete of filesystem root in inline ${language ?? "script"} code`,
    };
  }

  if (
    /['"]\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*)['"]/u.test(code) &&
    /\b(?:open|writeFile|createWriteStream|write)\b/u.test(code)
  ) {
    return {
      policy: "forbidden",
      id: "inline-raw-device-write",
      reason: "raw block device write in inline script",
    };
  }

  if (
    /\b(?:system|popen|run|Popen|call|check_call|exec|execSync|spawn|spawnSync)\s*\([^)]*['"`][^'"`]*\b(?:pkill|killall)\b/u.test(
      code,
    )
  ) {
    return {
      policy: "forbidden",
      id: "pattern-kill",
      reason:
        "pattern-based process kill in inline code; locate the PID with pgrep -a, verify it, then kill <PID>",
    };
  }

  return undefined;
}

/** Extract a canonical 2-token command family signature for `kagari-thrash-guard`. */
export function commandFamilyOf(command: string): string | undefined {
  const stmts = parseShellStatements(command);
  if (stmts.length === 0) return undefined;
  let idx = stmts.length - 1;
  while (idx > 0 && stmts[idx]?.pipedFromPrev === true) {
    const viewer = stmts[idx]?.command.split("/").pop() ?? stmts[idx]?.command ?? "";
    if (!PIPE_VIEWERS.has(viewer)) break;
    idx -= 1;
  }
  const target = stmts[idx];
  if (target === undefined) return undefined;
  const base = target.command.split("/").pop() ?? target.command;
  const sub = target.args.find((a) => !a.startsWith("-"));
  return sub === undefined ? base : `${base} ${sub}`;
}

/** Whether every statement in a shell command is a pure read-only observation command. */
export function isReadOnlyBashCommand(command: string): boolean {
  const stmts = parseShellStatements(command);
  if (stmts.length === 0) return false;
  for (const stmt of stmts) {
    const redirects = findUnquotedRedirectTargets(stmt.raw);
    if (redirects.some((t) => t !== "/dev/null")) return false;

    const cmd = stmt.command.split("/").pop() ?? stmt.command;
    if (READONLY_COMMANDS.has(cmd)) continue;
    if (cmd === "git") {
      let i = 0;
      while (i < stmt.args.length && (stmt.args[i]?.startsWith("-") ?? false)) {
        const flag = stmt.args[i];
        i +=
          flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree" ? 2 : 1;
      }
      const sub = stmt.args[i];
      if (sub !== undefined && READONLY_GIT_SUBCOMMANDS.has(sub)) continue;
      if (sub === "branch") {
        const rest = stmt.args.slice(i + 1);
        const mutates = rest.some(
          (a) =>
            a === "-d" ||
            a === "-D" ||
            a === "-m" ||
            a === "-M" ||
            a === "--delete" ||
            a === "--move",
        );
        if (!mutates) continue;
      }
      return false;
    }
    if (cmd === "find") {
      const mutates = stmt.args.some(
        (a) =>
          a === "-delete" || a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir",
      );
      if (!mutates) continue;
    }
    return false;
  }
  return true;
}
