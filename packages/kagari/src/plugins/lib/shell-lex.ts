/**
 * Lightweight POSIX shell command-position lexer.
 *
 * Splits POSIX shell strings respecting single/double quotes, backslash
 * escapes, comments, and heredocs (`<<EOF ... EOF`) so admission rules and
 * guards inspect only real command tokens and unquoted redirection targets.
 * @module plugins/lib/shell-lex
 */

export interface ShellStatement {
  readonly env: string[];
  readonly command: string;
  readonly args: string[];
  readonly pipedFromPrev: boolean;
  readonly raw: string;
}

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

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/u;

/**
 * Extract executable command substitutions (`$(...)` and backticks) from a raw
 * shell snippet, ignoring single-quoted strings.
 */
export function extractCommandSubstitutions(raw: string): string[] {
  const found: string[] = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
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
    if (inSingle) continue;

    if (ch === "$" && raw[i + 1] === "(" && raw[i + 2] !== "(") {
      let depth = 1;
      let innerSingle = false;
      let innerDouble = false;
      const start = i + 2;
      let j = start;
      for (; j < raw.length && depth > 0; j += 1) {
        const c = raw[j];
        if (c === "\\" && !innerSingle) {
          j += 1;
          continue;
        }
        if (c === "'" && !innerDouble) {
          innerSingle = !innerSingle;
          continue;
        }
        if (c === '"' && !innerSingle) {
          innerDouble = !innerDouble;
          continue;
        }
        if (!innerSingle && !innerDouble) {
          if (c === "(") depth += 1;
          else if (c === ")") depth -= 1;
        }
      }
      if (depth === 0) {
        const body = raw.slice(start, j - 1).trim();
        if (body !== "") found.push(body);
        i = j - 1;
      }
      continue;
    }

    if (ch === "`") {
      const start = i + 1;
      let j = start;
      for (; j < raw.length; j += 1) {
        if (raw[j] === "\\") {
          j += 1;
          continue;
        }
        if (raw[j] === "`") break;
      }
      if (j < raw.length && raw[j] === "`") {
        const body = raw.slice(start, j).trim();
        if (body !== "") found.push(body);
        i = j;
      }
    }
  }

  return found;
}

/**
 * Find unquoted output redirection targets (`> target`, `>> target`, `&> target`)
 * in a raw shell snippet.
 */
export function findUnquotedRedirectTargets(raw: string): string[] {
  const targets: string[] = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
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
    if (inSingle || inDouble) continue;

    if (ch === ">") {
      let j = i + 1;
      if (raw[j] === ">" || raw[j] === "|") j += 1;
      if (raw[j] === "&") {
        i = j;
        continue;
      }
      while (j < raw.length && (raw[j] === " " || raw[j] === "\t")) j += 1;
      let target = "";
      let qSingle = false;
      let qDouble = false;
      for (; j < raw.length; j += 1) {
        const c = raw[j];
        if (c === "\\" && !qSingle && j + 1 < raw.length) {
          target += raw[j + 1] ?? "";
          j += 1;
          continue;
        }
        if (c === "'" && !qDouble) {
          qSingle = !qSingle;
          continue;
        }
        if (c === '"' && !qSingle) {
          qDouble = !qDouble;
          continue;
        }
        if (
          !qSingle &&
          !qDouble &&
          (c === " " || c === "\t" || c === ";" || c === "&" || c === "|")
        ) {
          break;
        }
        target += c ?? "";
      }
      if (target !== "") targets.push(target);
      i = j - 1;
    }
  }

  return targets;
}

/** Extract the inline script argument passed to `sh -c <script>` / `bash -lc <script>`. */
export function extractSubshellScript(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    if (arg === "-c" || (/^-[A-Za-z]*c[A-Za-z]*$/u.test(arg) && !arg.startsWith("--"))) {
      return args[i + 1];
    }
  }
  return undefined;
}

function stripHeredocs(input: string): string {
  const lines = input.split("\n");
  const out: string[] = [];
  const pendingDelims: string[] = [];

  for (const line of lines) {
    if (pendingDelims.length > 0) {
      const trimmed = line.replace(/^\t+/u, "").trimEnd();
      if (trimmed === pendingDelims[0]) {
        pendingDelims.shift();
      }
      continue;
    }
    out.push(line);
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
 * Tokenize a POSIX shell string into simple statements separated by
 * `;`, `&&`, `||`, `|`, `&`, `\n`.
 */
export function parseShellStatements(input: string): ShellStatement[] {
  if (typeof input !== "string" || input.trim() === "") return [];
  const cleaned = stripHeredocs(input);

  const rawStmts: Array<{ tokens: string[]; pipedFromPrev: boolean; raw: string }> = [];
  let tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let pipedFromPrev = false;
  let stmtStart = 0;

  const pushToken = (): void => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };

  const pushStmt = (endIdx: number, nextPiped: boolean): void => {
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
    const ch = cleaned[i] ?? "";
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < cleaned.length) {
        current += cleaned[i + 1] ?? "";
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
      current += cleaned[i + 1] ?? "";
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

  const result: ShellStatement[] = [];
  for (const rawStmt of rawStmts) {
    let idx = 0;
    const list = rawStmt.tokens;
    while (idx < list.length && SHELL_KEYWORDS.has(list[idx] ?? "")) idx += 1;
    const env: string[] = [];
    while (idx < list.length) {
      const token = list[idx] ?? "";
      if (token === "env") {
        idx += 1;
      } else if (ENV_ASSIGN.test(token)) {
        env.push(token);
        idx += 1;
      } else {
        break;
      }
    }
    if (list[idx] === "sudo") {
      idx += 1;
      while (idx < list.length && (list[idx]?.startsWith("-") ?? false)) idx += 1;
      while (idx < list.length && ENV_ASSIGN.test(list[idx] ?? "")) {
        const token = list[idx];
        if (token !== undefined) env.push(token);
        idx += 1;
      }
    }
    const command = list[idx];
    if (command === undefined) continue;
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

export {
  commandFamilyOf,
  isReadOnlyBashCommand,
  judgeInlineCode,
  judgeShellStatements,
  type AdmissionVerdict,
} from "./shell-policy.ts";
