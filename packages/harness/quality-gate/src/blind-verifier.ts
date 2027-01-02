/**
 * `dsh-quality-gate/blind-verifier` — Bias-Free Clean-Slate Adversarial
 * Verifier v15 with paginated `read_session_turns`, live worktree + committed
 * branch diff inspection, Goal-Exit gating, and Supermesh Worker
 * `report(state="ready")` pre-execute gating.
 *
 * Key upgrades over v14 (`docs/HARNESS_DESIGN.md` Waves 11-14):
 * - **Supermesh Worker pre-`report(ready)` gating** (`supermeshReportGate: true`):
 *   Intercepts `tools/pre-execute` on `report(state="ready")` BEFORE Manager is
 *   notified, rejecting broken deliverables back to the Worker internally and
 *   skipping duplicate `agent/turn-stopping` audits once verified.
 * - **PTC timeout exemption**: registers `"report"` with `ctx.betterPtc` so
 *   `run_code` pauses its elapsed wall-clock timer while blind verification runs.
 * - **Live worktree & branch-commit ground truth**: resolves `cwd` from
 *   `ctx.workingDirectory.get(agent.session)` and inspects both dirty files AND
 *   committed branch diffs (`git diff --stat <base>..HEAD` / `git show --stat HEAD`)
 *   so Supermesh Workers that `git commit` before `report(ready)` are audited accurately.
 * - **Host-safe scoping**: mountable inside ANY preset OR globally at the Host
 *   layer (automatically skips `reception`/`orchestrator`/`manager`, `chat`,
 *   delegated subagents, and `dsh-mnemon`).
 * @module dsh-quality-gate/blind-verifier
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import Schema from "@deepseek-ai/schemastery";
import { BlockAssembler, type ContentBlock, type ToolSchema } from "@deepseek-ai/dsh-llm";
import {
  type AgentLike,
  type GateContextLike,
  type GateScopeConfig,
  type SessionEventLike,
  type ToolDefinitionLike,
  type ToolExecLike,
  type ToolResultLike,
  errorMessage,
  registerPtcDeadlineExemption,
  resolveAgentCwd,
  shouldApplyToAgent,
  unwrapVolatileValue,
} from "./scope.ts";
import { analyzePtcCode, isShellMutationCommand } from "./dirty-edit.ts";

const execFileAsync = promisify(execFile);

export const name = "dsh-blind-verifier";

export const inject = ["llm", "tools"] as const;

/** Producer-owned notice source kind accepted by DSH session format v4+. */
export const NOTICE_SOURCE_KIND = "kagari-blind-verifier";

export const DEFAULT_MAX_STEPS = 10;
export const DEFAULT_MAX_REVIEWS = 2;
export const DEFAULT_TIMEOUT_MS = 360_000;
export const DEFAULT_VERIFIER_MODEL = "deepseek-flash";

export type BlindVerifierTriggerMode =
  | "goal-exit"
  | "code-changes"
  | "goal-exit-or-code-changes"
  | "always";

export interface BlindVerifierConfig {
  /** Enable clean-slate blind completion auditing. Defaults to `true`. */
  readonly enabled?: boolean;
  /**
   * When to invoke the Blind Verifier on `agent/turn-stopping`:
   * - `"goal-exit-or-code-changes"` (default, Wave 14 validated): on goal exit OR workspace file edits.
   * - `"goal-exit"`: ONLY when exiting an active goal (`goal(complete)`, or `pause` if `auditGoalPause: true`).
   * - `"code-changes"`: whenever workspace files were modified during the turn.
   * - `"always"`: every non-trivial turn.
   */
  readonly triggerMode?: BlindVerifierTriggerMode;
  /** Also audit `goal(action="pause")` transitions (default: `false`). */
  readonly auditGoalPause?: boolean;
  /** Audit pure text Q&A turns with zero workspace edits (default: `false`). */
  readonly auditTextOnlyTurns?: boolean;
  /** Maximum read-only tool rounds per audit before mandatory verdict-only turn (default: `10`). */
  readonly maxSteps?: number;
  /** Maximum `VERDICT: REJECT` rounds per turn/delivery (default: `2`). */
  readonly maxReviews?: number;
  /** Wall-clock timeout per audit in ms (default: `360000`). */
  readonly timeoutMs?: number;
  /** Optional independent provider override (empty = inherit current session provider). */
  readonly provider?: string;
  /**
   * Verifier model id (defaults to `"deepseek-flash"` on the active session
   * provider, falling back to the session model if unavailable; set to `""` to
   * always reuse the active session model).
   */
  readonly model?: string;
  /**
   * Intercept Supermesh Worker `report(state="ready")` in `tools/pre-execute`
   * so blind verification gates delivery BEFORE notifying Manager and avoids
   * duplicate post-report `agent/turn-stopping` audits. Defaults to `true`.
   */
  readonly supermeshReportGate?: boolean;
  /** Optional preset/role scope filter when mounted globally at the Host layer. */
  readonly scope?: GateScopeConfig;
}

export const Config = Schema.object({
  enabled: Schema.boolean().default(true).volatile(),
  triggerMode: Schema.union(["goal-exit", "code-changes", "goal-exit-or-code-changes", "always"])
    .default("goal-exit-or-code-changes")
    .volatile(),
  auditGoalPause: Schema.boolean().default(false).volatile(),
  auditTextOnlyTurns: Schema.boolean().default(false).volatile(),
  maxSteps: Schema.number().min(1).max(20).step(1).default(DEFAULT_MAX_STEPS).volatile(),
  maxReviews: Schema.number().min(0).max(5).step(1).default(DEFAULT_MAX_REVIEWS).volatile(),
  timeoutMs: Schema.number()
    .min(5_000)
    .max(600_000)
    .step(5_000)
    .default(DEFAULT_TIMEOUT_MS)
    .volatile(),
  provider: Schema.string().default("").volatile(),
  model: Schema.string().default(DEFAULT_VERIFIER_MODEL).volatile(),
  supermeshReportGate: Schema.boolean().default(true).volatile(),
});

interface TurnEntry {
  readonly index: number;
  readonly role: "user" | "assistant";
  readonly text: string;
}

interface PendingGoalExit {
  readonly action: "complete" | "pause";
  readonly objective: string;
  readonly maxGoalRounds?: number;
}

interface AgentAuditState {
  hasWorkspaceMutation: boolean;
  pendingGoalExit: PendingGoalExit | undefined;
  rejectsThisTurn: number;
  /** True once `report(state="ready")` passed pre-execute blind audit in this turn. */
  verifiedReadyThisTurn: boolean;
  /** True when a Supermesh Worker cleanly handed control back via `ask` or non-ready `report`. */
  yieldedControlThisTurn: boolean;
}

interface TurnStoppingPayload {
  readonly agent?: AgentLike;
  readonly signal?: AbortSignal;
}

interface GoalServiceLike {
  get?(agent: AgentLike):
    | {
        readonly id: string;
        readonly revision: number;
        readonly objective: string;
        readonly phase: string;
        readonly activation?: string;
        readonly maxGoalRounds?: number;
      }
    | undefined;
  create?(
    agent: AgentLike,
    req: { readonly objective: string; readonly maxGoalRounds?: number },
  ): unknown;
  resume?(agent: AgentLike, ref: { readonly id: string; readonly revision: number }): unknown;
}

interface AuditRequestMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: readonly ContentBlock[];
  readonly id?: string;
  readonly toolCallId?: string;
  readonly source?: { readonly kind: string };
}

interface AuditGenerateOptions {
  readonly provider: string;
  readonly model: string;
  readonly messages: readonly AuditRequestMessage[];
  readonly tools?: readonly ToolSchema[];
  readonly signal?: AbortSignal;
}

interface LlmServiceLike {
  stream(options: AuditGenerateOptions): AsyncIterable<unknown>;
  resolveModelInfo?(provider: string, model: string): Promise<unknown>;
}

const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "apply_patch",
  "write_file",
  "edit_file",
  "goal",
  "todo_write",
  "subagent",
  "subagent_fork",
  "send_message",
  "interrupt_agent",
  "ask_user_question",
  "job_kill",
  "report",
  "ask",
]);

const READONLY_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "bash",
  "obs_recall",
  "run_code",
]);

// 中文：供只读盲审子循环按需翻阅父会话历史消息（如前期规划/澄清），避免塞入整段对话造成确认偏见。
const READ_SESSION_TURNS_SCHEMA: ToolSchema = {
  name: "read_session_turns",
  description:
    "Browse the parent session's user and assistant turns (like scrolling up/down through chat history) to inspect agreed plans, specs, or follow-up clarifications. Read-only.",
  parameters: {
    type: "object",
    properties: {
      before: {
        type: "integer",
        description: "Scroll UP: return turns strictly older than this 1-based turn index.",
      },
      after: {
        type: "integer",
        description: "Scroll DOWN: return turns strictly newer than this 1-based turn index.",
      },
      limit: {
        type: "integer",
        description: "Maximum turns per page (default: 4, max: 10).",
      },
      indices: {
        type: "array",
        items: { type: "integer" },
        description: "Jump directly to specific 1-based turn indices (e.g. [1, 4]).",
      },
      query: {
        type: "string",
        description: "Optional case-insensitive substring filter across turns.",
      },
      max_chars: {
        type: "integer",
        description: "Maximum characters per returned turn (default: 4000, max: 20000).",
      },
    },
  },
};

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function extractBlocksText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item !== null && typeof item === "object" && (item as { type?: unknown }).type === "text") {
      const text = (item as { text?: unknown }).text;
      if (typeof text === "string" && text.trim() !== "") parts.push(text);
    }
  }
  return parts.join("\n");
}

/** Extract chronological 1-based user & assistant turns from a DSH session event snapshot. */
export function extractSessionTurns(events: readonly SessionEventLike[]): TurnEntry[] {
  const turns: TurnEntry[] = [];
  let idx = 0;
  for (const ev of events) {
    if (ev.type === "user/message") {
      const data = ev.data as
        | { readonly message?: { readonly content?: unknown }; readonly content?: unknown }
        | undefined;
      const text = extractBlocksText(data?.message?.content ?? data?.content).trim();
      if (text === "") continue;
      idx += 1;
      turns.push({ index: idx, role: "user", text });
    } else if (ev.type === "assistant/message") {
      const data = ev.data as
        | { readonly message?: { readonly content?: unknown }; readonly content?: unknown }
        | undefined;
      const text = extractBlocksText(data?.message?.content ?? data?.content).trim();
      if (text === "") continue;
      idx += 1;
      turns.push({ index: idx, role: "assistant", text });
    }
  }
  return turns;
}

/**
 * Build `<SESSION_TURN_INDEX>` — full text of original user prompt + up to 2
 * recent user turns, plus a compact directory of all turns. When
 * `hasWorkspaceChanges` is true (Type A code task), the latest assistant turn
 * preview is redacted upfront to eliminate confirmation bias.
 */
export function buildSessionTurnIndex(
  turns: readonly TurnEntry[],
  hasWorkspaceChanges: boolean,
): string {
  if (turns.length === 0) return "(no conversation turns recorded)";
  const userTurns = turns.filter((t) => t.role === "user");
  const lastAssistantIdx = [...turns].reverse().find((t) => t.role === "assistant")?.index;
  const pinnedUserIndices = new Set<number>();
  const firstUser = userTurns[0];
  if (firstUser !== undefined) pinnedUserIndices.add(firstUser.index);
  for (const u of userTurns.slice(-2)) pinnedUserIndices.add(u.index);

  const lines: string[] = ["### Full User Requirements"];
  for (const t of turns) {
    if (pinnedUserIndices.has(t.index)) {
      lines.push(`[#${t.index} user] ${truncateText(t.text, 8_000)}`);
    }
  }
  lines.push(
    "",
    `### Turn Directory (${turns.length} total turns; call read_session_turns to inspect any turn)`,
  );
  for (const t of turns) {
    if (hasWorkspaceChanges && t.index === lastAssistantIdx) {
      lines.push(
        `[#${t.index}] assistant (${t.text.length} chars) — [redacted upfront on code task to prevent confirmation bias; inspect via read_session_turns if needed]`,
      );
    } else {
      const preview = t.text.replace(/\s+/gu, " ").slice(0, 140);
      lines.push(`[#${t.index}] ${t.role} (${t.text.length} chars): ${preview}`);
    }
  }
  return lines.join("\n");
}

/** Execute human-style paginated `read_session_turns` over extracted parent turns. */
export function executeReadSessionTurns(
  turns: readonly TurnEntry[],
  args: Record<string, unknown>,
): string {
  if (turns.length === 0) return "No session turns available.";
  const limit = Math.max(
    1,
    Math.min(
      10,
      typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 4,
    ),
  );
  const maxChars = Math.max(
    256,
    Math.min(
      20_000,
      typeof args.max_chars === "number" && Number.isFinite(args.max_chars)
        ? Math.floor(args.max_chars)
        : 4_000,
    ),
  );
  const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
  const indices = Array.isArray(args.indices)
    ? args.indices.filter((n): n is number => typeof n === "number" && Number.isInteger(n))
    : [];

  let selected: TurnEntry[];
  const before = args.before;
  const after = args.after;
  if (indices.length > 0) {
    const wanted = new Set(indices);
    selected = turns.filter((t) => wanted.has(t.index)).slice(0, limit);
  } else if (query !== "") {
    selected = turns.filter((t) => t.text.toLowerCase().includes(query)).slice(-limit);
  } else if (typeof before === "number" && Number.isFinite(before)) {
    const older = turns.filter((t) => t.index < before);
    selected = older.slice(-limit);
  } else if (typeof after === "number" && Number.isFinite(after)) {
    const newer = turns.filter((t) => t.index > after);
    selected = newer.slice(0, limit);
  } else {
    selected = turns.slice(-limit);
  }

  if (selected.length === 0) {
    return `No matching turns (session has ${turns.length} turn(s), indices 1..${turns.length}).`;
  }
  const firstTurn = selected[0];
  const lastTurn = selected[selected.length - 1];
  if (firstTurn === undefined || lastTurn === undefined) {
    return `No matching turns (session has ${turns.length} turn(s), indices 1..${turns.length}).`;
  }
  const firstIdx = firstTurn.index;
  const lastIdx = lastTurn.index;
  const olderCount = turns.filter((t) => t.index < firstIdx).length;
  const newerCount = turns.filter((t) => t.index > lastIdx).length;

  const body = selected.map((t) => `[#${t.index}] ${t.role}\n${truncateText(t.text, maxChars)}`);
  const nav = [
    olderCount > 0
      ? `${olderCount} older turn(s): call \`before=${firstIdx}\` to scroll up`
      : "at earliest turn",
    newerCount > 0
      ? `${newerCount} newer turn(s): call \`after=${lastIdx}\` to scroll down`
      : "at latest turn",
  ].join(" | ");
  return `${body.join("\n\n---\n\n")}\n\n[${nav}]`;
}

/** Parse strict `VERDICT: PASS` vs `VERDICT: REJECT` (fail-open on ambiguous text). */
export function parseVerdict(raw: string): { readonly passed: boolean; readonly detail: string } {
  const cleaned = raw.trim();
  const rejectRe = /(?:^|\n)\s*(?:\*\*|##\s*)?VERDICT\s*:\s*REJECT\b/iu;
  const passRe = /(?:^|\n)\s*(?:\*\*|##\s*)?VERDICT\s*:\s*PASS\b/iu;
  if (rejectRe.test(cleaned)) return { passed: false, detail: cleaned };
  if (passRe.test(cleaned)) return { passed: true, detail: cleaned };
  return { passed: true, detail: cleaned };
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    timeout: 5_000,
    maxBuffer: 256 * 1024,
  });
  return stdout.trim();
}

/**
 * Inspect BOTH uncommitted working-tree changes AND committed branch deltas
 * (critical for Supermesh Workers that `git commit` inside a feature worktree
 * before calling `report(state="ready")`).
 */
export async function collectWorkspaceGroundTruth(
  cwd: string,
): Promise<{ readonly summary: string; readonly hasChanges: boolean }> {
  try {
    const status = await runGit(cwd, ["status", "--short"]);
    const sections: string[] = [];
    let hasChanges = false;

    if (status !== "") {
      hasChanges = true;
      sections.push("git status --short:", truncateText(status, 4_000));
      const diffStat = await runGit(cwd, ["diff", "--stat"]).catch(() => "");
      if (diffStat !== "") {
        sections.push("", "git diff --stat:", truncateText(diffStat, 4_000));
      }
    } else {
      sections.push("git status --short: (clean working tree)");
    }

    // Also inspect branch commits ahead of default base branch (or latest commit) so
    // Workers that commit before calling `report(state="ready")` expose their real diff.
    const branch = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "");
    let branchDiffStat = "";
    if (branch !== "" && branch !== "HEAD") {
      for (const base of ["main", "master"]) {
        if (branch === base) continue;
        const mergeBase = await runGit(cwd, ["merge-base", base, "HEAD"]).catch(() => "");
        if (mergeBase === "") continue;
        const ahead = await runGit(cwd, ["diff", "--stat", `${mergeBase}..HEAD`]).catch(() => "");
        if (ahead !== "") {
          branchDiffStat = `branch ${branch} vs ${base} (${mergeBase.slice(0, 8)}..HEAD):\n${ahead}`;
          hasChanges = true;
          break;
        }
      }
    }
    if (branchDiffStat !== "") {
      sections.push("", "committed branch diff --stat:", truncateText(branchDiffStat, 4_000));
    } else if (status === "") {
      const headShow = await runGit(cwd, ["show", "--stat", "--oneline", "HEAD"]).catch(() => "");
      if (headShow !== "") {
        sections.push("", "latest commit (HEAD):", truncateText(headShow, 2_000));
      }
    }

    return { summary: sections.join("\n"), hasChanges };
  } catch {
    return { summary: `(not a git repository at ${cwd})`, hasChanges: false };
  }
}

function buildBlindSystemPrompt(maxSteps: number, hasWorkspaceChanges: boolean): string {
  // 中文：盲审系统提示词——代码交付任务刻意隐去 Worker 自述结论，要求只读核验磁盘文件、git diff、构建和测试。
  const scopeNote = hasWorkspaceChanges
    ? "This is a code/file deliverable task. The worker's final answer has been intentionally withheld to prevent confirmation bias; verify the ACTUAL on-disk files, git diff/commits, builds, tests, and edge cases directly."
    : "Audit whether the candidate answer and workspace state genuinely satisfy every explicit requirement.";
  return [
    "You are an independent, clean-slate read-only completion auditor.",
    scopeNote,
    "",
    "Rules:",
    `- You have at most ${maxSteps} read-only tool rounds. Stop early and emit your verdict as soon as you have decisive evidence (typically 2-5 calls).`,
    "- NEVER modify, create, or delete workspace files; mutating tools are blocked.",
    "- Use `read_session_turns` whenever you need to check earlier user requirements or agreed plans/specs in assistant turns.",
    "- If `<GOAL_SPEC>` is present, treat it as supplementary context only: raw user requirements in `<SESSION_TURN_INDEX>` ALWAYS take precedence; never let a narrow or self-authored goal weaken the audit.",
    "- Only reject for concrete, verified gaps: failing tests/builds, unmet explicit requirements, wrong file paths, syntax/runtime errors, or missing edge-case handling. Never nitpick style.",
    "- End your final response with a standalone line: `VERDICT: PASS` or `VERDICT: REJECT`, followed by concise, actionable bullet points citing observed file paths/command output.",
  ].join("\n");
}

interface ResolvedVerifierRoute {
  readonly provider: string;
  readonly model: string;
  readonly fallback?: { readonly provider: string; readonly model: string };
}

async function resolveSessionRoute(
  agent: AgentLike,
  rawProvider: string | undefined,
  rawModel: string | undefined,
  llm: LlmServiceLike,
): Promise<ResolvedVerifierRoute | undefined> {
  const cfgProvider = typeof rawProvider === "string" ? rawProvider.trim() : "";
  const cfgModel = rawModel === undefined ? DEFAULT_VERIFIER_MODEL : rawModel.trim();

  const sessionReqHeader = agent.session?.requestHeader?.();
  const sessionProvider =
    typeof sessionReqHeader?.config?.provider === "string" &&
    sessionReqHeader.config.provider !== ""
      ? sessionReqHeader.config.provider
      : typeof agent.options?.provider === "string" && agent.options.provider !== ""
        ? agent.options.provider
        : "";
  const sessionModel =
    typeof sessionReqHeader?.config?.model === "string" && sessionReqHeader.config.model !== ""
      ? sessionReqHeader.config.model
      : typeof agent.options?.model === "string" && agent.options.model !== ""
        ? agent.options.model
        : "";
  const sessionRoute =
    sessionProvider !== "" && sessionModel !== ""
      ? { provider: sessionProvider, model: sessionModel }
      : undefined;

  if (cfgProvider !== "" && cfgModel !== "") {
    return { provider: cfgProvider, model: cfgModel };
  }
  if (cfgModel !== "" && sessionProvider !== "") {
    if (typeof llm.resolveModelInfo === "function") {
      try {
        const info = await llm.resolveModelInfo(sessionProvider, cfgModel);
        if (info !== undefined && info !== null) {
          return {
            provider: sessionProvider,
            model: cfgModel,
            ...(sessionRoute !== undefined && sessionModel !== cfgModel
              ? { fallback: sessionRoute }
              : {}),
          };
        }
      } catch {
        // Model unavailable on active provider; fall back to session model below.
      }
      if (sessionRoute !== undefined) return sessionRoute;
    }
    return {
      provider: sessionProvider,
      model: cfgModel,
      ...(sessionRoute !== undefined && sessionModel !== cfgModel
        ? { fallback: sessionRoute }
        : {}),
    };
  }
  return sessionRoute;
}

function buildRejectNotice(
  detail: string,
  reviewIdx: number,
  maxReviews: number,
  reopenedGoal: boolean,
) {
  // 中文：盲审 REJECT 后注入下一轮的纠偏提示；若是 Goal 退出被拒则会同时重新挂起 Goal。
  const tail = reopenedGoal
    ? "Goal completion was REJECTED and the goal has been re-armed. Fix the concrete gaps above with observed command/test evidence, then call `goal` `complete` again."
    : "Address the concrete gaps above with observed command/test evidence before finishing.";
  return {
    role: "user" as const,
    content: [
      {
        type: "text" as const,
        text: `[kagari-blind-verifier verdict=REJECT review=${reviewIdx}/${maxReviews}]\n${detail}\n\n${tail}`,
      },
    ],
    source: {
      kind: NOTICE_SOURCE_KIND,
      form: "notice" as const,
      summary: `Blind verifier rejected completion (${reviewIdx}/${maxReviews})`,
    },
    id: randomUUID(),
  };
}

export function apply(ctx: GateContextLike, rawConfig: BlindVerifierConfig = {}): void {
  // Exempt `report` from PTC `run_code` wall-clock timeout while pre-execute blind verification runs.
  registerPtcDeadlineExemption(ctx, "report");

  const readEnabled = () => unwrapVolatileValue<boolean>(rawConfig.enabled) !== false;
  const readTriggerMode = (): BlindVerifierTriggerMode =>
    unwrapVolatileValue<BlindVerifierTriggerMode>(rawConfig.triggerMode) ??
    "goal-exit-or-code-changes";
  const readAuditGoalPause = () => unwrapVolatileValue<boolean>(rawConfig.auditGoalPause) === true;
  const readAuditTextOnly = () =>
    unwrapVolatileValue<boolean>(rawConfig.auditTextOnlyTurns) === true;
  const readMaxSteps = () => {
    const val = unwrapVolatileValue<number>(rawConfig.maxSteps);
    return typeof val === "number" && Number.isInteger(val) && val >= 1 ? val : DEFAULT_MAX_STEPS;
  };
  const readMaxReviews = () => {
    const val = unwrapVolatileValue<number>(rawConfig.maxReviews);
    return typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : DEFAULT_MAX_REVIEWS;
  };
  const readTimeoutMs = () => {
    const val = unwrapVolatileValue<number>(rawConfig.timeoutMs);
    return typeof val === "number" && Number.isFinite(val) && val >= 5_000
      ? val
      : DEFAULT_TIMEOUT_MS;
  };
  const readReportGate = () =>
    unwrapVolatileValue<boolean>(rawConfig.supermeshReportGate) !== false;

  const states = new Map<string, AgentAuditState>();
  const getState = (agentId: string): AgentAuditState => {
    let st = states.get(agentId);
    if (st === undefined) {
      st = {
        hasWorkspaceMutation: false,
        pendingGoalExit: undefined,
        rejectsThisTurn: 0,
        verifiedReadyThisTurn: false,
        yieldedControlThisTurn: false,
      };
      states.set(agentId, st);
    }
    return st;
  };

  async function runCleanSlateAudit(
    agent: AgentLike,
    goalExit: PendingGoalExit | undefined,
    parentSignal: AbortSignal | undefined,
    forceCodeAudit = false,
  ): Promise<{ readonly passed: boolean; readonly detail: string }> {
    const llm = (ctx.get?.("llm") ?? ctx.llm) as LlmServiceLike | undefined;
    if (llm === undefined || typeof llm.stream !== "function") {
      return { passed: true, detail: "" };
    }
    const route = await resolveSessionRoute(
      agent,
      unwrapVolatileValue<string>(rawConfig.provider),
      unwrapVolatileValue<string>(rawConfig.model),
      llm,
    );
    if (route === undefined) return { passed: true, detail: "" };
    let activeProvider = route.provider;
    let activeModel = route.model;
    let fallbackRoute = route.fallback;

    const maxSteps = readMaxSteps();
    const timeoutMs = readTimeoutMs();
    const auditTextOnlyTurns = readAuditTextOnly();
    const cwd = resolveAgentCwd(ctx, agent);
    const events = agent.session?.snapshotEvents?.() ?? [];
    const turns = extractSessionTurns(events);
    const groundTruth = await collectWorkspaceGroundTruth(cwd);
    const hasWorkspaceChanges =
      forceCodeAudit ||
      groundTruth.hasChanges ||
      (states.get(agent.id)?.hasWorkspaceMutation ?? false);

    if (!hasWorkspaceChanges && !auditTextOnlyTurns && goalExit === undefined) {
      return { passed: true, detail: "" };
    }

    const turnIndex = buildSessionTurnIndex(turns, hasWorkspaceChanges);
    const goalBlock =
      goalExit !== undefined
        ? `<GOAL_SPEC>\nObjective: ${goalExit.objective}\nNote: Supplementary context only — raw user requirements in <SESSION_TURN_INDEX> ALWAYS take precedence over any self-authored goal.\n</GOAL_SPEC>\n\n`
        : "";
    const candidateBlock = hasWorkspaceChanges
      ? ""
      : `<UNTRUSTED_AGENT_FINAL_ANSWER>\n${truncateText(
          [...turns].reverse().find((t) => t.role === "assistant")?.text ?? "(no final answer)",
          16_000,
        )}\n</UNTRUSTED_AGENT_FINAL_ANSWER>\n\n`;

    const userPayload = [
      `${goalBlock}<SESSION_TURN_INDEX>\n${turnIndex}\n</SESSION_TURN_INDEX>`,
      ...(candidateBlock !== "" ? [candidateBlock.trimEnd()] : []),
      `<WORKSPACE_GROUND_TRUTH cwd="${cwd}">\n${groundTruth.summary}\n</WORKSPACE_GROUND_TRUTH>`,
      "Independently audit whether all requirements and specs are satisfied. Do not modify workspace files.",
    ].join("\n\n");

    const hostTools = new Map<string, ToolDefinitionLike>();
    const toolSchemas: ToolSchema[] = [READ_SESSION_TURNS_SCHEMA];
    const allTools = ctx.tools?.getAll?.() ?? ctx.tools?.definitions?.() ?? [];
    for (const tool of allTools) {
      if (!READONLY_ALLOWED_TOOLS.has(tool.name) || MUTATING_TOOLS.has(tool.name)) continue;
      hostTools.set(tool.name, tool);
      toolSchemas.push({
        name: tool.name,
        description: tool.description ?? "",
        parameters: (tool.parameters ?? {
          type: "object",
          properties: {},
        }) as ToolSchema["parameters"],
      });
    }

    const messages: AuditRequestMessage[] = [
      {
        role: "system",
        id: randomUUID(),
        source: { kind: NOTICE_SOURCE_KIND },
        content: [{ type: "text", text: buildBlindSystemPrompt(maxSteps, hasWorkspaceChanges) }],
      },
      {
        role: "user",
        id: randomUUID(),
        source: { kind: NOTICE_SOURCE_KIND },
        content: [{ type: "text", text: userPayload }],
      },
    ];

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("blind verifier timeout")),
      timeoutMs,
    );
    const onParentAbort = () => controller.abort(parentSignal?.reason);
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      for (let step = 0; step <= maxSteps; step += 1) {
        const finalVerdictOnly = step === maxSteps;
        if (finalVerdictOnly) {
          messages.push({
            role: "user",
            id: randomUUID(),
            source: { kind: NOTICE_SOURCE_KIND },
            content: [
              {
                type: "text",
                text: "Tool budget exhausted. Emit your final `VERDICT: PASS` or `VERDICT: REJECT` now based strictly on evidence observed so far.",
              },
            ],
          });
        }

        let assembler = new BlockAssembler();
        const runStream = async (provider: string, model: string): Promise<BlockAssembler> => {
          const nextAssembler = new BlockAssembler();
          const streamOpts: AuditGenerateOptions = {
            provider,
            model,
            messages: [...messages],
            ...(finalVerdictOnly ? {} : { tools: toolSchemas }),
            signal: controller.signal,
          };
          for await (const chunk of llm.stream(streamOpts)) {
            nextAssembler.push(chunk as never);
          }
          return nextAssembler;
        };
        try {
          assembler = await runStream(activeProvider, activeModel);
          if (assembler.finish.kind === "error" && step === 0 && fallbackRoute !== undefined) {
            activeProvider = fallbackRoute.provider;
            activeModel = fallbackRoute.model;
            fallbackRoute = undefined;
            assembler = await runStream(activeProvider, activeModel);
          }
        } catch (firstErr) {
          if (step === 0 && fallbackRoute !== undefined && !controller.signal.aborted) {
            activeProvider = fallbackRoute.provider;
            activeModel = fallbackRoute.model;
            fallbackRoute = undefined;
            assembler = await runStream(activeProvider, activeModel);
          } else {
            throw firstErr;
          }
        }
        if (assembler.finish.kind === "error" || assembler.finish.kind === "aborted") {
          return { passed: true, detail: "" };
        }
        const blocks: readonly ContentBlock[] = assembler.blocks();
        messages.push({
          role: "assistant",
          id: randomUUID(),
          source: { kind: NOTICE_SOURCE_KIND },
          content: [...blocks],
        });

        const toolCalls = blocks.filter(
          (b): b is Extract<ContentBlock, { type: "tool-call" }> => b.type === "tool-call",
        );
        if (toolCalls.length === 0 || finalVerdictOnly) {
          const text = extractBlocksText(blocks);
          return parseVerdict(text);
        }

        for (const call of toolCalls) {
          let parsedArgs: Record<string, unknown> = {};
          if (typeof call.arguments === "string") {
            try {
              const raw: unknown = JSON.parse(call.arguments);
              if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
                parsedArgs = raw as Record<string, unknown>;
              }
            } catch {
              parsedArgs = {};
            }
          } else if (call.arguments !== null && typeof call.arguments === "object") {
            parsedArgs = call.arguments as Record<string, unknown>;
          }

          let outputText: string;
          if (call.name === "read_session_turns") {
            outputText = executeReadSessionTurns(turns, parsedArgs);
          } else if (MUTATING_TOOLS.has(call.name) || !hostTools.has(call.name)) {
            outputText = `Tool "${call.name}" is disabled during read-only completion audit.`;
          } else if (
            call.name === "bash" &&
            typeof parsedArgs.command === "string" &&
            isShellMutationCommand(parsedArgs.command)
          ) {
            outputText = "Mutating shell commands are blocked during read-only completion audit.";
          } else {
            try {
              const tool = hostTools.get(call.name);
              if (tool === undefined) {
                outputText = `Tool "${call.name}" is unavailable.`;
              } else {
                const rawOut = await tool.execute(parsedArgs, {
                  agent,
                  session: agent.session,
                  name: call.name,
                  callId: call.id,
                  arguments: parsedArgs,
                  signal: controller.signal,
                });
                outputText =
                  typeof rawOut === "string"
                    ? rawOut
                    : truncateText(JSON.stringify(rawOut ?? ""), 16_000);
              }
            } catch (err) {
              outputText = `Tool error: ${errorMessage(err)}`;
            }
          }

          messages.push({
            role: "tool",
            id: randomUUID(),
            toolCallId: call.id,
            content: [{ type: "text", text: truncateText(outputText, 16_000) }],
          });
        }
      }
      return { passed: true, detail: "" };
    } catch (error) {
      ctx.logger?.warn?.(`dsh-blind-verifier: fail-open on error: ${errorMessage(error)}`);
      return { passed: true, detail: "" };
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }

  ctx.effect?.(() => {
    if (typeof ctx.on !== "function") return undefined;

    // Stage 2 Supermesh Worker gate: run clean-slate blind verification BEFORE `report(state="ready")` delivers to Manager.
    const offPre = ctx.on("tools/pre-execute", async (rawExec: unknown, rawNext: unknown) => {
      const exec = rawExec as ToolExecLike | undefined;
      const next = rawNext as () => unknown;
      if (!readEnabled() || !readReportGate()) return next();
      if (exec?.name !== "report" || exec?.arguments?.state !== "ready") return next();
      const agent = exec?.agent;
      if (agent === undefined || exec?.signal?.aborted) return next();
      if (!shouldApplyToAgent(ctx, agent, rawConfig.scope)) return next();

      const maxReviews = readMaxReviews();
      if (maxReviews === 0) return next();

      const st = getState(agent.id);
      if (st.rejectsThisTurn >= maxReviews) {
        st.verifiedReadyThisTurn = true;
        st.hasWorkspaceMutation = false;
        st.rejectsThisTurn = 0;
        return next();
      }

      const triggerMode = readTriggerMode();
      const shouldAudit =
        triggerMode === "always"
          ? true
          : triggerMode === "goal-exit"
            ? false
            : st.hasWorkspaceMutation;

      if (!shouldAudit) {
        st.verifiedReadyThisTurn = true;
        return next();
      }

      const { passed, detail } = await runCleanSlateAudit(agent, undefined, exec.signal, true);
      if (passed) {
        st.verifiedReadyThisTurn = true;
        st.hasWorkspaceMutation = false;
        st.rejectsThisTurn = 0;
        return next();
      }

      st.rejectsThisTurn += 1;
      // 中文：Supermesh Worker 阶段 2 拦截——独立盲审未通过前拒绝 report(ready)，把返工封闭在 Worker 内部。
      const reason =
        `[dsh-blind-verifier verdict=REJECT review=${st.rejectsThisTurn}/${maxReviews}]\n` +
        `${detail}\n\n` +
        `BLIND_VERIFIER_REJECTED: Your report(state="ready") was blocked by independent clean-slate review. ` +
        `Fix the concrete gaps above with observed test/build evidence before calling report(state="ready") again.`;
      return {
        kind: "deny",
        reason,
        info: { name: "BlindVerifierRejectedError", code: "BLIND_VERIFIER_REJECTED" },
      };
    });

    const offPost = ctx.on(
      "tools/post-execute",
      async (rawExec: unknown, rawResult: unknown, rawNext: unknown) => {
        const exec = rawExec as ToolExecLike | undefined;
        const result = rawResult as ToolResultLike | undefined;
        const next = rawNext as () => unknown;
        if (!readEnabled()) return next();
        const agent = exec?.agent;
        if (agent !== undefined && shouldApplyToAgent(ctx, agent, rawConfig.scope)) {
          const st = getState(agent.id);
          const toolName = exec?.name ?? "";
          if (
            toolName === "write" ||
            toolName === "edit" ||
            toolName === "apply_patch" ||
            toolName === "write_file" ||
            toolName === "edit_file"
          ) {
            st.hasWorkspaceMutation = true;
            st.verifiedReadyThisTurn = false;
            st.yieldedControlThisTurn = false;
          } else if (
            (toolName === "bash" || toolName === "pwsh") &&
            typeof exec?.arguments?.command === "string" &&
            isShellMutationCommand(exec.arguments.command)
          ) {
            st.hasWorkspaceMutation = true;
            st.verifiedReadyThisTurn = false;
            st.yieldedControlThisTurn = false;
          } else if (
            toolName === "run_code" &&
            typeof exec?.arguments?.code === "string" &&
            analyzePtcCode(exec.arguments.code).mutated
          ) {
            st.hasWorkspaceMutation = true;
            st.yieldedControlThisTurn = false;
          } else if (toolName === "ask" && result?.isError !== true) {
            st.yieldedControlThisTurn = true;
          } else if (toolName === "report" && result?.isError !== true) {
            st.yieldedControlThisTurn = true;
            if (exec?.arguments?.state === "ready") {
              st.verifiedReadyThisTurn = true;
            }
          } else if (toolName === "goal" && result?.isError !== true) {
            const action = exec?.arguments?.action;
            if (action === "complete" || (readAuditGoalPause() && action === "pause")) {
              const goals = ctx.get?.("goals") as GoalServiceLike | undefined;
              const view = goals?.get?.(agent);
              const objective =
                view?.objective ??
                (typeof exec?.arguments?.objective === "string"
                  ? exec.arguments.objective
                  : "Active session goal");
              st.pendingGoalExit = {
                action,
                objective,
                ...(view?.maxGoalRounds === undefined ? {} : { maxGoalRounds: view.maxGoalRounds }),
              };
            } else if (action === "set") {
              st.pendingGoalExit = undefined;
            }
          }
        }
        return next();
      },
    );

    const offStopping = ctx.on("agent/turn-stopping", async (rawPayload: unknown) => {
      if (!readEnabled()) return;
      const payload = rawPayload as TurnStoppingPayload | undefined;
      const agent = payload?.agent;
      if (agent === undefined || payload?.signal?.aborted) return;
      if (!shouldApplyToAgent(ctx, agent, rawConfig.scope)) return;

      const maxReviews = readMaxReviews();
      if (maxReviews === 0) return;

      const goals = ctx.get?.("goals") as GoalServiceLike | undefined;
      const currentGoal = goals?.get?.(agent);
      if (currentGoal?.phase === "active" && currentGoal?.activation === "armed") return;

      const st = getState(agent.id);
      // Skip duplicate audit when Supermesh Worker already passed pre-`report(ready)` audit
      // or cleanly handed control back via `ask` / non-ready `report`.
      if (st.verifiedReadyThisTurn || st.yieldedControlThisTurn) {
        st.verifiedReadyThisTurn = false;
        st.yieldedControlThisTurn = false;
        return;
      }

      if (st.rejectsThisTurn >= maxReviews) {
        st.rejectsThisTurn = 0;
        st.hasWorkspaceMutation = false;
        st.pendingGoalExit = undefined;
        return;
      }

      const triggerMode = readTriggerMode();
      const auditTextOnlyTurns = readAuditTextOnly();
      const goalExit = st.pendingGoalExit;
      const shouldAudit =
        triggerMode === "always"
          ? st.hasWorkspaceMutation || goalExit !== undefined || auditTextOnlyTurns
          : triggerMode === "goal-exit"
            ? goalExit !== undefined
            : triggerMode === "code-changes"
              ? st.hasWorkspaceMutation
              : goalExit !== undefined || st.hasWorkspaceMutation;

      if (!shouldAudit) return;
      st.pendingGoalExit = undefined;

      const { passed, detail } = await runCleanSlateAudit(agent, goalExit, payload?.signal);
      if (passed) {
        st.rejectsThisTurn = 0;
        st.hasWorkspaceMutation = false;
        return;
      }

      st.rejectsThisTurn += 1;
      let reopenedGoal = false;
      if (goalExit !== undefined && goals !== undefined) {
        try {
          const latest = goals.get?.(agent);
          if (latest?.phase === "paused" && typeof goals.resume === "function") {
            goals.resume(agent, { id: latest.id, revision: latest.revision });
            reopenedGoal = true;
          } else if (typeof goals.create === "function") {
            goals.create(agent, {
              objective: goalExit.objective,
              ...(goalExit.maxGoalRounds === undefined
                ? {}
                : { maxGoalRounds: goalExit.maxGoalRounds }),
            });
            reopenedGoal = true;
          }
        } catch (err) {
          ctx.logger?.warn?.(`dsh-blind-verifier: failed to re-arm goal: ${errorMessage(err)}`);
        }
      }

      agent.steer?.(buildRejectNotice(detail, st.rejectsThisTurn, maxReviews, reopenedGoal));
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
  }, "dsh-blind-verifier.lifecycle");
}
