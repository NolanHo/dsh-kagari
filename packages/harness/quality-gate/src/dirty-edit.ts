/**
 * `dsh-quality-gate/dirty-edit` — zero-LLM deterministic host state machine
 * that blocks premature turn closure or premature Supermesh `report(ready)`
 * when workspace files were edited without a passing post-edit verification command.
 *
 * Empirical proof (`docs/HARNESS_DESIGN.md`, Waves 11-13): `+8.93%` Non-D5
 * lift with zero LLM calls, supporting both Native and Pure-PTC (`run_code`)
 * execution plus Supermesh Worker `report(state="ready")` pre-execute gating.
 * @module dsh-quality-gate/dirty-edit
 */

import { randomUUID } from "node:crypto";
import Schema from "@deepseek-ai/schemastery";
import {
  type AgentLike,
  type GateContextLike,
  type GateScopeConfig,
  type ToolExecLike,
  type ToolResultLike,
  errorMessage,
  shouldApplyToAgent,
  unwrapVolatileValue,
} from "./scope.ts";

export const name = "dsh-dirty-edit-guard";

export const inject = ["tools"] as const;

/** Producer-owned notice source kind accepted by DSH session format v4+. */
export const NOTICE_SOURCE_KIND = "kagari-dirty-edit-guard";

/** Default maximum unverified-exit nudges per agent turn. */
export const DEFAULT_MAX_NUDGES = 2;

export interface DirtyEditGuardConfig {
  /** Enable unverified post-edit exit guard. Defaults to `true`. */
  readonly enabled?: boolean;
  /** Maximum consecutive nudges before allowing exit/report (default: `2`). */
  readonly maxNudges?: number;
  /**
   * Intercept Supermesh Worker `report(state="ready")` in `tools/pre-execute`
   * (Stage 1 zero-LLM gate before any LLM blind audit or Manager notification).
   * Defaults to `true`.
   */
  readonly supermeshReportGate?: boolean;
  /** Optional preset/role scope filter when mounted globally at the Host layer. */
  readonly scope?: GateScopeConfig;
}

export const Config = Schema.object({
  enabled: Schema.boolean().default(true).volatile(),
  maxNudges: Schema.number().min(0).max(5).step(1).default(DEFAULT_MAX_NUDGES).volatile(),
  supermeshReportGate: Schema.boolean().default(true).volatile(),
});

interface SessionEditState {
  dirty: boolean;
  readonly dirtyFiles: Set<string>;
  pendingVerifyCmd: string | undefined;
  nudges: number;
  /** Set when a Supermesh Worker cleanly hands control back via `ask` or `report`. */
  yieldedControlThisTurn: boolean;
}

interface TurnStoppingPayload {
  readonly agent?: AgentLike;
  readonly signal?: AbortSignal;
}

const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "apply_patch",
  "write_file",
  "edit_file",
]);

const VERIFY_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:pytest|py\.test|unittest|nose2|tox)\b/u,
  /\b(?:cargo\s+(?:test|check|build|clippy|nextest|run)|rustc)\b/u,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|build|check|lint|typecheck|verify)|exec\s+(?:vitest|jest|tsc|oxlint))\b/u,
  /\b(?:vitest|jest|mocha|ava|tap|tsc|tsx|eslint|oxlint|biome|mypy|ruff|flake8|pylint|pyright)\b/u,
  /\b(?:go\s+(?:test|build|vet|run)|mvn\s+(?:test|verify|compile|package)|gradle\s+(?:test|check|build))\b/u,
  /\b(?:ctest|cmake\s+--build|make(?:\s+(?:test|check|all|build|verify))?|ninja|meson\s+test|bazel\s+test)\b/u,
  /\b(?:gcc|g\+\+|clang|clang\+\+|javac|dotnet\s+(?:test|build)|rspec|bundle\s+exec\s+rspec|phpunit|mix\s+test)\b/u,
  /\b(?:curl|httpie|wget)\b.*\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0)\b/u,
];

const SHELL_MUTATION_PATTERNS: readonly RegExp[] = [
  /\bsed\s+(?:-[a-zA-Z]*i|--in-place)\b/u,
  /\bperl\s+-[a-zA-Z]*i\b/u,
  /\b(?:tee|patch)\b/u,
  /\b(?:mv|cp|rm|mkdir|touch|chmod|chown|ln|install)\s+/u,
  /\bgit\s+(?:apply|checkout|restore|reset|clean|rm|mv)\b/u,
  /(?:^|[^&>])>{1,2}\s*(?!\/dev\/null\b)[^\s&|;]+/u,
];

const CLEAN_SCRIPT_RUNNER_RE =
  /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:python3?|node|tsx|deno|bun|ruby|bash|sh|\.\/[\w./-]+)\b/u;

const FAILURE_OUTPUT_PATTERNS: readonly RegExp[] = [
  /\bexit\s+code\s*:?\s*[1-9]\d*\b/iu,
  /\bexited\s+with\s+(?:code\s+)?[1-9]\d*\b/iu,
  /\b(?:AssertionError|SyntaxError|TypeError|ReferenceError|ImportError|ModuleNotFoundError|Traceback \(most recent call last\))\b/u,
  /\btest\s+result:\s*FAILED\b/u,
  /^\s*FAIL\s+/mu,
  /\b[1-9]\d*\s+failed\b/iu,
];

/** Whether a shell command likely mutates workspace files. */
export function isShellMutationCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed === "") return false;
  return SHELL_MUTATION_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Whether a non-mutating shell command qualifies as a genuine post-edit
 * verification check (standard test/build/lint runners or clean non-git script
 * runners such as `python3 verify.py`, `node check.mjs`, `./run`).
 */
export function isVerificationCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed === "") return false;
  if (isShellMutationCommand(trimmed)) return false;
  if (VERIFY_TOKEN_PATTERNS.some((pattern) => pattern.test(trimmed))) return true;
  if (CLEAN_SCRIPT_RUNNER_RE.test(trimmed) && !/\s--?(?:version|help)\b/u.test(trimmed)) {
    return true;
  }
  return false;
}

/** Inspect PTC `run_code` source for file mutations and verification commands. */
export function analyzePtcCode(code: string): {
  readonly mutated: boolean;
  readonly verifiedAfterLastMutation: boolean;
} {
  let lastMutationIdx = -1;
  for (const match of code.matchAll(
    /\btools\.(?:write|edit|apply_patch|write_file|edit_file)\s*\(/gu,
  )) {
    if (match.index !== undefined && match.index > lastMutationIdx) {
      lastMutationIdx = match.index;
    }
  }
  let lastVerifyIdx = -1;
  for (const match of code.matchAll(
    /\btools\.bash\s*\(\s*\{[\s\S]*?command\s*:\s*["'`]([^"'`]+)["'`]/gu,
  )) {
    const cmd = match[1] ?? "";
    const idx = match.index ?? 0;
    if (isShellMutationCommand(cmd)) {
      if (idx > lastMutationIdx) lastMutationIdx = idx;
    } else if (isVerificationCommand(cmd)) {
      if (idx > lastVerifyIdx) lastVerifyIdx = idx;
    }
  }
  return {
    mutated: lastMutationIdx >= 0,
    verifiedAfterLastMutation: lastVerifyIdx > lastMutationIdx && lastVerifyIdx >= 0,
  };
}

function extractResultText(result: ToolResultLike | undefined): string {
  if (result === undefined) return "";
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (typeof block?.text === "string") parts.push(block.text);
    }
  }
  if (typeof result.value === "string") parts.push(result.value);
  return parts.join("\n");
}

function resultLooksFailed(result: ToolResultLike | undefined): boolean {
  if (result === undefined) return false;
  if (result.isError === true) return true;
  if (
    result.meta !== undefined &&
    typeof result.meta.exitCode === "number" &&
    result.meta.exitCode !== 0
  ) {
    return true;
  }
  const text = extractResultText(result);
  if (text === "") return false;
  return FAILURE_OUTPUT_PATTERNS.some((pattern) => pattern.test(text));
}

function readArmedGoal(ctx: GateContextLike, agent: AgentLike): boolean {
  const goals =
    typeof ctx.get === "function"
      ? (ctx.get("goals") as
          | { get?(a: AgentLike): { phase?: string; activation?: string } | undefined }
          | undefined)
      : undefined;
  if (goals === undefined || typeof goals.get !== "function") return false;
  const goal = goals.get(agent);
  return goal !== undefined && goal.phase === "active" && goal.activation === "armed";
}

function extractPathArg(args: Record<string, unknown> | undefined): string | undefined {
  if (args === undefined) return undefined;
  for (const key of ["path", "file_path", "filePath", "target"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function formatDirtyFileList(files: ReadonlySet<string>): string {
  const list = [...files].slice(0, 8);
  return list.length > 0 ? list.map((f) => `\`${f}\``).join(", ") : "modified workspace file(s)";
}

function buildNudgeMessage(files: ReadonlySet<string>, nudgeIdx: number, maxNudges: number) {
  const fileList = formatDirtyFileList(files);
  // 中文：确定性改后未测提醒——当 Agent 改完代码但未跑通过验证命令就试图结束回合时轻推一次。
  return {
    role: "user" as const,
    content: [
      {
        type: "text" as const,
        text:
          `[kagari-dirty-edit-guard ${nudgeIdx}/${maxNudges}] You modified ${fileList} without running a passing verification command after your last edit. ` +
          "Before finishing, run the relevant test/build/check command (or directly execute the updated script) and confirm it exits cleanly with zero errors.",
      },
    ],
    source: {
      kind: NOTICE_SOURCE_KIND,
      form: "notice" as const,
      summary: `Unverified edits detected (${nudgeIdx}/${maxNudges})`,
    },
    id: randomUUID(),
  };
}

export function apply(ctx: GateContextLike, rawConfig: DirtyEditGuardConfig = {}): void {
  const readEnabled = () => unwrapVolatileValue<boolean>(rawConfig.enabled) !== false;
  const readMaxNudges = () => {
    const val = unwrapVolatileValue<number>(rawConfig.maxNudges);
    return typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : DEFAULT_MAX_NUDGES;
  };
  const readReportGate = () =>
    unwrapVolatileValue<boolean>(rawConfig.supermeshReportGate) !== false;

  const states = new Map<string, SessionEditState>();
  const getState = (agentId: string): SessionEditState => {
    let state = states.get(agentId);
    if (state === undefined) {
      state = {
        dirty: false,
        dirtyFiles: new Set(),
        pendingVerifyCmd: undefined,
        nudges: 0,
        yieldedControlThisTurn: false,
      };
      states.set(agentId, state);
    }
    return state;
  };

  ctx.effect?.(() => {
    if (typeof ctx.on !== "function") return undefined;

    // Prepend so zero-LLM dirty-edit check runs BEFORE LLM blind-verifier on `report(state="ready")`.
    const offPre = ctx.on(
      "tools/pre-execute",
      async (rawExec: unknown, rawNext: unknown) => {
        const exec = rawExec as ToolExecLike | undefined;
        const next = rawNext as () => unknown;
        if (!readEnabled()) return next();
        const agent = exec?.agent;
        if (agent !== undefined && shouldApplyToAgent(ctx, agent, rawConfig.scope)) {
          const state = getState(agent.id);
          const toolName = exec?.name ?? "";

          // Stage 1 Supermesh Worker gate: block premature `report(state="ready")` with unverified edits.
          if (
            readReportGate() &&
            toolName === "report" &&
            exec?.arguments?.state === "ready" &&
            state.dirty
          ) {
            const maxNudges = readMaxNudges();
            if (maxNudges > 0 && state.nudges < maxNudges) {
              state.nudges += 1;
              const fileList = formatDirtyFileList(state.dirtyFiles);
              // 中文：Supermesh Worker 阶段 1 拦截——改完代码未跑通过验证命令就调用 report(ready) 时直接拒绝。
              const reason =
                `[dsh-dirty-edit-guard ${state.nudges}/${maxNudges}] QUALITY_GATE_UNVERIFIED_EDITS: ` +
                `You modified ${fileList} without a passing verification command after your last edit. ` +
                `Run the relevant test/build/check command and confirm it passes before calling report(state="ready") again.`;
              return {
                kind: "deny",
                reason,
                info: { name: "DirtyEditGateError", code: "QUALITY_GATE_UNVERIFIED_EDITS" },
              };
            }
          }

          if (MUTATING_TOOLS.has(toolName)) {
            state.dirty = true;
            state.yieldedControlThisTurn = false;
            const pathArg = extractPathArg(exec?.arguments);
            if (pathArg !== undefined) state.dirtyFiles.add(pathArg);
            state.pendingVerifyCmd = undefined;
          } else if (toolName === "bash" || toolName === "pwsh") {
            const command =
              typeof exec?.arguments?.command === "string" ? exec.arguments.command : "";
            if (isShellMutationCommand(command)) {
              state.dirty = true;
              state.yieldedControlThisTurn = false;
              state.pendingVerifyCmd = undefined;
            } else if (isVerificationCommand(command)) {
              state.pendingVerifyCmd = command;
            }
          } else if (toolName === "run_code") {
            const code = typeof exec?.arguments?.code === "string" ? exec.arguments.code : "";
            const ptc = analyzePtcCode(code);
            if (ptc.mutated) {
              state.dirty = true;
              state.yieldedControlThisTurn = false;
              state.pendingVerifyCmd = ptc.verifiedAfterLastMutation ? "ptc:verified" : undefined;
            } else if (ptc.verifiedAfterLastMutation) {
              state.pendingVerifyCmd = "ptc:verified";
            }
          }
        }
        return next();
      },
      { prepend: true },
    );

    const offPost = ctx.on(
      "tools/post-execute",
      async (rawExec: unknown, rawResult: unknown, rawNext: unknown) => {
        const exec = rawExec as ToolExecLike | undefined;
        const result = rawResult as ToolResultLike | undefined;
        const next = rawNext as () => unknown;
        if (!readEnabled()) return next();
        const agent = exec?.agent;
        if (agent !== undefined && shouldApplyToAgent(ctx, agent, rawConfig.scope)) {
          const state = getState(agent.id);
          const toolName = exec?.name ?? "";

          if (toolName === "ask" && result?.isError !== true) {
            state.yieldedControlThisTurn = true;
          } else if (toolName === "report" && result?.isError !== true) {
            state.yieldedControlThisTurn = true;
            if (exec?.arguments?.state === "ready") {
              state.dirty = false;
              state.dirtyFiles.clear();
              state.pendingVerifyCmd = undefined;
              state.nudges = 0;
            }
          } else if (
            (toolName === "bash" || toolName === "pwsh" || toolName === "run_code") &&
            state.pendingVerifyCmd !== undefined
          ) {
            const pending = state.pendingVerifyCmd;
            state.pendingVerifyCmd = undefined;
            if (!resultLooksFailed(result)) {
              state.dirty = false;
              state.dirtyFiles.clear();
              state.nudges = 0;
            } else {
              ctx.logger?.debug?.(
                `dsh-dirty-edit-guard: verification command failed (${pending.slice(0, 80)}); keeping dirty state`,
              );
            }
          }
        }
        return next();
      },
    );

    const offStopping = ctx.on("agent/turn-stopping", (rawPayload: unknown) => {
      if (!readEnabled()) return;
      const payload = rawPayload as TurnStoppingPayload | undefined;
      const agent = payload?.agent;
      if (agent === undefined || payload?.signal?.aborted) return;
      if (!shouldApplyToAgent(ctx, agent, rawConfig.scope)) return;

      const state = states.get(agent.id);
      if (state === undefined) return;
      if (state.yieldedControlThisTurn) {
        state.yieldedControlThisTurn = false;
        return;
      }
      if (!state.dirty) return;

      const maxNudges = readMaxNudges();
      if (maxNudges === 0) return;

      try {
        if (readArmedGoal(ctx, agent)) return;
        if (state.nudges >= maxNudges) {
          state.dirty = false;
          state.dirtyFiles.clear();
          state.nudges = 0;
          return;
        }
        state.nudges += 1;
        agent.steer?.(buildNudgeMessage(state.dirtyFiles, state.nudges, maxNudges));
      } catch (error) {
        ctx.logger?.warn?.(`dsh-dirty-edit-guard: skipped: ${errorMessage(error)}`);
      }
    });

    const offDisposed = ctx.on("agent/disposed", (rawPayload: unknown) => {
      const record =
        rawPayload !== null && rawPayload !== undefined && typeof rawPayload === "object"
          ? (rawPayload as { readonly agent?: AgentLike; readonly id?: unknown })
          : undefined;
      const id =
        typeof record?.agent?.id === "string"
          ? record.agent.id
          : typeof record?.id === "string"
            ? record.id
            : undefined;
      if (id !== undefined) states.delete(id);
    });

    return () => {
      offPre?.();
      offPost?.();
      offStopping?.();
      offDisposed?.();
      states.clear();
    };
  }, "dsh-dirty-edit-guard.lifecycle");
}
