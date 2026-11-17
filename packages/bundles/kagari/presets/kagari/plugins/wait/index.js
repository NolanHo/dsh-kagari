/**
 * `kagari-wait` — scheduler-owned waiting for external state.
 *
 * `wait_for` blocks one tool call until a file, probe command, process, or
 * fixed delay reaches the requested state. The poll loop lives here: it creates
 * no job and fires no completion notice, which is the difference from
 * `sleep N` + probe commands that the scheduler would promote to background
 * jobs (dsh-kagari#2, symptom A).
 *
 * Timeout is a result, not an error: `satisfied:false` + `timedOut:true`.
 * Cancelling the tool call (`exec.signal`) returns `aborted:true`. Every poll
 * records a bounded last observation so the caller can report what it saw.
 *
 * Probe commands run outside the bash tool, so they pass the `kagariAdmission`
 * judgement here: a forbidden command never starts, and a held command is
 * rejected because a wait probe has no job to bypass. The provider and this row
 * share one entry-local isolation realm (see the preset composition); a
 * disabled admission row therefore leaves this row waiting for the service
 * instead of running probes unguarded.
 */

import { open, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { formatDuration } from "../lib/duration.js";

export const name = "kagari-wait";

export const inject = ["tools", "shell", "shellEnv", "workingDirectory", "kagariAdmission"];

const CONDITION_KINDS = Object.freeze(["file", "command", "pid", "process", "sleep"]);

/** Condition kinds a guard may use: everything except the scheduler's own delay. */
const GUARD_KINDS = Object.freeze(["file", "command", "pid", "process"]);

const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_INTERVAL_MS = 5_000;
const MIN_INTERVAL_MS = 250;
const MAX_INTERVAL_MS = 60_000;
/** Waits at or past this duration also render a human-readable form. */
const LONG_WAIT_MS = 60_000;

/** One probe command keeps a bounded budget inside the outer wait. */
const POLL_COMMAND_TIMEOUT_MS = 30_000;
/** Consecutive guard probes that cannot answer before the wait gives up. */
const GUARD_UNANSWERED_LIMIT = 3;

/** Per-poll file scan bounds: chunk size and total bytes read. */
const SCAN_CHUNK_BYTES = 256 * 1024;
const SCAN_LIMIT_BYTES = 64 * 1024 * 1024;

/** Captured command output kept in one observation. */
const TAIL_CHARS = 2_000;

function invalid(message) {
  return new Error(`wait_for: ${message}`);
}

function requireString(condition, field, owner = "condition") {
  const value = condition[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw invalid(`${owner}.${field} must be a non-empty string`);
  }
  return value;
}

function optionalBoolean(condition, field, owner = "condition") {
  const value = condition[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw invalid(`${owner}.${field} must be a boolean`);
  return value;
}

function optionalInteger(condition, field, minimum, owner = "condition") {
  const value = condition[field];
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw invalid(`${owner}.${field} must be an integer >= ${minimum}`);
  }
  return value;
}

/** Clamp a caller option into its documented window. */
function boundedInteger(value, fallback, minimum, maximum, field) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`"${field}" must be a non-negative integer`);
  }
  return Math.min(Math.max(value, minimum), maximum);
}

/** Wait for `ms`, or resolve early when the signal aborts. */
function delay(ms, signal) {
  return new Promise((resolvePromise) => {
    if (signal?.aborted === true) {
      resolvePromise("aborted");
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise("aborted");
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolvePromise("elapsed");
      },
      Math.max(ms, 0),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function boundedTail(text) {
  return text.length <= TAIL_CHARS ? text : text.slice(-TAIL_CHARS);
}

/**
 * Fold text to a whitespace-neutral form for literal matching.
 *
 * Probe output is a display of state, not data: `print()`/`echo` end the stream
 * with a newline, and a status word may sit on its own indented line. Runs of
 * whitespace (newlines, the CR of a CRLF terminal, tabs) collapse to one space
 * and both ends are trimmed, so a literal segment means the same thing whatever
 * line endings and indentation the probe produces. Regular-expression clauses
 * deliberately do not use this fold: collapsing line breaks would let `.` cross
 * them and release a wait early. The observation keeps the raw text either way.
 * @param text - captured stdout.
 * @returns the folded text.
 */
function foldWhitespace(text) {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Fold whitespace runs while keeping the text's own edges.
 *
 * A caller's literal needle may use leading or trailing whitespace as a
 * boundary (" 200 " is not the tail of "HTTP 1200"). Folding without trimming
 * keeps that intent, and the observation is padded with one space on each side
 * when matched so an edge occurrence still counts.
 * @param text - the caller's literal needle.
 * @returns the folded text with its edge whitespace intact.
 */
function foldWhitespaceKeepingEdges(text) {
  return text.replace(/\s+/g, " ");
}

/** Quote one argument for a POSIX shell. */
function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Validate an optional ssh target on a command or process condition.
 *
 * The host comes from the model, so it is narrowed to what ssh accepts as a
 * destination. A leading dash would parse as an option and could route the
 * connection through an arbitrary ProxyCommand.
 */
function optionalHost(condition, owner) {
  if (condition.host === undefined) return undefined;
  const host = requireString(condition, "host", owner);
  if (!/^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/.test(host)) {
    throw invalid(`${owner}.host must be "host" or "user@host"`);
  }
  return host;
}

/**
 * Run one probe command on a remote host.
 *
 * The command is quoted as a single argument so the remote shell receives it
 * verbatim: nesting it by hand inside the outer string is where the escaping
 * goes wrong. BatchMode keeps a probe from ever blocking on a passphrase.
 */
function remoteCommand(command, host) {
  if (host === undefined) return command;
  return `ssh -o BatchMode=yes -o ConnectTimeout=10 ${shellQuote(host)} ${shellQuote(command)}`;
}

/** Marker that identifies the probe's own command line. */
const PROBE_MARKER = "KAGARI_PROCESS_PROBE";

/**
 * Probe script reporting MATCH when a live process matches the pattern.
 *
 * `pgrep` never matches itself, but its parent shell carries the whole script
 * text — which contains the pattern — and command substitution keeps that text
 * on inherited command lines. The probe therefore stamps a marker into its own
 * script and skips any process whose command line carries it; walking /proc for
 * an ancestor chain does not work, because the shell running the probe is not
 * always reachable from `$$`.
 *
 * A process whose command line cannot be read is skipped rather than reported:
 * the command-substitution subshell matches the pattern and exits before the
 * read, which used to surface as a match on a dead pid under bash.
 */
function processProbe(pattern) {
  return (
    `m=${PROBE_MARKER}; pat=${shellQuote(pattern)}; ` +
    'for h in $(pgrep -f -- "$pat" 2>/dev/null); do ' +
    "line=$(tr '\\0' ' ' < \"/proc/$h/cmdline\" 2>/dev/null); " +
    // An unreadable command line proves nothing: bash forks a subshell to run
    // the command substitution above, that subshell carries this script on its
    // own command line, and it is usually gone by the time the read happens.
    // Reporting it would be a match on a pid that does not exist.
    '[ -n "$line" ] || continue; ' +
    'case "$line" in *"$m"*) continue ;; esac; ' +
    'echo "MATCH $h"; exit 0; done; echo NONE'
  );
}

/** True while the pid exists (EPERM still proves the process exists). */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Scan one file for a minimum line count and/or a literal substring.
 * Counts newline bytes (wc -l semantics) and stops as soon as every stated
 * clause holds; the scan itself is bounded.
 * @returns {Promise<{lineCount: number, bytes: number, truncated: boolean, contains: boolean}>}
 */
async function scanFile(target, minLines, needle, signal) {
  let lineCount = 0;
  let bytes = 0;
  let found = needle === undefined;
  let truncated = false;
  const decoder = new StringDecoder("utf8");
  let carry = "";
  const handle = await open(target, "r");
  try {
    const buffer = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
    for (;;) {
      if (signal?.aborted === true) return { aborted: true };
      const remaining = SCAN_LIMIT_BYTES - bytes;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, remaining), bytes);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      for (let index = 0; index < bytesRead; index += 1) {
        if (chunk[index] === 0x0a) lineCount += 1;
      }
      if (!found) {
        const text = carry + decoder.write(chunk);
        if (text.includes(needle)) found = true;
        carry = text.slice(-Math.max(needle.length - 1, 0));
      }
      bytes += bytesRead;
      const linesOk = minLines === undefined || lineCount >= minLines;
      if (linesOk && found) break;
    }
    if (!found) {
      const text = carry + decoder.end();
      if (text.includes(needle)) found = true;
    }
  } finally {
    await handle.close();
  }
  return { lineCount, bytes, truncated, contains: found };
}

/** Probe a file condition once. */
async function probeFile(condition, cwd, signal) {
  const target = isAbsolute(condition.path) ? condition.path : resolve(cwd, condition.path);
  let info;
  try {
    info = await stat(target);
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
    return { satisfied: condition.exists === false, last: { path: target, exists: false } };
  }
  if (signal?.aborted === true) return { aborted: true };
  if (condition.exists === false) {
    return { satisfied: false, last: { path: target, exists: true, bytes: info.size } };
  }
  if (condition.minLines === undefined && condition.contains === undefined) {
    return { satisfied: true, last: { path: target, exists: true, bytes: info.size } };
  }
  if (!info.isFile()) {
    return {
      satisfied: false,
      last: { path: target, exists: true, bytes: info.size, lineCount: 0 },
    };
  }
  const scanned = await scanFile(target, condition.minLines, condition.contains, signal);
  if (scanned.aborted === true) return { aborted: true };
  const satisfied =
    (condition.minLines === undefined || scanned.lineCount >= condition.minLines) &&
    (condition.contains === undefined || scanned.contains);
  return {
    satisfied,
    last: {
      path: target,
      exists: true,
      bytes: scanned.bytes,
      lineCount: scanned.lineCount,
      ...(scanned.truncated ? { truncated: true } : {}),
    },
  };
}

/**
 * Validate a command condition and build its poll probe.
 *
 * The probe takes the remaining outer budget so a slow probe cannot outlive the
 * wait: the shell timeout is clamped to that budget, and the caller treats a
 * probe that consumed the whole budget as the outer timeout. The command also
 * passes kagari admission here, because probes run outside the bash tool and
 * the tool hook never sees them.
 */
function prepareCommand(ctx, condition, exec, cwd, owner = "condition") {
  const command = requireString(condition, "command", owner);
  const host = optionalHost(condition, owner);
  const expectExit = optionalInteger(condition, "expectExit", 0, owner);
  const contains =
    condition.contains === undefined
      ? undefined
      : foldWhitespaceKeepingEdges(requireString(condition, "contains", owner));
  const expectRegex = condition.expectRegex;
  if (expectRegex !== undefined && (typeof expectRegex !== "string" || expectRegex === "")) {
    throw invalid(`${owner}.expectRegex must be a non-empty string`);
  }
  let regex;
  if (expectRegex !== undefined) {
    try {
      regex = new RegExp(expectRegex);
    } catch (error) {
      throw invalid(
        `${owner}.expectRegex is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  // Judge the command that actually runs, not the local ssh wrapper: a probe
  // must not sneak a forbidden command onto another host.
  const rule = ctx.kagariAdmission.judge(command);
  if (rule !== undefined) {
    if (rule.policy === "forbidden") {
      throw invalid(`command is forbidden by admission (rule "${rule.id}"): ${rule.reason}`);
    }
    throw invalid(
      `command matches held rule "${rule.id}"; held commands require job_bypass and cannot run inside a wait probe`,
    );
  }
  const sandboxPolicy = ctx.get("sandboxPolicy");
  const policy =
    sandboxPolicy === undefined || exec.agent === undefined
      ? undefined
      : sandboxPolicy.resolve({ session: exec.agent.session });
  const dshEnv = ctx.shellEnv.collect(exec);
  return async (remainingMs) => {
    const probeTimeout = Math.max(1, Math.min(POLL_COMMAND_TIMEOUT_MS, remainingMs));
    const spec = ctx.shell.resolve({
      command: remoteCommand(command, host),
      workdir: cwd,
      dshEnv,
      timeoutMs: probeTimeout,
      onExpiry: "kill",
      signal: exec.signal,
      ...(policy === undefined ? {} : { sandboxPolicy: policy }),
    });
    let result;
    try {
      const proc = await ctx.shell.execute(spec);
      result = await proc.result();
    } catch (error) {
      // A probe that cannot start is an unsatisfied observation, not a failed wait.
      return {
        satisfied: false,
        unanswered: true,
        probeTimeout,
        last: { stderrTail: boundedTail(error instanceof Error ? error.message : String(error)) },
      };
    }
    if (result.aborted === true) return { aborted: true };
    const stdout = typeof result.stdout?.text === "string" ? result.stdout.text : "";
    const stderr = typeof result.stderr?.text === "string" ? result.stderr.text : "";
    const clauses = [];
    if (expectExit !== undefined) clauses.push(result.exitCode === expectExit);
    // The padding keeps a needle's own edge whitespace meaningful: " 200 "
    // matches a delimited 200 at either end of the output, not the tail of
    // "HTTP 1200".
    if (contains !== undefined) clauses.push(` ${foldWhitespace(stdout)} `.includes(contains));
    // Trailing whitespace is not part of the text, but text INSIDE it stays
    // literal: trimming the end lets `^200$` match `200\n` without folding line
    // breaks, which would let `.` cross them and release a wait early. A pattern
    // may also target the printed text (its own trailing newline); the trim can
    // only add matches for an existing caller.
    if (regex !== undefined) clauses.push(regex.test(stdout) || regex.test(stdout.trimEnd()));
    // No clause means the exit code alone decides: a probe that answers with a
    // status ("grep -q", "curl -sf", "test -f") needs no output parsing at all.
    if (clauses.length === 0) clauses.push(result.exitCode === 0);
    return {
      satisfied: clauses.every(Boolean),
      timedOut: result.timedOut === true,
      probeTimeout,
      last: {
        exitCode: result.exitCode,
        signal: result.signal ?? null,
        ...(stdout === "" ? {} : { stdoutTail: boundedTail(stdout) }),
        ...(stderr === "" ? {} : { stderrTail: boundedTail(stderr) }),
      },
    };
  };
}

/**
 * Validate the optional guard and return its probe.
 *
 * The guard shares the condition validators on purpose: it is an ordinary
 * condition whose satisfaction ends the wait, so file/command/pid keep one
 * meaning everywhere (a command guard passes admission exactly as the main
 * probe does). `sleep` is rejected: a scheduler delay always satisfies, so it
 * would end every wait immediately.
 */
/**
 * Turn a `producer` declaration into the `unless` guard the poll loop already
 * understands. `producer` states what must stay ALIVE, which is the natural
 * reading of a liveness check; `unless` states when to stop, which for a
 * command means writing the negation by hand. The process and pid forms map
 * directly (their probe is already satisfied by absence), a command form is
 * inverted here, and a missing `host` is inherited from the condition so a
 * remote wait declares the machine once.
 * @param condition - the primary condition, source of the inherited host.
 * @param producer - the caller's liveness declaration.
 * @returns the equivalent `unless` condition.
 */
function normalizeProducer(condition, producer) {
  if (producer === null || typeof producer !== "object" || Array.isArray(producer)) {
    throw invalid('"producer" must be a condition object');
  }
  if (producer.kind !== "process" && producer.kind !== "pid" && producer.kind !== "command") {
    throw invalid('"producer.kind" must be one of process, pid, command');
  }
  const host = producer.host ?? condition.host;
  const withHost = (value) => (host === undefined ? value : { ...value, host });
  if (producer.kind === "command") {
    const command = requireString(producer, "command", "producer");
    // Alive is exit 0; the guard must be satisfied by the opposite, so the
    // wrapper flips the status rather than asking the model to.
    return withHost({
      kind: "command",
      command: `if ${command}\n then false; else true; fi`,
    });
  }
  return withHost({ ...producer });
}

function prepareGuard(ctx, guard, exec, cwd) {
  if (guard === null || typeof guard !== "object" || Array.isArray(guard)) {
    throw invalid('"unless" must be a condition object');
  }
  if (!CONDITION_KINDS.includes(guard.kind)) {
    throw invalid(`"unless.kind" must be one of ${GUARD_KINDS.join(", ")}`);
  }
  if (guard.kind === "sleep") {
    throw invalid('"unless" cannot be a sleep: a scheduler delay would end the wait immediately');
  }
  return prepareWaiter(ctx, guard, exec, cwd, "unless");
}

/** Probe a pid condition once: satisfied when the process no longer exists. */
function probePid(pid) {
  const alive = processAlive(pid);
  return { satisfied: !alive, last: { pid, alive } };
}

/** Validate one condition and return its probe function. */
function prepareWaiter(ctx, condition, exec, cwd, owner = "condition") {
  switch (condition.kind) {
    case "file": {
      requireString(condition, "path", owner);
      const exists = optionalBoolean(condition, "exists", owner);
      const minLines = optionalInteger(condition, "minLines", 1, owner);
      if (condition.contains !== undefined) requireString(condition, "contains", owner);
      if (exists === false && (minLines !== undefined || condition.contains !== undefined)) {
        throw invalid(`${owner}.exists:false cannot be combined with "minLines" or "contains"`);
      }
      return () => probeFile(condition, cwd, exec.signal);
    }
    case "command":
      return prepareCommand(ctx, condition, exec, cwd, owner);
    case "process": {
      const pattern = requireString(condition, "pattern", owner);
      const host = optionalHost(condition, owner);
      // "No such process" is the satisfied state, and the probe prints the
      // absence as one literal so the command validator reads it directly.
      return prepareCommand(
        ctx,
        {
          kind: "command",
          command: processProbe(pattern),
          ...(host === undefined ? {} : { host }),
          contains: "NONE",
        },
        exec,
        cwd,
        owner,
      );
    }
    case "pid": {
      const pid = optionalInteger(condition, "pid", 1, owner);
      if (pid === undefined) throw invalid(`${owner}.pid must be a positive integer`);
      return () => probePid(pid);
    }
    case "sleep": {
      const ms = optionalInteger(condition, "ms", 0, owner);
      if (ms === undefined) throw invalid(`${owner}.ms must be a non-negative integer`);
      return undefined;
    }
    /* c8 ignore next 2 -- callers validate the kind from CONDITION_KINDS first. */
    default:
      throw invalid(`"${owner}.kind" must be one of ${CONDITION_KINDS.join(", ")}`);
  }
}

/** Describe one bounded observation for the rendered result. */
function describeLast(last) {
  if (last === undefined) return "";
  if (typeof last.path === "string") {
    const parts = [`exists=${last.exists}`];
    if (typeof last.lineCount === "number") parts.push(`lines=${last.lineCount}`);
    if (typeof last.bytes === "number") parts.push(`bytes=${last.bytes}`);
    if (last.truncated === true) parts.push("scan-truncated");
    return `${last.path} ${parts.join(" ")}`;
  }
  if (typeof last.pid === "number") return `pid ${last.pid} alive=${last.alive}`;
  // A probe that never started has no exit code, only what the executor said.
  if (last.exitCode === undefined && typeof last.stderrTail === "string") {
    return `probe failed: ${JSON.stringify(last.stderrTail)}`;
  }
  if (last.exitCode !== undefined) {
    const parts = [`exit=${last.exitCode === null ? "none" : last.exitCode}`];
    if (typeof last.signal === "string") parts.push(`signal=${last.signal}`);
    if (typeof last.stdoutTail === "string")
      parts.push(`stdout=${JSON.stringify(last.stdoutTail)}`);
    if (typeof last.stderrTail === "string")
      parts.push(`stderr=${JSON.stringify(last.stderrTail)}`);
    return parts.join(" ");
  }
  if (typeof last.ms === "number") return `${last.ms}ms`;
  return "";
}

function renderValue(value) {
  const status = value.satisfied
    ? "satisfied"
    : value.aborted === true
      ? "aborted"
      : value.unlessMatched === true
        ? "stopped by the unless condition"
        : value.unlessUnanswered === true
          ? "gave up: the unless condition could not answer"
          : "timed out";
  const attempts = `${value.attempts} attempt${value.attempts === 1 ? "" : "s"}`;
  const detail = describeLast(value.last);
  const guard =
    value.unlessMatched === true || value.unlessUnanswered === true
      ? describeLast(value.unlessLast)
      : "";
  return (
    `${status} after ${value.waitedMs}ms` +
    `${value.waitedMs >= LONG_WAIT_MS ? ` (${formatDuration(value.waitedMs)})` : ""}` +
    ` (${attempts})` +
    `${detail === "" ? "" : `; last: ${detail}`}` +
    `${guard === "" ? "" : `; unless: ${guard}`}`
  );
}

/** One schema variant per condition kind, shared by `condition` and `unless`. */
function conditionVariants() {
  const variants = {
    file: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "path"],
      properties: {
        kind: { type: "string", const: "file" },
        path: {
          type: "string",
          description: "File path; a relative path resolves from the session working directory.",
        },
        exists: {
          type: "boolean",
          description:
            "Expected existence (default true). False waits for the path to disappear and cannot be combined with minLines/contains.",
        },
        minLines: {
          type: "integer",
          description: "Minimum completed-line count (newline characters, wc -l semantics).",
        },
        contains: {
          type: "string",
          description:
            "Case-sensitive literal substring of the UTF-8-decoded file text (no whitespace folding).",
        },
      },
    },
    command: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "command"],
      properties: {
        kind: { type: "string", const: "command" },
        command: {
          type: "string",
          description:
            'Probe command, run through the host shell once per poll. With "host", this is the remote command: it is quoted as one argument, so nested escaping is unnecessary.',
        },
        host: {
          type: "string",
          description:
            'Run the probe over ssh on this host ("host" or "user@host"), with BatchMode and a 10s connect timeout. Admission judges the remote command, not the wrapper.',
        },
        expectExit: {
          type: "integer",
          description:
            "Expected exit code. Every stated clause must hold; with no clause, exit code 0 is the whole predicate.",
        },
        contains: {
          type: "string",
          description:
            'Case-sensitive literal substring of stdout; whitespace runs (including newlines) become one space in both, so a segment spanning a line break matches. The substring\'s own leading/trailing whitespace stays a boundary: " 200 " matches a delimited 200, not the tail of "HTTP 1200". Prefer this over a regular expression.',
        },
        expectRegex: {
          type: "string",
          description:
            "Regular expression matched against stdout as printed or with its trailing whitespace trimmed; line breaks inside the text stay, so `.` does not cross one unless the pattern opts in with the `s` flag. Either match satisfies it. Use it for alternatives, not for simple literals.",
        },
      },
    },
    process: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "pattern"],
      properties: {
        kind: { type: "string", const: "process" },
        pattern: {
          type: "string",
          description:
            "Extended regular expression matched against each process command line (pgrep -f). Satisfied when no process matches. The probe excludes its own process chain, so a pattern that also matches the probe text does not satisfy itself.",
        },
        host: {
          type: "string",
          description: "Probe this host over ssh instead of the local machine.",
        },
      },
    },
    pid: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "pid"],
      properties: {
        kind: { type: "string", const: "pid" },
        pid: {
          type: "integer",
          description: "Process id; satisfied when the process no longer exists.",
        },
      },
    },
    sleep: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "ms"],
      properties: {
        kind: { type: "string", const: "sleep" },
        ms: {
          type: "integer",
          description: "Scheduler-owned delay in milliseconds, bounded by the timeout.",
        },
      },
    },
  };
  return variants;
}

function parameters() {
  const variants = conditionVariants();
  return {
    type: "object",
    properties: {
      condition: {
        description: "The external state to reach. Every stated clause must hold.",
        oneOf: CONDITION_KINDS.map((kind) => variants[kind]),
      },
      producer: {
        description:
          'Preferred liveness declaration: the thing whose death makes further waiting pointless. Supply `{kind: "process", pattern}` or `{kind: "pid", pid}` for a process that must stay alive, or `{kind: "command", command}` where exit 0 means STILL ALIVE. `host` is inherited from `condition`, so a remote wait names the machine once. When the producer disappears the wait stops at once instead of burning the budget, reports `unlessMatched: true` (and `unlessLast`), and re-reads the condition once so state written just before the death still counts. A producer that cannot answer three times in a row stops the wait with `unlessUnanswered: true`. Mutually exclusive with `unless`, which declares the same exit condition with the opposite polarity.',
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["process", "pid", "command"] },
          pattern: { type: "string" },
          pid: { type: "integer" },
          command: { type: "string" },
          host: { type: "string" },
        },
        required: ["kind"],
      },
      unless: {
        description:
          "Optional guard: a file, command, pid, or process condition checked after every poll in which `condition` is still unsatisfied. The guard stops the wait when it MATCHES, so a command guard must succeed when the producer is gone (a probe that still succeeds while the producer lives ends the wait at once). When the guard matches, the condition is re-read once with the budget left; only an answered, in-budget read that satisfies it makes the wait succeed (the producer may have written the state just before it died), and anything else reports `unlessMatched: true`. A condition satisfied in the same poll also wins. `sleep` is not a guard, and a `sleep` condition takes no guard because it has no polls. A command guard answers when it exits 0 or 1, or when it exits with the status declared in `expectExit`; a signal-death status is not an answer. A command guard whose probe fails to start, runs out of time, or answers none of those is a broken probe, not a negative. A broken probe proves nothing about the producer — it never counts as a match — and after three broken probes in a row the wait stops with `unlessUnanswered: true` instead of burning the remaining budget.",
        oneOf: GUARD_KINDS.map((kind) => variants[kind]),
      },
      timeout_ms: {
        type: "integer",
        description: `Maximum wait in milliseconds (default ${DEFAULT_TIMEOUT_MS}, maximum ${MAX_TIMEOUT_MS}; a larger value is rejected, not truncated).`,
      },
      interval_ms: {
        type: "integer",
        description: `Poll interval in milliseconds (default ${DEFAULT_INTERVAL_MS}, minimum ${MIN_INTERVAL_MS}, capped at ${MAX_INTERVAL_MS}).`,
      },
    },
    required: ["condition"],
  };
}

/** One bounded observation, shared by the condition and its guard. */
function observationSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      path: { type: "string" },
      exists: { type: "boolean" },
      lineCount: { type: "integer" },
      bytes: { type: "integer" },
      truncated: { type: "boolean" },
      exitCode: { oneOf: [{ type: "integer" }, { type: "null" }] },
      signal: { oneOf: [{ type: "string" }, { type: "null" }] },
      stdoutTail: { type: "string" },
      stderrTail: { type: "string" },
      pid: { type: "integer" },
      alive: { type: "boolean" },
      ms: { type: "integer" },
    },
  };
}

function outputSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: [
      "satisfied",
      "kind",
      "waitedMs",
      "attempts",
      "timedOut",
      "aborted",
      "unlessMatched",
      "unlessUnanswered",
      "last",
    ],
    properties: {
      satisfied: { type: "boolean" },
      kind: { type: "string" },
      waitedMs: { type: "integer" },
      attempts: { type: "integer" },
      timedOut: { type: "boolean" },
      aborted: { type: "boolean" },
      unlessMatched: { type: "boolean" },
      unlessUnanswered: { type: "boolean" },
      last: observationSchema(),
      unlessLast: observationSchema(),
    },
  };
}

export function apply(ctx) {
  ctx.tools.register({
    name: "wait_for",
    description:
      "Block one call until external state holds, polling internally: a file appears/grows/contains text, a probe command exits or matches, a process exits, or a fixed delay elapses. " +
      "A probe command answers through its exit code (let the probe decide: `grep -q`, `curl -sf`, `test -f`) or through stdout: trailing whitespace is ignored for matching, so `^200$` matches `200\\n`, and `contains` also ignores the whitespace layout inside. " +
      'Name what must stay alive with `producer` (`{kind:"process",pattern}`, `{kind:"pid",pid}`, or `{kind:"command",command}` where exit 0 means alive), which inherits `condition.host`: the wait then stops the moment that thing dies instead of burning the budget, because a wait on a dead producer can never be satisfied. ' +
      "An optional `unless` guard (file, command, pid, or process) is the same mechanism with the inverted polarity — it matches when the producer is gone and ends the wait; the condition is re-read once and only an answered, in-budget match still counts as satisfied, otherwise the result is `unlessMatched` instead of a timeout. A guard that cannot answer three times in a row ends the wait as `unlessUnanswered`, because an unobservable exit condition must not consume the whole budget. " +
      "The scheduler owns the wait: this creates no background job and sends no completion notice. Use it instead of `sleep` + probe loops or repeated background commands. " +
      "A timeout is a normal result (`satisfied:false`, `timedOut:true`), and every result carries the bounded last observation.",
    parameters: parameters(),
    output: {
      schema: outputSchema(),
      render: (_args, value) => [{ type: "text", text: renderValue(value) }],
      presentationMeta: (_args, value) => ({
        kind: value.kind,
        satisfied: value.satisfied,
        waitedMs: value.waitedMs,
        attempts: value.attempts,
        timedOut: value.timedOut,
        aborted: value.aborted,
        unlessMatched: value.unlessMatched === true,
        unlessUnanswered: value.unlessUnanswered === true,
      }),
    },
    presentCall(args) {
      const condition = args?.condition;
      const kind = typeof condition?.kind === "string" ? condition.kind : "condition";
      const detail =
        typeof condition?.path === "string"
          ? condition.path
          : typeof condition?.command === "string"
            ? condition.command
            : typeof condition?.pid === "number"
              ? `pid ${condition.pid}`
              : typeof condition?.ms === "number"
                ? `${condition.ms}ms`
                : "";
      return {
        card: "generic",
        title: `Wait for ${kind}${detail === "" ? "" : `: ${detail}`}`,
        ...(typeof args?.timeout_ms === "number"
          ? { content: [{ type: "text", text: `timeout ${args.timeout_ms}ms` }] }
          : {}),
      };
    },
    presentResult(_args, result) {
      if (result.isError) return undefined;
      const meta = result.meta ?? {};
      const satisfied = meta.satisfied === true;
      const aborted = meta.aborted === true;
      const unlessMatched = meta.unlessMatched === true && !satisfied && !aborted;
      const unlessUnanswered = meta.unlessUnanswered === true && !satisfied && !aborted;
      const timedOut = meta.timedOut === true && !aborted && !unlessMatched && !unlessUnanswered;
      return {
        card: "generic",
        title: satisfied
          ? "Wait satisfied"
          : aborted
            ? "Wait aborted"
            : unlessMatched
              ? "Wait stopped by unless"
              : unlessUnanswered
                ? "Wait gave up: unless could not answer"
                : "Wait timed out",
        content: [
          {
            type: "text",
            text: renderValue({
              satisfied,
              aborted,
              timedOut,
              unlessMatched,
              unlessUnanswered,
              waitedMs: typeof meta.waitedMs === "number" ? meta.waitedMs : 0,
              attempts: typeof meta.attempts === "number" ? meta.attempts : 0,
              last: undefined,
            }),
          },
        ],
      };
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const condition = args.condition;
      if (condition === null || typeof condition !== "object" || Array.isArray(condition)) {
        throw invalid('"condition" must be an object');
      }
      const kind = condition.kind;
      if (!CONDITION_KINDS.includes(kind)) {
        throw invalid(`"condition.kind" must be one of ${CONDITION_KINDS.join(", ")}`);
      }
      if (typeof args.timeout_ms === "number" && args.timeout_ms > MAX_TIMEOUT_MS) {
        throw invalid(
          `"timeout_ms" ${args.timeout_ms} exceeds the maximum ${MAX_TIMEOUT_MS}ms; ` +
            `the wait was not started because it would be truncated. ` +
            `Retry with timeout_ms <= ${MAX_TIMEOUT_MS}.`,
        );
      }
      const timeoutMs = boundedInteger(
        args.timeout_ms,
        DEFAULT_TIMEOUT_MS,
        0,
        MAX_TIMEOUT_MS,
        "timeout_ms",
      );
      const intervalMs = boundedInteger(
        args.interval_ms,
        DEFAULT_INTERVAL_MS,
        MIN_INTERVAL_MS,
        MAX_INTERVAL_MS,
        "interval_ms",
      );
      /** Current poll delay; starts at the floor and backs off to `intervalMs`. */
      let pollMs = Math.min(intervalMs, MIN_INTERVAL_MS);
      const agent = exec.agent;
      if (agent === undefined) throw invalid("requires a calling agent");
      const cwd = await ctx.workingDirectory.ensure(agent, exec.signal);

      const started = Date.now();
      let attempts = 0;
      let last = {};
      let unlessLast;
      let guardUnanswered = 0;
      const result = (satisfied, extra = {}) => {
        const unlessMatched = extra.unlessMatched === true;
        const unlessUnanswered = extra.unlessUnanswered === true;
        return {
          satisfied,
          kind,
          waitedMs: Date.now() - started,
          attempts,
          timedOut: extra.timedOut === true,
          aborted: extra.aborted === true,
          unlessMatched,
          unlessUnanswered,
          last,
          ...((unlessMatched || unlessUnanswered) && unlessLast !== undefined
            ? { unlessLast }
            : {}),
        };
      };

      if (args.unless !== undefined && args.producer !== undefined) {
        throw invalid(
          'supply either "producer" or "unless", not both: they declare the same exit condition',
        );
      }
      // `producer` is the natural form of the liveness guard; normalize it into
      // the shape the poll loop already runs so there is one implementation.
      const guardSpec =
        args.producer === undefined ? args.unless : normalizeProducer(condition, args.producer);
      if (args.unless !== undefined && kind === "sleep") {
        throw invalid(
          '"unless" cannot guard a sleep condition: a sleep has no polls to check it against',
        );
      }
      if (args.producer !== undefined && kind === "sleep") {
        throw invalid(
          '"producer" cannot guard a sleep condition: a sleep has no polls to check it against',
        );
      }
      const probe = prepareWaiter(ctx, condition, exec, cwd);
      const guard = guardSpec === undefined ? undefined : prepareGuard(ctx, guardSpec, exec, cwd);
      // A command guard may declare the status it treats as its answer; that
      // declaration decides whether the probe answered (curl 7 for a refused
      // connection is a verdict when the guard says so).
      const guardExpectedExit =
        guardSpec?.kind === "command" && typeof guardSpec.expectExit === "number"
          ? guardSpec.expectExit
          : undefined;
      if (probe === undefined) {
        attempts = 1;
        const ms = condition.ms;
        last = { ms };
        // A pre-aborted call is an abort, not a satisfied zero-length sleep.
        if (exec.signal?.aborted === true) return result(false, { aborted: true });
        // Re-wait on the remainder: a timer may fire a fraction early, and the
        // sleep is satisfied by elapsed wall clock, not by one timer callback.
        for (;;) {
          const remaining = Math.min(
            ms - (Date.now() - started),
            timeoutMs - (Date.now() - started),
          );
          if (remaining <= 0) break;
          const outcome = await delay(remaining, exec.signal);
          if (outcome === "aborted" || exec.signal?.aborted === true)
            return result(false, { aborted: true });
        }
        if (exec.signal?.aborted === true) return result(false, { aborted: true });
        if (Date.now() - started >= ms) return result(true);
        return result(false, { timedOut: true });
      }

      if (timeoutMs === 0) {
        // No budget: take one observation so the caller still sees the state,
        // then report the timeout. A guard is not consulted here: this path has
        // no poll loop, and its probe deadline is the 1ms minimum, so a command
        // guard could not answer at all.
        if (exec.signal?.aborted === true) return result(false, { aborted: true });
        attempts += 1;
        const observation = await probe(0);
        if (exec.signal?.aborted === true || observation.aborted === true) {
          return result(false, { aborted: true });
        }
        if (observation.last !== undefined) last = observation.last;
        return result(false, { timedOut: true });
      }

      for (;;) {
        if (exec.signal?.aborted === true) return result(false, { aborted: true });
        const remaining = timeoutMs - (Date.now() - started);
        if (remaining <= 0) return result(false, { timedOut: true });
        attempts += 1;
        const observation = await probe(remaining);
        // Abort wins over a satisfied observation: a cancelled probe must never
        // report success or timeout.
        if (exec.signal?.aborted === true || observation.aborted === true) {
          return result(false, { aborted: true });
        }
        if (observation.last !== undefined) last = observation.last;
        // A probe that consumed its whole budget, or one that finished late, is
        // the outer timeout even when its own observation looked satisfied.
        const overBudget = Date.now() - started > timeoutMs;
        const probeUsedBudget =
          observation.probeTimeout !== undefined &&
          observation.timedOut === true &&
          observation.probeTimeout >= remaining;
        if (overBudget || probeUsedBudget) return result(false, { timedOut: true });
        if (observation.satisfied === true) return result(true);
        if (guard !== undefined) {
          // The condition probe already spent part of the outer budget; the
          // guard gets what is left and inherits the same late-answer rule, so a
          // guard hit that arrives after the deadline is the timeout instead.
          const guardBudget = timeoutMs - (Date.now() - started);
          if (guardBudget <= 0) return result(false, { timedOut: true });
          const stop = await guard(guardBudget);
          if (exec.signal?.aborted === true || stop.aborted === true) {
            return result(false, { aborted: true });
          }
          if (stop.last !== undefined) unlessLast = stop.last;
          // Budget exhaustion outranks any guard verdict: a probe that already
          // spent the remaining budget is the timeout, whatever it reported.
          const guardUsedBudget =
            stop.probeTimeout !== undefined &&
            stop.timedOut === true &&
            stop.probeTimeout >= guardBudget;
          if (Date.now() - started > timeoutMs || guardUsedBudget) {
            return result(false, { timedOut: true });
          }
          // A guard proves the producer is gone; it proves nothing when its own
          // probe could not run. It answered when it reached a verdict: exit 0,
          // exit 1 (the ordinary "no"), the status it declared in `expectExit`,
          // or — for file and pid guards — no exit status at all. Everything
          // else is the probe failing: 2 and up from the check itself, 126 not
          // executable, 127 not found, 255 ssh transport, and null when a signal
          // killed it before it could report.
          const guardExit = stop.last?.exitCode;
          const guardVerdict =
            guardExit === undefined ||
            guardExit === 0 ||
            guardExit === 1 ||
            guardExit === guardExpectedExit;
          const guardBroken = stop.unanswered === true || stop.timedOut === true || !guardVerdict;
          if (guardBroken) {
            guardUnanswered += 1;
            if (guardUnanswered >= GUARD_UNANSWERED_LIMIT) {
              return result(false, { unlessUnanswered: true });
            }
          }
          if (!guardBroken) guardUnanswered = 0;
          // A broken probe must not reach the match path, even when it emitted a
          // matching line before it died.
          if (!guardBroken && stop.satisfied === true) {
            // A guard only proves the producer can make no further progress; the
            // awaited state may have been written between the two probes. Re-read
            // the condition once within what budget is left, so a reached state
            // is still reported as satisfied.
            const recheckBudget = timeoutMs - (Date.now() - started);
            if (recheckBudget <= 0) return result(false, { unlessMatched: true });
            const recheck = await probe(recheckBudget);
            if (exec.signal?.aborted === true || recheck.aborted === true) {
              return result(false, { aborted: true });
            }
            // Only an answered, in-budget read can confirm the state; a probe
            // that could not answer must not overwrite the observation either.
            const answered =
              recheck.unanswered !== true &&
              recheck.timedOut !== true &&
              Date.now() - started <= timeoutMs;
            if (answered && recheck.last !== undefined) last = recheck.last;
            if (answered && recheck.satisfied === true) return result(true);
            return result(false, { unlessMatched: true });
          }
        }
        const left = timeoutMs - (Date.now() - started);
        if (left <= 0) return result(false, { timedOut: true });
        const outcome = await delay(Math.min(pollMs, left), exec.signal);
        if (outcome === "aborted") return result(false, { aborted: true });
        // Back off from the floor to the caller's interval: a condition that
        // becomes true shortly after a poll should not wait a full default
        // interval, and a long wait should not poll at the floor either.
        pollMs = Math.min(intervalMs, pollMs * 2);
      }
    },
  });
}
