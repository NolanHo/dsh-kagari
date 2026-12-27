/**
 * `kagari-dirty-edit-guard` — zero-LLM deterministic host state machine that
 * blocks premature turn closure when workspace files were edited without a
 * passing post-edit verification command.
 *
 * Ported from `dsh-headless-rl` DirtyEditGuard v14 (Waves 11-13: +8.93% Non-D5
 * lift with zero LLM calls, non-git script runner support, and same-turn
 * edit-after-test invalidation).
 *
 * Restraint invariants (docs/HARNESS_DESIGN.md):
 * - Single zero-LLM `tools/pre-execute` + `tools/post-execute` + `agent/turn-stopping` owner.
 * - Zero custom `isolate` realms or `ctx.provide` services.
 * - Yields to armed `dsh-better-goal`, skips subagents / `dsh-mnemon` / aborted
 *   signals / pure text Q&A turns (zero workspace edits).
 * @module plugins/dirty-edit-guard
 */

import { randomUUID } from "node:crypto";
import type { AgentLike, KagariContext, ToolExecLike, ToolResultLike } from "../../types/dsh.ts";
import { errorMessage } from "../lib/errors.ts";
import { isMnemonManagedAgent } from "../lib/mnemon.ts";

export const name = "kagari-dirty-edit-guard";

export const inject = ["tools"] as const;

/** Producer-owned notice source kind accepted by DSH session format v4+. */
export const NOTICE_SOURCE_KIND = "kagari-dirty-edit-guard";

/** Default maximum unverified-exit nudges per agent turn. */
export const DEFAULT_MAX_NUDGES = 2;

export interface DirtyEditGuardConfig {
  /** Enable unverified post-edit exit guard. Defaults to `true`. */
  readonly enabled?: boolean;
  /** Maximum consecutive nudges before allowing exit (default: `2`). */
  readonly maxNudges?: number;
}

interface SessionEditState {
  dirty: boolean;
  readonly dirtyFiles: Set<string>;
  pendingVerifyCmd: string | undefined;
  nudges: number;
}

interface TurnStoppingPayload {
  readonly agent?: AgentLike & { steer?(message: unknown): void };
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
  // v14 non-git script runner recognition: allow `python3 ...`, `node ...`, `./script`
  // provided it is not a trivial one-liner print/version probe.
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

function isSubagent(agent: AgentLike): boolean {
  const header = agent.session?.header;
  if (typeof header?.delegationDepth === "number" && header.delegationDepth > 0) return true;
  if (typeof header?.parentSession === "string" && header.parentSession !== "") return true;
  return false;
}

function readArmedGoal(ctx: KagariContext, agent: AgentLike): boolean {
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

function extractEditedPath(args: Record<string, unknown> | undefined): string | undefined {
  if (args === undefined) return undefined;
  for (const key of ["path", "file_path", "filePath", "target"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "") return val.trim();
  }
  return undefined;
}

function buildNudgeMessage(files: readonly string[], nudgeIndex: number, maxNudges: number) {
  const fileList =
    files.length > 0
      ? files
          .slice(0, 10)
          .map((f) => `  - ${f}`)
          .join("\n")
      : "  - (workspace files modified via shell / patch)";
  const text = [
    `[kagari-dirty-edit-guard check ${nudgeIndex}/${maxNudges}]`,
    "Workspace files were modified since the last passing verification command:",
    fileList,
    "",
    "Before finishing, run the relevant build, test, or verification command and confirm it passes on the current on-disk state.",
  ].join("\n");
  return {
    role: "user" as const,
    content: [{ type: "text" as const, text }],
    source: {
      kind: NOTICE_SOURCE_KIND,
      form: "notice" as const,
      summary: `Unverified edits require post-edit check (${nudgeIndex}/${maxNudges})`,
    },
    id: randomUUID(),
  };
}

export function apply(ctx: KagariContext, config: DirtyEditGuardConfig = {}): void {
  if (config.enabled === false) return;
  const maxNudges =
    typeof config.maxNudges === "number" &&
    Number.isInteger(config.maxNudges) &&
    config.maxNudges >= 0
      ? config.maxNudges
      : DEFAULT_MAX_NUDGES;

  const states = new Map<string, SessionEditState>();

  const getState = (agentId: string): SessionEditState => {
    let state = states.get(agentId);
    if (state === undefined) {
      state = {
        dirty: false,
        dirtyFiles: new Set(),
        pendingVerifyCmd: undefined,
        nudges: 0,
      };
      states.set(agentId, state);
    }
    return state;
  };

  ctx.effect?.(() => {
    if (typeof ctx.on !== "function") return undefined;

    const offPre = ctx.on("tools/pre-execute", async (rawExec: unknown, rawNext: unknown) => {
      const exec = rawExec as ToolExecLike | undefined;
      const next = rawNext as () => unknown;
      const agent = exec?.agent;
      if (agent === undefined || isSubagent(agent) || isMnemonManagedAgent(agent)) {
        return next();
      }
      const toolName = exec?.name ?? "";
      const args = exec?.arguments;
      const state = getState(agent.id);

      if (MUTATING_TOOLS.has(toolName)) {
        state.dirty = true;
        state.pendingVerifyCmd = undefined;
        const editedPath = extractEditedPath(args);
        if (editedPath !== undefined) state.dirtyFiles.add(editedPath);
      } else if (toolName === "bash" || toolName === "pwsh") {
        const cmd =
          typeof args?.command === "string"
            ? args.command
            : typeof args?.cmd === "string"
              ? args.cmd
              : "";
        if (isShellMutationCommand(cmd)) {
          state.dirty = true;
          state.pendingVerifyCmd = undefined;
        } else if (state.dirty && isVerificationCommand(cmd)) {
          state.pendingVerifyCmd = cmd.trim().slice(0, 120);
        }
      } else if (toolName === "run_code") {
        const code = typeof args?.code === "string" ? args.code : "";
        const analysis = analyzePtcCode(code);
        if (analysis.mutated) {
          state.dirty = true;
          state.pendingVerifyCmd = analysis.verifiedAfterLastMutation
            ? "run_code (post-edit verification)"
            : undefined;
        } else if (state.dirty && analysis.verifiedAfterLastMutation) {
          state.pendingVerifyCmd = "run_code (verification)";
        }
      }
      return next();
    });

    const offPost = ctx.on(
      "tools/post-execute",
      async (rawExec: unknown, rawResult: unknown, rawNext: unknown) => {
        const exec = rawExec as ToolExecLike | undefined;
        const result = rawResult as ToolResultLike | undefined;
        const next = rawNext as () => unknown;
        const agent = exec?.agent;
        if (agent !== undefined) {
          const state = states.get(agent.id);
          if (state !== undefined && state.pendingVerifyCmd !== undefined) {
            const pending = state.pendingVerifyCmd;
            state.pendingVerifyCmd = undefined;
            if (!resultLooksFailed(result)) {
              state.dirty = false;
              state.dirtyFiles.clear();
              state.nudges = 0;
              ctx.logger?.debug?.(
                `kagari-dirty-edit-guard: cleared dirty state for ${agent.id} via "${pending}"`,
              );
            }
          }
        }
        return next();
      },
    );

    const offStopping = ctx.on("agent/turn-stopping", (rawPayload: unknown) => {
      const payload = rawPayload as TurnStoppingPayload | undefined;
      const agent = payload?.agent;
      if (agent === undefined || payload?.signal?.aborted) return;
      if (isSubagent(agent) || isMnemonManagedAgent(agent)) return;
      try {
        if (readArmedGoal(ctx, agent)) return;
        const state = states.get(agent.id);
        if (state === undefined || !state.dirty) return;
        if (state.nudges >= maxNudges) {
          state.dirty = false;
          state.dirtyFiles.clear();
          state.nudges = 0;
          return;
        }
        state.nudges += 1;
        agent.steer?.(buildNudgeMessage([...state.dirtyFiles], state.nudges, maxNudges));
      } catch (error) {
        ctx.logger?.warn?.(`kagari-dirty-edit-guard: skipped: ${errorMessage(error)}`);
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
  }, "kagari-dirty-edit-guard.lifecycle");
}
