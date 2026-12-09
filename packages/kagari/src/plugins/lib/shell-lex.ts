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
  "{",
  "}",
  "builtin",
]);

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/u;

const SUDO_ARG_FLAGS = new Set([
  "-u",
  "-g",
  "-C",
  "-h",
  "-p",
  "-r",
  "-t",
  "-T",
  "-U",
  "-D",
  "-R",
  "--user",
  "--group",
  "--close-from",
  "--host",
  "--prompt",
  "--role",
  "--type",
  "--command-timeout",
  "--other-user",
  "--chdir",
]);
const SUDO_SHORT_BOOL_CHARS = new Set([
  "A",
  "b",
  "B",
  "E",
  "H",
  "i",
  "k",
  "K",
  "l",
  "n",
  "P",
  "s",
  "S",
  "v",
]);
const SUDO_SHORT_ARG_CHARS = new Set(["u", "g", "C", "h", "p", "r", "t", "T", "U", "D", "R"]);
const ENV_ARG_FLAGS = new Set(["-u", "-C", "-a", "-P", "--unset", "--chdir", "--argv0"]);
const ENV_SPLIT_FLAGS = new Set(["-S", "--split-string"]);
const TIMEOUT_ARG_FLAGS = new Set(["-s", "-k", "--signal", "--kill-after"]);

function timeoutFlagTakesArg(flag: string): boolean {
  if (TIMEOUT_ARG_FLAGS.has(flag)) return true;
  return /^-[A-Za-jl-rt-z]+[sk]$/u.test(flag);
}

function sudoFlagTakesArg(flag: string): boolean {
  if (SUDO_ARG_FLAGS.has(flag)) return true;
  if (!flag.startsWith("-") || flag.startsWith("--") || flag.length <= 2) return false;
  const last = flag[flag.length - 1] ?? "";
  if (!SUDO_SHORT_ARG_CHARS.has(last)) return false;
  for (let i = 1; i < flag.length - 1; i += 1) {
    if (!SUDO_SHORT_BOOL_CHARS.has(flag[i] ?? "")) return false;
  }
  return true;
}

function splitEnvStringTokens(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      has = true;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < raw.length) {
        cur += raw[i + 1] ?? "";
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      has = true;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length) {
      cur += raw[i + 1] ?? "";
      i += 1;
      has = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      has = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      has = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (has) {
        out.push(cur);
        cur = "";
        has = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) out.push(cur);
  return out;
}

function consumeSudoWrapper(list: readonly string[], startIdx: number, env: string[]): number {
  let idx = startIdx + 1;
  while (idx < list.length) {
    const flag = list[idx] ?? "";
    if (flag === "--") {
      idx += 1;
      break;
    }
    if (!flag.startsWith("-") || flag === "-") break;
    idx += sudoFlagTakesArg(flag) ? 2 : 1;
  }
  while (idx < list.length && ENV_ASSIGN.test(list[idx] ?? "")) {
    const token = list[idx];
    if (token !== undefined) env.push(token);
    idx += 1;
  }
  return idx;
}

function consumeEnvWrapper(list: string[], startIdx: number, env: string[]): number {
  let idx = startIdx + 1;
  while (idx < list.length) {
    const token = list[idx] ?? "";
    if (token === "--") {
      idx += 1;
      break;
    }
    if (ENV_ASSIGN.test(token)) {
      env.push(token);
      idx += 1;
      continue;
    }
    if (ENV_SPLIT_FLAGS.has(token)) {
      const splitArg = list[idx + 1] ?? "";
      const expanded = splitEnvStringTokens(splitArg);
      list.splice(idx, Math.min(2, list.length - idx), ...expanded);
      continue;
    }
    if (token.startsWith("--split-string=")) {
      const expanded = splitEnvStringTokens(token.slice("--split-string=".length));
      list.splice(idx, 1, ...expanded);
      continue;
    }
    if (token === "-") {
      idx += 1;
      continue;
    }
    const shortSplitMatch = /^-[A-BD-OQ-RT-Zb-tv-z0]*S([\s\S]*)$/u.exec(token);
    if (shortSplitMatch !== null) {
      const inlineArg = shortSplitMatch[1] ?? "";
      if (inlineArg !== "") {
        const expanded = splitEnvStringTokens(inlineArg);
        list.splice(idx, 1, ...expanded);
      } else {
        const splitArg = list[idx + 1] ?? "";
        const expanded = splitEnvStringTokens(splitArg);
        list.splice(idx, Math.min(2, list.length - idx), ...expanded);
      }
      continue;
    }
    if (ENV_ARG_FLAGS.has(token) || /^-[A-BD-OQ-RT-Zb-tv-z0]*[uCaP]$/u.test(token)) {
      idx += 2;
      continue;
    }
    if (/^-[A-BD-OQ-RT-Zb-tv-z0]*[uCaP].+$/u.test(token)) {
      idx += 1;
      continue;
    }
    if (token.startsWith("-")) {
      idx += 1;
      continue;
    }
    break;
  }
  while (idx < list.length && ENV_ASSIGN.test(list[idx] ?? "")) {
    const token = list[idx];
    if (token !== undefined) env.push(token);
    idx += 1;
  }
  return idx;
}

function consumeCommandWrapper(list: readonly string[], startIdx: number): number {
  let idx = startIdx + 1;
  while (idx < list.length) {
    const flag = list[idx] ?? "";
    if (flag === "--") {
      idx += 1;
      break;
    }
    if (/^-[pvV]+$/u.test(flag)) {
      idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

function consumeExecWrapper(list: readonly string[], startIdx: number): number {
  let idx = startIdx + 1;
  while (idx < list.length) {
    const flag = list[idx] ?? "";
    if (flag === "--") {
      idx += 1;
      break;
    }
    if (/^-[cl]*a$/u.test(flag)) {
      idx += 2;
      continue;
    }
    if (/^-[cl]*a.+$/u.test(flag) || /^-[cl]+$/u.test(flag)) {
      idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

function consumeTimeWrapper(list: readonly string[], startIdx: number): number {
  let idx = startIdx + 1;
  while (idx < list.length) {
    const flag = list[idx] ?? "";
    if (flag === "--") {
      idx += 1;
      break;
    }
    if (flag === "-p") {
      idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

function consumeNohupWrapper(list: readonly string[], startIdx: number): number {
  let idx = startIdx + 1;
  if (list[idx] === "--") idx += 1;
  return idx;
}

function consumeTimeoutWrapper(list: readonly string[], startIdx: number): number {
  let idx = startIdx + 1;
  while (idx < list.length) {
    const flag = list[idx] ?? "";
    if (flag === "--") {
      idx += 1;
      break;
    }
    if (!flag.startsWith("-") || flag === "-") break;
    idx += timeoutFlagTakesArg(flag) ? 2 : 1;
  }
  // Consume the positional <duration> operand.
  if (idx < list.length) idx += 1;
  return idx;
}

function scanBalancedParen(raw: string, openParenIdx: number): number {
  let depth = 1;
  let innerSingle = false;
  let innerDouble = false;
  let j = openParenIdx + 1;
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
  return depth === 0 ? j - 1 : -1;
}

/**
 * Extract executable command and process substitutions (`$(...)`, backticks,
 * `<(...)`, `>(...)`) from a raw shell snippet, ignoring single-quoted strings
 * unless `ignoreQuotes` is set (for unquoted heredoc bodies).
 */
export function extractCommandSubstitutions(
  raw: string,
  options: { readonly ignoreQuotes?: boolean } = {},
): string[] {
  const ignoreQuotes = options.ignoreQuotes === true;
  const found: string[] = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && !inSingle) {
      if (ignoreQuotes) {
        const next = raw[i + 1];
        if (next === "$" || next === "`" || next === "\\" || next === "\n") {
          i += 1;
        }
      } else {
        i += 1;
      }
      continue;
    }
    if (!ignoreQuotes) {
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (inSingle) continue;
    }

    if (ch === "$" && raw[i + 1] === "(" && raw[i + 2] !== "(") {
      const closeIdx = scanBalancedParen(raw, i + 1);
      if (closeIdx !== -1) {
        const body = raw.slice(i + 2, closeIdx).trim();
        if (body !== "") found.push(body);
        i = closeIdx;
      }
      continue;
    }

    if (!ignoreQuotes && !inDouble && (ch === "<" || ch === ">") && raw[i + 1] === "(") {
      const closeIdx = scanBalancedParen(raw, i + 1);
      if (closeIdx !== -1) {
        const body = raw.slice(i + 2, closeIdx).trim();
        if (body !== "") found.push(body);
        i = closeIdx;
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

/** Extract the inline script argument passed to `sh -c <script>` / `bash -lc -- <script>`. */
export function extractSubshellScript(args: readonly string[]): string | undefined {
  let sawC = false;
  let endOptions = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) break;
    if (!endOptions) {
      if (arg === "--") {
        endOptions = true;
        continue;
      }
      if (arg === "-o" || arg === "+o") {
        i += 1;
        continue;
      }
      if (arg === "-c" || (/^-[A-Za-z]*c[A-Za-z]*$/u.test(arg) && !arg.startsWith("--"))) {
        sawC = true;
        continue;
      }
      if (arg.startsWith("-") && arg.length > 1) {
        continue;
      }
    }
    return sawC ? arg : undefined;
  }
  return undefined;
}

function findArithClose(line: string, startIdx: number): number {
  let parenDepth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let j = startIdx; j < line.length; j += 1) {
    const c = line[j];
    if (c === "\\" && !inSingle) {
      j += 1;
      continue;
    }
    if (c === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (c === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (c === "(") {
      parenDepth += 1;
    } else if (c === ")") {
      if (parenDepth > 0) {
        parenDepth -= 1;
      } else if (line[j + 1] === ")") {
        return j + 1;
      } else {
        return -1;
      }
    }
  }
  return -1;
}

function parseHeredocDelimiter(
  line: string,
  startIdx: number,
): { readonly delim: string; readonly quoted: boolean; readonly endIdx: number } | undefined {
  let j = startIdx;
  let delim = "";
  let quoted = false;
  while (j < line.length) {
    const c = line[j] ?? "";
    if (
      c === " " ||
      c === "\t" ||
      c === "\r" ||
      c === ";" ||
      c === "&" ||
      c === "|" ||
      c === "<" ||
      c === ">" ||
      c === "(" ||
      c === ")" ||
      c === "#"
    ) {
      break;
    }
    if (c === "'" || c === '"') {
      quoted = true;
      const quote = c;
      j += 1;
      while (j < line.length && line[j] !== quote) {
        if (quote === '"' && line[j] === "\\" && j + 1 < line.length) {
          delim += line[j + 1] ?? "";
          j += 2;
        } else {
          delim += line[j] ?? "";
          j += 1;
        }
      }
      if (j < line.length && line[j] === quote) j += 1;
      continue;
    }
    if (c === "\\" && j + 1 < line.length) {
      quoted = true;
      delim += line[j + 1] ?? "";
      j += 2;
      continue;
    }
    delim += c;
    j += 1;
  }
  if (delim === "") return undefined;
  return { delim, quoted, endIdx: j };
}

interface PendingHeredoc {
  readonly delim: string;
  readonly quoted: boolean;
  readonly stripTabs: boolean;
  readonly bodyLines: string[];
}

function stripHeredocs(input: string): string {
  const lines = input.split("\n");
  const out: string[] = [];
  const pendingDelims: PendingHeredoc[] = [];

  const flushUnquotedHeredoc = (entry: PendingHeredoc): void => {
    if (entry.quoted || entry.bodyLines.length === 0) return;
    const subs = extractCommandSubstitutions(entry.bodyLines.join("\n"), { ignoreQuotes: true });
    for (const sub of subs) {
      out.push(sub);
    }
  };

  for (const line of lines) {
    const active = pendingDelims[0];
    if (active !== undefined) {
      const candidate = active.stripTabs ? line.replace(/^\t+/u, "").trimEnd() : line.trimEnd();
      if (candidate === active.delim) {
        pendingDelims.shift();
        flushUnquotedHeredoc(active);
      } else if (!active.quoted) {
        active.bodyLines.push(line);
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
      // Do not mistake bitshift `<<` inside `$((...))` or `((...))` for a heredoc.
      if (!inSingle && ch === "$" && line[i + 1] === "(" && line[i + 2] === "(") {
        const closeIdx = findArithClose(line, i + 3);
        if (closeIdx !== -1) {
          i = closeIdx;
          continue;
        }
      }
      if (!inSingle && !inDouble && ch === "(" && line[i + 1] === "(") {
        const closeIdx = findArithClose(line, i + 2);
        if (closeIdx !== -1) {
          i = closeIdx;
          continue;
        }
      }
      if (!inSingle && !inDouble && ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
        let j = i + 2;
        let stripTabs = false;
        if (line[j] === "-") {
          stripTabs = true;
          j += 1;
        }
        while (j < line.length && (line[j] === " " || line[j] === "\t")) j += 1;
        const parsed = parseHeredocDelimiter(line, j);
        if (parsed !== undefined) {
          pendingDelims.push({
            delim: parsed.delim,
            quoted: parsed.quoted,
            stripTabs,
            bodyLines: [],
          });
          i = Math.max(i, parsed.endIdx - 1);
        } else {
          i = j;
        }
      }
    }
  }
  for (const remaining of pendingDelims) {
    flushUnquotedHeredoc(remaining);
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
  let braceDepth = 0;
  let pipedFromPrev = false;
  let stmtStart = 0;

  const pushToken = (): void => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
      braceDepth = 0;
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
    if (ch === "(") {
      if (
        hasToken &&
        (current.endsWith("$") || current.endsWith("<") || current.endsWith(">"))
      ) {
        const closeIdx = scanBalancedParen(cleaned, i);
        if (closeIdx !== -1) {
          current += cleaned.slice(i, closeIdx + 1);
          i = closeIdx;
          continue;
        }
      }
      pushStmt(i, tokens.length === 0 && !hasToken ? pipedFromPrev : false);
      continue;
    }
    if (ch === ")") {
      pushStmt(i, false);
      continue;
    }
    if (ch === "{") {
      if (!hasToken) {
        pushStmt(i, tokens.length === 0 ? pipedFromPrev : false);
        continue;
      }
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) {
        braceDepth -= 1;
        current += ch;
        continue;
      }
      if (!hasToken) {
        pushStmt(i, false);
        continue;
      }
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
    const list = [...rawStmt.tokens];
    let idx = 0;
    const env: string[] = [];

    while (idx < list.length) {
      const token = list[idx] ?? "";
      const base = token.split("/").pop() ?? token;
      if (SHELL_KEYWORDS.has(token)) {
        idx += 1;
        continue;
      }
      if (ENV_ASSIGN.test(token)) {
        env.push(token);
        idx += 1;
        continue;
      }
      if (base === "env") {
        idx = consumeEnvWrapper(list, idx, env);
        continue;
      }
      if (base === "sudo") {
        idx = consumeSudoWrapper(list, idx, env);
        continue;
      }
      if (base === "command") {
        idx = consumeCommandWrapper(list, idx);
        continue;
      }
      if (base === "exec") {
        idx = consumeExecWrapper(list, idx);
        continue;
      }
      if (base === "time") {
        idx = consumeTimeWrapper(list, idx);
        continue;
      }
      if (base === "nohup") {
        result.push({
          env: [...env],
          command: token,
          args: list.slice(idx + 1),
          pipedFromPrev: rawStmt.pipedFromPrev,
          raw: rawStmt.raw,
        });
        idx = consumeNohupWrapper(list, idx);
        continue;
      }
      if (base === "timeout") {
        result.push({
          env: [...env],
          command: token,
          args: list.slice(idx + 1),
          pipedFromPrev: rawStmt.pipedFromPrev,
          raw: rawStmt.raw,
        });
        idx = consumeTimeoutWrapper(list, idx);
        continue;
      }
      break;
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
