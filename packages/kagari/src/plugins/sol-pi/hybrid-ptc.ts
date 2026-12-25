/**
 * `kagari-hybrid-ptc` — Hybrid Programmatic Tool Calling (`run_code`) that
 * coexists with all directly callable native tools (`read`, `write`, `edit`,
 * `apply_patch`, `edit_and_run`, `bash`, `glob`, `grep`, `obs_recall`).
 *
 * Opt-in (`enabled: false` by default): when disabled, registers zero tools,
 * zero prompt sections, and zero listeners. When enabled, exposes `run_code`
 * matching the official DSH 0.4.0 PTC parameter contract, runs async JS bodies
 * inside a fresh `node:vm` context with a `tools` Proxy (concurrency-limited,
 * sub-call capped, admission-checked for `bash`, non-recursive) and bounded
 * `inspect(...)` / `console` capture, and records telemetry in
 * {@link EfficiencyLedger}.
 * @module plugins/sol-pi/hybrid-ptc
 */

import { inspect as utilInspect } from "node:util";
import vm from "node:vm";
import type {
  AdmissionServiceLike,
  ContentBlockLike,
  Disposer,
  KagariContext,
  SystemPromptServiceLike,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";
import { requireService } from "../lib/host-services.ts";
import { EfficiencyLedger } from "./ledger.ts";

export const name = "kagari-hybrid-ptc";

export const inject = ["tools"] as const;

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_TIMEOUT_MS = 180_000;
export const DEFAULT_MAX_SUB_CALLS = 64;
export const DEFAULT_MAX_PARALLEL_SUB_CALLS = 10;
export const DEFAULT_MAX_OUTPUT_BYTES = 32_768;
export const MIN_TIMEOUT_FLOOR_MS = 1_000;

export const HYBRID_PTC_SECTION_NAME = "kagari:hybrid-ptc";
export const HYBRID_PTC_SECTION_ORDER = 65;

export const HYBRID_PTC_PROMPT_TEXT = [
  "Hybrid PTC is active: direct tools (`read`, `edit`, `write`, `apply_patch`, `edit_and_run`, `bash`, `glob`, `grep`, `obs_recall`) remain directly callable for single-step actions.",
  "Use `run_code` for parallel multi-file exploration (`await Promise.all([tools.read(...), tools.grep(...)])`) and local filtering before returning results.",
  "Inside `run_code`, call tools via `await tools.<name>(args)` and emit concise output with `inspect(...values)`; recursive `tools.run_code` calls are forbidden.",
].join("\n");

/** Configuration for `kagari-hybrid-ptc`. */
export interface HybridPtcConfig {
  /** Whether the plugin registers `run_code` and its prompt section. Defaults to `false`. */
  readonly enabled?: boolean;
  /** Default execution timeout in milliseconds. Defaults to `60_000`. */
  readonly defaultTimeoutMs?: number;
  /** Maximum allowed execution timeout in milliseconds. Defaults to `180_000`. */
  readonly maxTimeoutMs?: number;
  /** Maximum total nested tool sub-calls per `run_code` invocation. Defaults to `64`. */
  readonly maxSubCalls?: number;
  /** Maximum concurrent nested tool sub-calls per `run_code` invocation. Defaults to `10`. */
  readonly maxParallelSubCalls?: number;
  /** Maximum UTF-8 bytes retained across `inspect(...)` / `console` output. Defaults to `32_768`. */
  readonly maxOutputBytes?: number;
  /** Optional path to the JSONL efficiency ledger. */
  readonly ledgerPath?: string;
  /** Optional shared {@link EfficiencyLedger} instance. */
  readonly ledger?: EfficiencyLedger;
}

/** Arguments accepted by the `run_code` tool (official DSH 0.4.0 PTC schema). */
export interface RunCodeArgs {
  readonly code: string;
  readonly description: string;
  readonly timeoutMs?: number;
}

/** Canonical structured output returned by `run_code`. */
export interface RunCodeResult {
  readonly logs: readonly string[];
  readonly outputTruncated: boolean;
  readonly subCalls: number;
  readonly parallelPeak: number;
  readonly durationMs: number;
}

interface SemaphoreWaiter {
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
}

class AsyncSemaphore {
  private available: number;
  private readonly waiters: SemaphoreWaiter[] = [];

  constructor(limit: number) {
    this.available = Math.max(1, limit);
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw toAbortError(signal.reason);
    }
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = { resolve, reject, signal };
      if (signal !== undefined) {
        const onAbort = (): void => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(toAbortError(signal.reason));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next !== undefined) {
      if (next.signal !== undefined && next.onAbort !== undefined) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      next.resolve();
      return;
    }
    this.available += 1;
  }
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === "string" && reason !== "" ? reason : "run_code aborted");
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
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

function truncateUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && end < buf.length && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function formatInspectValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  if (value instanceof Error) {
    return value.stack ?? value.message;
  }
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json;
  } catch {
    // Fall back to util.inspect for circular structures or non-JSON values.
  }
  return utilInspect(value, { depth: 4, maxArrayLength: 100, breakLength: 120 });
}

class BoundedLogBuffer {
  readonly logs: string[] = [];
  outputTruncated = false;
  private usedBytes = 0;
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(1, maxBytes);
  }

  appendValues(values: readonly unknown[]): void {
    if (values.length === 0 || this.outputTruncated) return;
    const line = values.map((value) => formatInspectValue(value)).join(" ");
    this.appendLine(line);
  }

  appendLine(line: string): void {
    if (this.outputTruncated) return;
    const separatorBytes = this.logs.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (this.usedBytes + separatorBytes + lineBytes <= this.maxBytes) {
      this.logs.push(line);
      this.usedBytes += separatorBytes + lineBytes;
      return;
    }

    const remaining = Math.max(0, this.maxBytes - this.usedBytes - separatorBytes);
    if (remaining > 0) {
      const partial = truncateUtf8Prefix(line, remaining);
      if (partial.length > 0) {
        this.logs.push(partial);
        this.usedBytes += separatorBytes + Buffer.byteLength(partial, "utf8");
      }
    }
    this.outputTruncated = true;
  }
}

function validateArgs(args: RunCodeArgs): void {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("run_code: arguments must be an object");
  }
  if (typeof args.code !== "string" || args.code.trim() === "") {
    throw new Error('run_code: "code" must be a non-empty string');
  }
  if (typeof args.description !== "string" || args.description.trim() === "") {
    throw new Error('run_code: "description" must be a non-empty string');
  }
  if (
    args.timeoutMs !== undefined &&
    (typeof args.timeoutMs !== "number" || !Number.isFinite(args.timeoutMs))
  ) {
    throw new Error('run_code: "timeoutMs" must be a finite number');
  }
}

function formatSubToolResult(
  toolName: string,
  args: Record<string, unknown>,
  raw: unknown,
  render?: (
    toolArgs: Record<string, unknown>,
    value: unknown,
  ) => readonly { readonly type: string; readonly text?: string }[],
): unknown {
  if (isToolResultLike(raw)) {
    if (raw.isError === true) {
      const text = extractTextBlocks(raw.content);
      throw new Error(text !== "" ? text : `run_code: tool "${toolName}" failed`);
    }
    if (typeof render === "function" && raw.value !== undefined) {
      const rendered = extractTextBlocks(render(args, raw.value));
      if (rendered !== "") return rendered;
    }
    if (Array.isArray(raw.content)) {
      return extractTextBlocks(raw.content);
    }
    if (raw.value !== undefined) {
      return raw.value;
    }
    return raw;
  }
  if (typeof render === "function") {
    const rendered = extractTextBlocks(render(args, raw));
    if (rendered !== "") return rendered;
  }
  return raw;
}

/** Render a {@link RunCodeResult} into model-facing text. */
export function renderRunCodeResult(value: RunCodeResult): string {
  const parts: string[] = [];
  if (value.logs.length > 0) {
    parts.push(value.logs.join("\n"));
  }
  if (value.outputTruncated) {
    parts.push(
      "Program completed. Output was truncated; read current state for missing information without repeating completed actions.",
    );
  }
  return parts.length > 0 ? parts.join("\n") : "(run_code completed with no output)";
}

/**
 * Register the `kagari-hybrid-ptc` plugin (`run_code` tool + prompt section).
 *
 * Opt-in: returns immediately when `config.enabled !== true` or when another
 * provider has already registered `run_code` (such as pure `kagari-ptc`).
 * @param ctx - Cordis host context.
 * @param config - optional hybrid PTC configuration.
 */
export function apply(ctx: KagariContext, config: HybridPtcConfig = {}): void {
  if (config.enabled !== true) return;

  const tools = requireService(ctx.tools, name, "tools");
  // Avoid colliding with a pure PTC registry (`tool-registry-ptc`) that already owns `run_code`.
  if (tools.get?.("run_code") !== undefined) return;

  const maxTimeoutMs = positiveInt(config.maxTimeoutMs, DEFAULT_MAX_TIMEOUT_MS);
  const minTimeoutMs = Math.min(MIN_TIMEOUT_FLOOR_MS, maxTimeoutMs);
  const defaultTimeoutMs = Math.max(
    minTimeoutMs,
    Math.min(positiveInt(config.defaultTimeoutMs, DEFAULT_TIMEOUT_MS), maxTimeoutMs),
  );
  const maxSubCalls = positiveInt(config.maxSubCalls, DEFAULT_MAX_SUB_CALLS);
  const maxParallelSubCalls = positiveInt(
    config.maxParallelSubCalls,
    DEFAULT_MAX_PARALLEL_SUB_CALLS,
  );
  const maxOutputBytes = positiveInt(config.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES);
  const ledger = config.ledger ?? new EfficiencyLedger({ path: config.ledgerPath });

  const unregisterTool = tools.register<RunCodeArgs, RunCodeResult>({
    name: "run_code",
    description:
      "Execute an async JavaScript program body against the available tools for parallel orchestration and local filtering while direct tools remain callable. Takes `code` (async function body; top-level `await` and `return` work), `description` (5-10 word summary), and optional `timeoutMs`. Call tools as `await tools.<name>(args)` and emit selected output with `inspect(...values)`.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["code", "description"],
      properties: {
        code: {
          type: "string",
          description:
            "The program: the body of an async JavaScript function (top-level `await` and `return` work).",
        },
        description: {
          type: "string",
          description:
            "Clear, concise description of what this program does in active voice, 5-10 words.",
        },
        timeoutMs: {
          type: "number",
          description: `Positive elapsed-time budget in milliseconds (clamped to [${minTimeoutMs}, ${maxTimeoutMs}], default ${defaultTimeoutMs}).`,
        },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["logs", "outputTruncated", "subCalls", "parallelPeak", "durationMs"],
        properties: {
          logs: { type: "array", items: { type: "string" } },
          outputTruncated: { type: "boolean" },
          subCalls: { type: "integer" },
          parallelPeak: { type: "integer" },
          durationMs: { type: "number" },
        },
      },
      render: (_args, value) => [{ type: "text", text: renderRunCodeResult(value) }],
    },
    async execute(args: RunCodeArgs, exec: ToolExecLike): Promise<RunCodeResult> {
      validateArgs(args);

      const requestedTimeout = args.timeoutMs ?? defaultTimeoutMs;
      const boundedTimeoutMs = Math.max(
        minTimeoutMs,
        Math.min(Math.floor(requestedTimeout), maxTimeoutMs),
      );

      const startedAt = Date.now();
      const logBuffer = new BoundedLogBuffer(maxOutputBytes);
      const semaphore = new AsyncSemaphore(maxParallelSubCalls);
      const runController = new AbortController();
      const activeTimers = new Set<ReturnType<typeof setTimeout>>();

      let subCalls = 0;
      let inFlight = 0;
      let parallelPeak = 0;
      let timedOut = false;

      const onParentAbort = (): void => {
        if (!runController.signal.aborted) {
          runController.abort(toAbortError(exec.signal?.reason));
        }
      };
      if (exec.signal !== undefined) {
        if (exec.signal.aborted) {
          onParentAbort();
        } else {
          exec.signal.addEventListener("abort", onParentAbort, { once: true });
        }
      }

      const invokeSubTool = async (
        toolName: string,
        rawArgs?: Record<string, unknown>,
      ): Promise<unknown> => {
        if (runController.signal.aborted) {
          throw toAbortError(runController.signal.reason);
        }
        if (toolName === "run_code") {
          throw new Error('run_code: recursive call to "run_code" is not allowed');
        }
        const tool = tools.get?.(toolName, exec.agent);
        if (tool === undefined) {
          throw new Error(`run_code: unknown tool "${toolName}"`);
        }

        const toolArgs = rawArgs === undefined ? {} : rawArgs;
        if (toolArgs === null || typeof toolArgs !== "object" || Array.isArray(toolArgs)) {
          throw new Error(`run_code: tool "${toolName}" expects an arguments object`);
        }

        if (subCalls >= maxSubCalls) {
          throw new Error(`run_code: maxSubCalls limit (${maxSubCalls}) exceeded`);
        }
        subCalls += 1;

        if (toolName === "bash" && typeof toolArgs.command === "string") {
          const admission =
            typeof ctx.get === "function"
              ? (ctx.get("kagariAdmission") as AdmissionServiceLike | undefined)
              : undefined;
          const verdict = admission?.judge?.(toolArgs.command);
          if (verdict?.policy === "forbidden" || verdict?.policy === "held") {
            const id = verdict.id ?? "unknown";
            const reason = verdict.reason ?? "blocked by admission policy";
            throw new Error(
              `run_code: bash blocked by admission ${verdict.policy} (${id}): ${reason}`,
            );
          }
        }

        await semaphore.acquire(runController.signal);
        inFlight += 1;
        if (inFlight > parallelPeak) parallelPeak = inFlight;

        try {
          const subExec: ToolExecLike = {
            ...exec,
            name: toolName,
            arguments: toolArgs,
            signal: runController.signal,
          };
          const rawResult = await tool.execute(toolArgs, subExec);
          return formatSubToolResult(toolName, toolArgs, rawResult, tool.output?.render);
        } finally {
          inFlight -= 1;
          semaphore.release();
        }
      };

      const toolsProxy = new Proxy<Record<string, unknown>>(
        Object.create(null) as Record<string, unknown>,
        {
          get(_target, prop) {
            if (typeof prop !== "string") return undefined;
            if (prop === "then") return undefined;
            if (prop === "toJSON") return () => ({});
            return (toolArgs?: Record<string, unknown>) => invokeSubTool(prop, toolArgs);
          },
        },
      );

      const inspectFn = (...values: unknown[]): void => {
        logBuffer.appendValues(values);
      };

      const sandboxConsole = {
        log: (...values: unknown[]): void => {
          logBuffer.appendValues(values);
        },
        info: (...values: unknown[]): void => {
          logBuffer.appendValues(values);
        },
        warn: (...values: unknown[]): void => {
          logBuffer.appendValues(values);
        },
        error: (...values: unknown[]): void => {
          logBuffer.appendValues(values);
        },
      };

      const sandboxSetTimeout = (
        callback: (...cbArgs: unknown[]) => void,
        delayMs?: number,
        ...cbArgs: unknown[]
      ): ReturnType<typeof setTimeout> => {
        const handle = setTimeout(() => {
          activeTimers.delete(handle);
          if (!runController.signal.aborted) {
            callback(...cbArgs);
          }
        }, delayMs);
        activeTimers.add(handle);
        return handle;
      };

      const sandboxClearTimeout = (handle: ReturnType<typeof setTimeout>): void => {
        activeTimers.delete(handle);
        clearTimeout(handle);
      };

      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        deadlineTimer = setTimeout(() => {
          timedOut = true;
          const timeoutError = new Error(`run_code: timed out after ${boundedTimeoutMs}ms`);
          if (!runController.signal.aborted) {
            runController.abort(timeoutError);
          }
          reject(timeoutError);
        }, boundedTimeoutMs);
      });

      try {
        const sandbox = vm.createContext({
          tools: toolsProxy,
          inspect: inspectFn,
          console: sandboxConsole,
          setTimeout: sandboxSetTimeout,
          clearTimeout: sandboxClearTimeout,
          AbortSignal,
          URL,
          URLSearchParams,
          TextEncoder,
          TextDecoder,
          structuredClone,
        });

        const wrappedSource = `(async (tools, inspect, console) => {\n${args.code}\n})(tools, inspect, console)`;
        const script = new vm.Script(wrappedSource, { filename: "kagari-hybrid-ptc.js" });
        const runPromise = Promise.resolve(
          script.runInContext(sandbox, {
            timeout: boundedTimeoutMs,
            breakOnSigint: true,
          }) as Promise<unknown>,
        );
        // Prevent unhandled rejections if the deadline wins the race before runPromise settles.
        void runPromise.catch(() => undefined);

        const returned = await Promise.race([runPromise, timeoutPromise]);
        if (returned !== undefined) {
          logBuffer.appendValues([returned]);
        }

        const durationMs = Date.now() - startedAt;
        ledger.record({
          kind: "hybrid_ptc",
          description: args.description,
          subCalls,
          parallelPeak,
          durationMs,
          outcome: "succeeded",
        });

        return {
          logs: [...logBuffer.logs],
          outputTruncated: logBuffer.outputTruncated,
          subCalls,
          parallelPeak,
          durationMs,
        };
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        const msg = errorMessage(error);
        const isTimeoutError =
          timedOut || /Script execution timed out/iu.test(msg) || /timed out/iu.test(msg);
        ledger.record({
          kind: "hybrid_ptc",
          description: args.description,
          subCalls,
          parallelPeak,
          durationMs,
          outcome: isTimeoutError ? "timeout" : "failed",
          reason: msg,
        });
        if (isTimeoutError && !timedOut) {
          throw new Error(`run_code: timed out after ${boundedTimeoutMs}ms`, { cause: error });
        }
        throw error;
      } finally {
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        for (const handle of activeTimers) clearTimeout(handle);
        activeTimers.clear();
        if (exec.signal !== undefined) {
          exec.signal.removeEventListener("abort", onParentAbort);
        }
      }
    },
  });

  const systemPrompt =
    typeof ctx.get === "function"
      ? (ctx.get("systemPrompt") as SystemPromptServiceLike | undefined)
      : undefined;
  let unregisterPrompt: Disposer | undefined;
  if (systemPrompt !== undefined && typeof systemPrompt.section === "function") {
    unregisterPrompt = systemPrompt.section({
      name: HYBRID_PTC_SECTION_NAME,
      order: HYBRID_PTC_SECTION_ORDER,
      text: HYBRID_PTC_PROMPT_TEXT,
      interpolate: false,
    });
  }

  if (typeof ctx.effect === "function") {
    ctx.effect(() => {
      return () => {
        unregisterPrompt?.();
        unregisterTool();
      };
    }, "kagari-hybrid-ptc.lifecycle");
  }
}
