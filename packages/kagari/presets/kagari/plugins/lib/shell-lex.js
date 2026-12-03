/**
 * Lightweight POSIX shell command-position lexer & admission rule evaluator.
 *
 * 中文说明：供 `kagari-admission` 与 `kagari-thrash-guard` 共用的纯函数层（纳入 `lib/*.js`
 * 100% 严格 `checkJs`）：
 * - 按 POSIX 引号（单引号/双引号/反斜杠）、注释与 heredoc（`<<EOF ... EOF`）准确切分简单语句，
 *   只审查真正处于命令位的 token 与管道/重定向目标，避免 `git commit -m "rm -rf /"` 等参数误报；
 * - 同时提供 `bash({ code, language })` 的灾难级内联代码审计（仅拦根目录递归删除、写原始块设备
 *   与模式强杀，不干扰正常数据分析与绘图脚本）。
 */

/**
 * @typedef {object} ShellStatement
 * @property {string[]} env
 * @property {string} command
 * @property {string[]} args
 * @property {boolean} pipedFromPrev
 * @property {string} raw
 */

/**
 * @typedef {object} AdmissionVerdict
 * @property {"forbidden" | "held"} policy
 * @property {string} id
 * @property {string} reason
 */

const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "for",
  "case",
  "esac",
  "!",
  "time",
  "exec",
  "command",
  "builtin",
]);

const REMOTE_INVOKERS = new Set(["ssh", "kubectl", "oc", "docker", "podman", "gcloud"]);

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/u;

/**
 * Strip heredoc bodies (`<<[-] ['"]?DELIM['"]? ... DELIM`) so quoted payload lines
 * are never misparsed as executable shell commands.
 * @param {string} input
 * @returns {string}
 */
function stripHeredocs(input) {
  const lines = input.split("\n");
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const pendingDelims = [];

  for (const line of lines) {
    if (pendingDelims.length > 0) {
      const trimmed = line.replace(/^\t+/u, "").trimEnd();
      if (trimmed === pendingDelims[0]) {
        pendingDelims.shift();
      }
      continue;
    }
    out.push(line);
    // Find unquoted heredoc operators `<<` or `<<-` (not `<<<` here-string).
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === "\\" && !inSingle) {
        i += 1;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (!inSingle && !inDouble && ch === "#") break;
      if (!inSingle && !inDouble && ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
        let j = i + 2;
        if (line[j] === "-") j += 1;
        while (j < line.length && (line[j] === " " || line[j] === "\t")) j += 1;
        const m = /^(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z0-9_.-]+))/u.exec(line.slice(j));
        if (m !== null) {
          const delim = m[1] ?? m[2] ?? m[3];
          if (delim !== undefined && delim !== "") pendingDelims.push(delim);
        }
        i = j;
      }
    }
  }
  return out.join("\n");
}

/**
 * Tokenize a POSIX shell string into simple statements separated by `;`, `&&`, `||`, `|`, `&`, `\n`.
 * Quoted text stays attached as literal argument tokens and never splits statements.
 * @param {string} input
 * @returns {ShellStatement[]}
 */
export function parseShellStatements(input) {
  if (typeof input !== "string" || input.trim() === "") return [];
  const cleaned = stripHeredocs(input);

  /** @type {Array<{ tokens: string[], pipedFromPrev: boolean, raw: string }>} */
  const rawStmts = [];
  /** @type {string[]} */
  let tokens = [];
  let current = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let pipedFromPrev = false;
  let stmtStart = 0;

  const pushToken = () => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };

  /**
   * @param {number} endIdx
   * @param {boolean} nextPiped
   */
  const pushStmt = (endIdx, nextPiped) => {
    pushToken();
    if (tokens.length > 0) {
      rawStmts.push({
        tokens,
        pipedFromPrev,
        raw: cleaned.slice(stmtStart, endIdx).trim(),
      });
      tokens = [];
    }
    pipedFromPrev = nextPiped;
    stmtStart = endIdx + 1;
  };

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < cleaned.length) {
        current += cleaned[i + 1];
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < cleaned.length) {
      current += cleaned[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "#" && !hasToken) {
      while (i < cleaned.length && cleaned[i] !== "\n") i += 1;
      pushStmt(i, false);
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      pushToken();
      continue;
    }
    if (ch === "\n" || ch === ";") {
      pushStmt(i, false);
      continue;
    }
    if (ch === "&") {
      if (cleaned[i + 1] === "&") {
        pushStmt(i, false);
        i += 1;
        stmtStart = i + 1;
      } else {
        // Check for fd redirect like `2>&1` or `&>` — keep as token rather than separator.
        const prev = cleaned[i - 1];
        const next = cleaned[i + 1];
        if (prev === ">" || next === ">") {
          current += ch;
          hasToken = true;
        } else {
          pushStmt(i, false);
        }
      }
      continue;
    }
    if (ch === "|") {
      if (cleaned[i + 1] === "|") {
        pushStmt(i, false);
        i += 1;
        stmtStart = i + 1;
      } else {
        pushStmt(i, true);
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  pushStmt(cleaned.length, false);

  /** @type {ShellStatement[]} */
  const result = [];
  for (const rawStmt of rawStmts) {
    let idx = 0;
    const list = rawStmt.tokens;
    while (idx < list.length && SHELL_KEYWORDS.has(list[idx])) idx += 1;
    /** @type {string[]} */
    const env = [];
    while (idx < list.length && (ENV_ASSIGN.test(list[idx]) || list[idx] === "env")) {
      if (list[idx] !== "env") env.push(list[idx]);
      idx += 1;
    }
    // Skip sudo flags (`sudo -E cmd`, `sudo cmd`) so `sudo rm -rf /` is still judged on `rm`.
    if (list[idx] === "sudo") {
      idx += 1;
      while (idx < list.length && list[idx].startsWith("-")) idx += 1;
      while (idx < list.length && ENV_ASSIGN.test(list[idx])) {
        env.push(list[idx]);
        idx += 1;
      }
    }
    if (idx >= list.length) continue;
    const command = list[idx];
    const args = list.slice(idx + 1);
    result.push({
      env,
      command,
      args,
      pipedFromPrev: rawStmt.pipedFromPrev,
      raw: rawStmt.raw,
    });
  }
  return result;
}

/**
 * Parse a POSIX `sleep` duration string into seconds (returns NaN when unparseable).
 * @param {string} raw
 * @returns {number}
 */
function parseSleepSeconds(raw) {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/u.exec(raw);
  if (m === null) return Number.NaN;
  const n = Number(m[1]);
  const unit = m[2];
  if (unit === "m") return n * 60;
  if (unit === "h") return n * 3600;
  if (unit === "d") return n * 86400;
  return n;
}

/**
 * Whether an rm argument list carries recursive (`-r`/`-R`/`--recursive`) and/or force (`-f`/`--force`) flags.
 * @param {readonly string[]} args
 * @returns {{ recursive: boolean, force: boolean, targets: string[] }}
 */
function inspectRmArgs(args) {
  let recursive = false;
  let force = false;
  let endFlags = false;
  /** @type {string[]} */
  const targets = [];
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

/**
 * Whether a target path is the filesystem root `/` (or `/*`).
 * @param {string} target
 * @returns {boolean}
 */
function isRootTarget(target) {
  return target === "/" || target === "/*" || /^\/+$/u.test(target);
}

/**
 * Whether a command is a remote wrapper (ssh, kubectl, docker, pai.py, dlc...).
 * @param {ShellStatement} stmt
 * @returns {boolean}
 */
function isRemoteWrapper(stmt) {
  const base = stmt.command.split("/").pop() ?? stmt.command;
  if (REMOTE_INVOKERS.has(base)) return true;
  return stmt.args.some(
    (arg) => /(?:^|\/)pai\.py$/u.test(arg) || /^dlc[0-9a-z]*$/u.test(arg),
  );
}

/**
 * Evaluate built-in admission rules structurally on parsed POSIX shell statements.
 * @param {readonly ShellStatement[]} statements
 * @param {{ remoteHost?: boolean }} [options]
 * @returns {AdmissionVerdict | undefined}
 */
export function judgeShellStatements(statements, options = {}) {
  const remoteHost = options.remoteHost === true;

  for (let i = 0; i < statements.length; i += 1) {
    const stmt = statements[i];
    const cmd = stmt.command.split("/").pop() ?? stmt.command;

    // 1. rm -rf / (forbidden) & rm -r ... (held)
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
        return {
          policy: "held",
          id: "recursive-rm",
          reason: "recursive delete",
        };
      }
    }

    // 2. chmod -R 777 / (forbidden)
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

    // 3. dd ... of=/dev/... (forbidden)
    if (cmd === "dd" && stmt.args.some((a) => a.startsWith("of=/dev/"))) {
      return {
        policy: "forbidden",
        id: "raw-device-write",
        reason: "raw device write",
      };
    }

    // 4. mkfs / mkfs.* (forbidden)
    if (cmd === "mkfs" || /^mkfs\.[a-z0-9]+$/u.test(cmd)) {
      return {
        policy: "forbidden",
        id: "mkfs",
        reason: "filesystem format",
      };
    }

    // 5. pkill / killall (forbidden)
    if (cmd === "pkill" || cmd === "killall") {
      return {
        policy: "forbidden",
        id: "pattern-kill",
        reason:
          "pattern-based process kill; locate the PID with pgrep -a, verify it, then kill <PID>",
      };
    }

    // 6. nohup / disown locally (forbidden; exempt on remote host or inside remote wrapper)
    if ((cmd === "nohup" || cmd === "disown") && !remoteHost) {
      return {
        policy: "forbidden",
        id: "detached-process",
        reason:
          "detaching a local background process; use run_in_background (a managed job) instead — a detach inside a remote command is exempt",
      };
    }

    // 7. Unbounded root scan: find / | rg / | du / (held)
    if (cmd === "find" || cmd === "rg" || cmd === "du") {
      if (stmt.args.some((a) => a === "/")) {
        return {
          policy: "held",
          id: "unbounded-scan",
          reason: "unbounded disk scan",
        };
      }
    }

    // 8. Long timeout wrapper around a shell poll loop (held)
    if (cmd === "timeout") {
      // Skip timeout flags (-s, -k, --signal, etc.) to find duration token.
      let durationIdx = 0;
      while (durationIdx < stmt.args.length && stmt.args[durationIdx].startsWith("-")) {
        const flag = stmt.args[durationIdx];
        durationIdx += flag === "-s" || flag === "-k" ? 2 : 1;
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

    // 9. Long silent sleep >= 60s (held; exempt inside remote wrapper)
    if (cmd === "sleep" && !isRemoteWrapper(stmt)) {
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

    // 10. curl ... | sh/bash/zsh (held)
    if (stmt.pipedFromPrev && (cmd === "sh" || cmd === "bash" || cmd === "zsh")) {
      const prev = statements[i - 1];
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

/**
 * Catastrophic-only guard for inline `bash({ code, language })` scripts (Python / Node).
 * Narrowly targets irreversible filesystem/device destruction and pattern kills so normal
 * computation, analysis, and plotting scripts are never hindered.
 * @param {string} code
 * @param {string | undefined} language
 * @returns {AdmissionVerdict | undefined}
 */
export function judgeInlineCode(code, language) {
  if (typeof code !== "string" || code.trim() === "") return undefined;

  // Root recursive deletion in Python (`shutil.rmtree('/')`) or Node (`rmSync('/', { recursive: true })`).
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

  // Raw block device writes (e.g. open('/dev/sda', 'wb') or createWriteStream('/dev/nvme0n1')).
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

  // Pattern kill spawned from inline code (`os.system("pkill ...")`, `subprocess.run(["pkill", ...])`, `execSync("killall ...")`).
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

/**
 * Extract a canonical 2-token command family signature for `kagari-thrash-guard`
 * (e.g. `pnpm --filter foo test` -> `pnpm --filter`, `cargo check --all` -> `cargo check`).
 * @param {string} command
 * @returns {string | undefined}
 */
export function commandFamilyOf(command) {
  const stmts = parseShellStatements(command);
  if (stmts.length === 0) return undefined;
  const last = stmts[stmts.length - 1];
  const base = last.command.split("/").pop() ?? last.command;
  const sub = last.args.find((a) => !a.startsWith("-"));
  return sub === undefined ? base : `${base} ${sub}`;
}
