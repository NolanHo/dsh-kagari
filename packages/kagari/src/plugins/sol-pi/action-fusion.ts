/**
 * `kagari-action-fusion` — fuse a file mutation (`edit`, `write`, or
 * `apply_patch`) and its immediate validation command into a single tool call.
 *
 * Adapted from NVIDIA SoL-Pi `action-fusion` for DSH Cordis without violating
 * `tool-fs`'s `additionalProperties: false` schema: registers `edit_and_run`,
 * serializes per canonical realpath, delegates the mutation to the registered
 * underlying tool, checks SHA-256 post-mutation interference across a macrotask
 * yield, enforces `kagariAdmission`, and executes `then_run` with bounded
 * timeout and output caps.
 * @module plugins/sol-pi/action-fusion
 */

import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ContentBlockLike,
  KagariContext,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";
import { requireService } from "../lib/host-services.ts";
import { EfficiencyLedger } from "./ledger.ts";

export const name = "kagari-action-fusion";

export const inject = ["tools", "shell", "shellEnv", "workingDirectory"] as const;

export const THEN_RUN_SUCCEEDED = "[then_run:succeeded]";
export const THEN_RUN_FAILED = "[then_run:failed]";
export const THEN_RUN_SKIPPED_PREFIX = "[then_run:skipped:";

const DEFAULT_TIMEOUT_MS = 60_000;
const HARD_MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;
const PATCH_FILE_RE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gmu;
const MISSING_FILE_SENTINEL = "<missing>";

/** Configuration for `kagari-action-fusion`. */
export interface ActionFusionConfig {
  /** Whether the plugin registers `edit_and_run`. Defaults to `true`. */
  readonly enabled?: boolean;
  /** Default `then_run` timeout in ms. Defaults to `60_000`. */
  readonly defaultTimeoutMs?: number;
  /** Upper bound for `then_run` timeout in ms. Defaults to `120_000`. */
  readonly maxTimeoutMs?: number;
  /** Maximum combined UTF-8 output bytes retained from `then_run`. Defaults to `65_536` (64 KiB). */
  readonly maxOutputBytes?: number;
  /** Optional path to the JSONL efficiency ledger. */
  readonly ledgerPath?: string;
  /** Optional shared {@link EfficiencyLedger} instance. */
  readonly ledger?: EfficiencyLedger;
  /**
   * Optional macrotask yield hook run between post-mutation hash and pre-command
   * re-hash. Defaults to `setImmediate`.
   */
  readonly yieldForInterference?: () => Promise<void>;
}

/** Fused follow-up command specification. */
export interface ThenRunSpec {
  readonly command: string;
  readonly timeout_ms?: number;
  readonly workdir?: string;
}

/** Arguments accepted by the `edit_and_run` tool. */
export interface EditAndRunArgs {
  readonly operation: "edit" | "write" | "apply_patch";
  readonly file_path?: string;
  readonly old_string?: string;
  readonly new_string?: string;
  readonly replace_all?: boolean;
  readonly content?: string;
  readonly input?: string;
  readonly then_run: ThenRunSpec;
}

/** Outcome of the fused `then_run` command. */
export interface ThenRunOutcome {
  readonly command: string;
  readonly status: "succeeded" | "failed" | "skipped";
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly skipReason?: string;
  readonly durationMs: number;
}

/** Structured canonical output returned by `edit_and_run`. */
export interface EditAndRunResult {
  readonly operation: "edit" | "write" | "apply_patch";
  readonly filePath: string;
  readonly mutationOk: boolean;
  readonly mutationSummary: string;
  readonly thenRun: ThenRunOutcome;
}

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

/**
 * Normalize a tool path by replacing Unicode spaces, stripping leading `@` or
 * `file://` URL schemes, expanding `~`, and resolving against `cwd`.
 * @param cwd - working directory for relative paths.
 * @param filePath - raw file path supplied by the model.
 * @returns absolute resolved path.
 */
export function resolveToolPath(cwd: string, filePath: string): string {
  const normalized = filePath.replace(UNICODE_SPACES, " ").trim();
  const stripped = normalized.startsWith("@") ? normalized.slice(1) : normalized;
  const expanded = stripped.startsWith("file://") ? fileURLToPath(stripped) : stripped;
  if (expanded === "~") return homedir();
  if (expanded.startsWith("~/") || (process.platform === "win32" && expanded.startsWith("~\\"))) {
    return resolve(homedir(), expanded.slice(2));
  }
  return resolve(cwd, expanded);
}

/**
 * Canonicalize a file path by resolving symlinks on the nearest existing
 * ancestor directory so new files and symlink aliases map to one queue key.
 * @param filePath - absolute or relative path.
 * @returns canonical realpath-anchored key.
 */
export async function canonicalQueueKey(filePath: string): Promise<string> {
  const resolvedPath = resolve(filePath);
  let current = resolvedPath;
  const missingSegments: string[] = [];

  while (true) {
    try {
      return resolve(await realpath(current), ...missingSegments);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      const parent = dirname(current);
      if (parent === current) return resolvedPath;
      missingSegments.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Per-canonical-realpath serialized mutation queue.
 *
 * Ensures concurrent fused calls targeting the same file (even via symlink
 * aliases or not-yet-created parent paths) execute strictly in order.
 */
export class FileMutationQueue {
  private readonly tails = new Map<string, Promise<void>>();

  /**
   * Serialize `work` on the canonical realpath of `filePath`.
   * @param filePath - target file path.
   * @param work - asynchronous critical section.
   * @returns result of `work`.
   */
  async enqueue<T>(filePath: string, work: () => Promise<T>): Promise<T> {
    const key = await canonicalQueueKey(filePath);
    return await this.runWithKeys([key], work);
  }

  /**
   * Serialize `work` across one or more target paths in deterministic sorted
   * canonical-key order to avoid lock-ordering deadlocks.
   * @param filePaths - target file paths.
   * @param work - asynchronous critical section.
   * @returns result of `work`.
   */
  async enqueueAll<T>(filePaths: readonly string[], work: () => Promise<T>): Promise<T> {
    if (filePaths.length === 0) return await work();
    const resolved = await Promise.all(filePaths.map((p) => canonicalQueueKey(p)));
    const uniqueSorted = [...new Set(resolved)].sort();
    return await this.runWithKeys(uniqueSorted, work);
  }

  private async runWithKeys<T>(keys: readonly string[], work: () => Promise<T>): Promise<T> {
    const [first, ...rest] = keys;
    if (first === undefined) return await work();

    const previous = this.tails.get(first) ?? Promise.resolve();
    let release!: () => void;
    const owned = new Promise<void>((resolveOwned) => {
      release = resolveOwned;
    });
    const tail = previous.then(() => owned);
    this.tails.set(first, tail);

    await previous;
    try {
      return rest.length === 0 ? await work() : await this.runWithKeys(rest, work);
    } finally {
      release();
      if (this.tails.get(first) === tail) {
        this.tails.delete(first);
      }
    }
  }
}

/**
 * Compute the SHA-256 hex digest of a file's raw bytes.
 * @param absPath - absolute path to hash.
 * @returns lowercase hex SHA-256 digest.
 */
export async function sha256File(absPath: string): Promise<string> {
  const bytes = await readFile(absPath);
  return createHash("sha256").update(bytes).digest("hex");
}

async function snapshotHashOrMissing(absPath: string): Promise<string> {
  try {
    return await sha256File(absPath);
  } catch (error) {
    if (isMissingPathError(error)) return MISSING_FILE_SENTINEL;
    throw error;
  }
}

/**
 * Verify that none of `absPaths` changed across one macrotask yield between
 * mutation completion and `then_run` execution.
 * @param absPaths - target files mutated in this fused step.
 * @param yieldForInterference - macrotask yield callback (defaults to `setImmediate`).
 * @returns `{ unchanged: true }` or `{ unchanged: false, changedPath }`.
 */
export async function checkNoConcurrentModification(
  absPaths: readonly string[],
  yieldForInterference: () => Promise<void> = () =>
    new Promise<void>((resolveYield) => setImmediate(resolveYield)),
): Promise<{ readonly unchanged: true } | { readonly unchanged: false; readonly changedPath: string }> {
  const before = new Map<string, string>();
  for (const absPath of absPaths) {
    before.set(absPath, await snapshotHashOrMissing(absPath));
  }
  await yieldForInterference();
  for (const [absPath, expectedHash] of before.entries()) {
    const afterHash = await snapshotHashOrMissing(absPath);
    if (afterHash !== expectedHash) {
      return { unchanged: false, changedPath: absPath };
    }
  }
  return { unchanged: true };
}

function extractPatchTargets(input: string, cwd: string): string[] {
  const targets: string[] = [];
  for (const match of input.matchAll(PATCH_FILE_RE)) {
    const raw = (match[1] ?? match[2] ?? "").trim();
    if (raw !== "") targets.push(resolveToolPath(cwd, raw));
  }
  return targets;
}

function extractTextBlocks(blocks: readonly ContentBlockLike[] | undefined): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

function isToolResultLike(value: unknown): value is ToolResultLike {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return "isError" in value || "content" in value;
}

function capUtf8Bytes(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean; readonly bytes: number } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false, bytes: buf.length };
  }
  let end = Math.max(0, maxBytes);
  while (end > 0 && end < buf.length && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end);
  return { text: sliced.toString("utf8"), truncated: true, bytes: sliced.length };
}

function validateArgs(args: EditAndRunArgs): void {
  if (
    args === null ||
    typeof args !== "object" ||
    (args.operation !== "edit" && args.operation !== "write" && args.operation !== "apply_patch")
  ) {
    throw new Error('edit_and_run: "operation" must be "edit", "write", or "apply_patch"');
  }
  if (
    args.then_run === null ||
    typeof args.then_run !== "object" ||
    typeof args.then_run.command !== "string" ||
    args.then_run.command.trim() === ""
  ) {
    throw new Error('edit_and_run: "then_run.command" must be a non-empty string');
  }
  if (args.operation === "edit") {
    if (typeof args.file_path !== "string" || args.file_path.trim() === "") {
      throw new Error('edit_and_run: "file_path" is required for operation "edit"');
    }
    if (typeof args.old_string !== "string" || typeof args.new_string !== "string") {
      throw new Error(
        'edit_and_run: "old_string" and "new_string" are required for operation "edit"',
      );
    }
  } else if (args.operation === "write") {
    if (typeof args.file_path !== "string" || args.file_path.trim() === "") {
      throw new Error('edit_and_run: "file_path" is required for operation "write"');
    }
    if (typeof args.content !== "string") {
      throw new Error('edit_and_run: "content" is required for operation "write"');
    }
  } else {
    if (typeof args.input !== "string" || args.input.trim() === "") {
      throw new Error('edit_and_run: "input" is required for operation "apply_patch"');
    }
  }
}

function buildUnderlyingArgs(args: EditAndRunArgs): Record<string, unknown> {
  switch (args.operation) {
    case "edit":
      return {
        file_path: args.file_path,
        old_string: args.old_string,
        new_string: args.new_string,
        ...(args.replace_all === undefined ? {} : { replace_all: args.replace_all }),
      };
    case "write":
      return {
        file_path: args.file_path,
        content: args.content,
      };
    case "apply_patch":
      return {
        input: args.input,
      };
  }
}

/** Render an {@link EditAndRunResult} into model-facing text. */
export function renderEditAndRunResult(value: EditAndRunResult): string {
  const parts: string[] = [];
  if (value.mutationSummary !== "") {
    parts.push(value.mutationSummary);
  }
  const { thenRun } = value;
  if (thenRun.status === "skipped") {
    parts.push(`[then_run:skipped: ${thenRun.skipReason ?? "skipped"}]`);
    return parts.join("\n");
  }

  parts.push(thenRun.status === "succeeded" ? THEN_RUN_SUCCEEDED : THEN_RUN_FAILED);
  if (thenRun.stdout !== "") parts.push(thenRun.stdout.replace(/\n$/, ""));
  if (thenRun.stderr !== "") parts.push(`[stderr]\n${thenRun.stderr.replace(/\n$/, "")}`);
  if (thenRun.truncated) parts.push("[then_run output truncated]");
  if (thenRun.signal !== null) parts.push(`[signal: ${thenRun.signal}]`);
  else if (thenRun.timedOut) parts.push("[timed out]");
  else if (thenRun.exitCode !== null && thenRun.exitCode !== 0) {
    parts.push(`[exit code: ${thenRun.exitCode}]`);
  }
  return parts.join("\n");
}

/**
 * Register the `kagari-action-fusion` plugin (`edit_and_run` tool).
 * @param ctx - Cordis host context.
 * @param config - optional action fusion configuration.
 */
export function apply(ctx: KagariContext, config: ActionFusionConfig = {}): void {
  if (config.enabled === false) return;

  const tools = requireService(ctx.tools, name, "tools");
  const shell = requireService(ctx.shell, name, "shell");
  const shellEnv = requireService(ctx.shellEnv, name, "shellEnv");
  const workingDirectory = ctx.workingDirectory;

  const defaultTimeoutMs = Math.max(
    1,
    Math.min(config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS, HARD_MAX_TIMEOUT_MS),
  );
  const maxTimeoutMs = Math.max(
    1,
    Math.min(config.maxTimeoutMs ?? HARD_MAX_TIMEOUT_MS, HARD_MAX_TIMEOUT_MS),
  );
  const maxOutputBytes = Math.max(1024, config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const ledger = config.ledger ?? new EfficiencyLedger({ path: config.ledgerPath });
  const queue = new FileMutationQueue();

  const unregister = tools.register<EditAndRunArgs, EditAndRunResult>({
    name: "edit_and_run",
    description:
      "Fuse one file mutation (`edit`, `write`, or `apply_patch`) with an immediate follow-up validation command (`then_run`) in a single turn. Delegates the mutation to the registered filesystem tool, verifies no concurrent external modification occurred via SHA-256, checks admission policy, and runs `then_run` with a bounded timeout. A non-zero command exit keeps the edit and reports stdout/stderr and exit code.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["operation", "then_run"],
      properties: {
        operation: {
          type: "string",
          enum: ["edit", "write", "apply_patch"],
          description: "Underlying filesystem mutation tool to invoke before `then_run`.",
        },
        file_path: {
          type: "string",
          description: "Target file path (required for `edit` and `write`).",
        },
        old_string: {
          type: "string",
          description: "Exact text to replace (required for `edit`).",
        },
        new_string: {
          type: "string",
          description: "Replacement text (required for `edit`).",
        },
        replace_all: {
          type: "boolean",
          description: "Replace all occurrences (optional for `edit`).",
        },
        content: {
          type: "string",
          description: "Full file contents to write (required for `write`).",
        },
        input: {
          type: "string",
          description: "Patch text (required for `apply_patch`).",
        },
        then_run: {
          type: "object",
          additionalProperties: false,
          required: ["command"],
          properties: {
            command: {
              type: "string",
              description: "Validation shell command to run after the mutation succeeds.",
            },
            timeout_ms: {
              type: "number",
              description: "Optional command timeout in milliseconds (capped at 120000ms).",
            },
            workdir: {
              type: "string",
              description: "Optional working directory for the follow-up command.",
            },
          },
        },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["operation", "filePath", "mutationOk", "mutationSummary", "thenRun"],
        properties: {
          operation: { type: "string", enum: ["edit", "write", "apply_patch"] },
          filePath: { type: "string" },
          mutationOk: { type: "boolean" },
          mutationSummary: { type: "string" },
          thenRun: {
            type: "object",
            additionalProperties: false,
            required: [
              "command",
              "status",
              "exitCode",
              "signal",
              "timedOut",
              "stdout",
              "stderr",
              "truncated",
              "durationMs",
            ],
            properties: {
              command: { type: "string" },
              status: { type: "string", enum: ["succeeded", "failed", "skipped"] },
              exitCode: { oneOf: [{ type: "integer" }, { type: "null" }] },
              signal: { oneOf: [{ type: "string" }, { type: "null" }] },
              timedOut: { type: "boolean" },
              stdout: { type: "string" },
              stderr: { type: "string" },
              truncated: { type: "boolean" },
              skipReason: { type: "string" },
              durationMs: { type: "number" },
            },
          },
        },
      },
      render: (_args, value) => [{ type: "text", text: renderEditAndRunResult(value) }],
    },
    async execute(args: EditAndRunArgs, exec: ToolExecLike): Promise<EditAndRunResult> {
      validateArgs(args);

      const sessionCwd =
        exec.agent !== undefined && workingDirectory !== undefined
          ? await workingDirectory.ensure(exec.agent, exec.signal)
          : process.cwd();

      const targetPaths =
        args.operation === "apply_patch"
          ? extractPatchTargets(args.input ?? "", sessionCwd)
          : [resolveToolPath(sessionCwd, args.file_path ?? "")];
      const primaryPath = targetPaths[0] ?? sessionCwd;

      return await queue.enqueueAll(targetPaths, async () => {
        const startedAt = Date.now();
        const underlying = tools.get?.(args.operation);
        if (underlying === undefined) {
          throw new Error(
            `edit_and_run: underlying tool "${args.operation}" is not registered`,
          );
        }

        const mutationArgs = buildUnderlyingArgs(args);
        const mutationExec: ToolExecLike = {
          ...exec,
          name: args.operation,
          arguments: mutationArgs,
        };

        let mutationOk = true;
        let mutationSummary = "";

        try {
          const rawMutationResult = await underlying.execute(mutationArgs, mutationExec);
          if (isToolResultLike(rawMutationResult) && rawMutationResult.isError === true) {
            mutationOk = false;
            mutationSummary = extractTextBlocks(rawMutationResult.content);
          } else if (typeof underlying.output?.render === "function") {
            mutationSummary = extractTextBlocks(
              underlying.output.render(mutationArgs, rawMutationResult),
            );
          } else if (isToolResultLike(rawMutationResult)) {
            mutationSummary = extractTextBlocks(rawMutationResult.content);
          } else if (typeof rawMutationResult === "string") {
            mutationSummary = rawMutationResult;
          } else {
            mutationSummary = `${args.operation} completed for ${primaryPath}`;
          }
        } catch (error) {
          mutationOk = false;
          mutationSummary = errorMessage(error);
        }

        if (!mutationOk) {
          const durationMs = Date.now() - startedAt;
          const skipReason = "mutation failed";
          ledger.record({
            kind: "action_fusion",
            operation: args.operation,
            filePath: primaryPath,
            command: args.then_run.command,
            outcome: "skipped",
            durationMs,
            savedTurns: 0,
            reason: skipReason,
          });
          return {
            operation: args.operation,
            filePath: primaryPath,
            mutationOk: false,
            mutationSummary,
            thenRun: {
              command: args.then_run.command,
              status: "skipped",
              exitCode: null,
              signal: null,
              timedOut: false,
              stdout: "",
              stderr: "",
              truncated: false,
              skipReason,
              durationMs,
            },
          };
        }

        // SHA-256 interference guard across a macrotask yield.
        if (targetPaths.length > 0) {
          const integrity = await checkNoConcurrentModification(
            targetPaths,
            config.yieldForInterference,
          );
          if (!integrity.unchanged) {
            const durationMs = Date.now() - startedAt;
            const skipReason = "concurrent external modification detected";
            ledger.record({
              kind: "action_fusion",
              operation: args.operation,
              filePath: integrity.changedPath,
              command: args.then_run.command,
              outcome: "skipped",
              durationMs,
              savedTurns: 0,
              reason: skipReason,
            });
            return {
              operation: args.operation,
              filePath: primaryPath,
              mutationOk: true,
              mutationSummary,
              thenRun: {
                command: args.then_run.command,
                status: "skipped",
                exitCode: null,
                signal: null,
                timedOut: false,
                stdout: "",
                stderr: "",
                truncated: false,
                skipReason,
                durationMs,
              },
            };
          }
        }

        // Enforce kagariAdmission (when mounted in this isolate realm) while keeping the mutation.
        const admission =
          typeof ctx.get === "function"
            ? (ctx.get("kagariAdmission") as
                | {
                    readonly judge?: (command: string) =>
                      | {
                          readonly policy?: string;
                          readonly id?: string;
                          readonly reason?: string;
                        }
                      | undefined;
                  }
                | undefined)
            : undefined;
        const verdict = admission?.judge?.(args.then_run.command);
        if (verdict?.policy === "forbidden" || verdict?.policy === "held") {
          const durationMs = Date.now() - startedAt;
          const id = verdict.id ?? "unknown";
          const reason = verdict.reason ?? "blocked by admission policy";
          const skipReason = `admission ${verdict.policy} (${id}): ${reason}`;
          ledger.record({
            kind: "action_fusion",
            operation: args.operation,
            filePath: primaryPath,
            command: args.then_run.command,
            outcome: "skipped",
            durationMs,
            savedTurns: 0,
            reason: skipReason,
          });
          return {
            operation: args.operation,
            filePath: primaryPath,
            mutationOk: true,
            mutationSummary,
            thenRun: {
              command: args.then_run.command,
              status: "skipped",
              exitCode: null,
              signal: null,
              timedOut: false,
              stdout: "",
              stderr: "",
              truncated: false,
              skipReason,
              durationMs,
            },
          };
        }

        // Execute `then_run.command` via `ctx.shell` with bounded timeout and output cap.
        const requestedTimeout = args.then_run.timeout_ms ?? defaultTimeoutMs;
        const boundedTimeoutMs = Math.max(
          1,
          Math.min(
            Number.isFinite(requestedTimeout) ? Math.floor(requestedTimeout) : defaultTimeoutMs,
            maxTimeoutMs,
          ),
        );
        const commandWorkdir =
          typeof args.then_run.workdir === "string" && args.then_run.workdir.trim() !== ""
            ? resolve(sessionCwd, args.then_run.workdir)
            : sessionCwd;

        const dshEnv = shellEnv.collect(exec);
        const spec = shell.resolve({
          command: args.then_run.command,
          workdir: commandWorkdir,
          dshEnv,
          timeoutMs: boundedTimeoutMs,
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        });

        const proc = await shell.execute(spec);
        const rawResult = await proc.result();
        const durationMs = Date.now() - startedAt;

        const rawStdout = rawResult.stdout?.text ?? "";
        const rawStderr = rawResult.stderr?.text ?? "";
        const cappedStdout = capUtf8Bytes(rawStdout, maxOutputBytes);
        const remainingBudget = Math.max(0, maxOutputBytes - cappedStdout.bytes);
        const cappedStderr = capUtf8Bytes(rawStderr, remainingBudget);
        const truncated =
          cappedStdout.truncated ||
          cappedStderr.truncated ||
          rawResult.stdout?.truncated === true ||
          rawResult.stderr?.truncated === true;

        const succeeded =
          !rawResult.timedOut &&
          !rawResult.aborted &&
          rawResult.signal === null &&
          rawResult.exitCode === 0;
        const status: "succeeded" | "failed" = succeeded ? "succeeded" : "failed";

        ledger.record({
          kind: "action_fusion",
          operation: args.operation,
          filePath: primaryPath,
          command: args.then_run.command,
          outcome: status,
          durationMs,
          savedTurns: 1,
        });

        return {
          operation: args.operation,
          filePath: primaryPath,
          mutationOk: true,
          mutationSummary,
          thenRun: {
            command: args.then_run.command,
            status,
            exitCode: rawResult.exitCode,
            signal: rawResult.signal,
            timedOut: rawResult.timedOut,
            stdout: cappedStdout.text,
            stderr: cappedStderr.text,
            truncated,
            durationMs,
          },
        };
      });
    },
  });

  if (typeof ctx.effect === "function") {
    ctx.effect(() => unregister, "kagari-action-fusion.tool");
  }
}
