/**
 * `kagari-thrash-guard` — advisory near-repeat & failure-streak loop brake.
 *
 * 中文说明：互补 DSH 原生 `repeat-tool-reminder`（仅抓参数一字不差的重复）：
 * 按 `WeakMap<Agent, ThrashState>` 追踪四类近重复空转，纯提醒不拦截、不改写原始 `tool/result`，
 * 通过 `tools/post-execute` 的 `additionalContexts` 注入简短诊断刹车：
 * 1. 同文件连续改坏（同一文件连续 edit/apply_patch 且穿插命令持续非零退出）；
 * 2. 同命令家族连续失败（如 `pnpm test` / `cargo check` 连续非零退出且错误签名重复）；
 * 3. 连续工具报错（连续 `isError: true` 无进展）；
 * 4. 连续非阻塞轮询（反复无 `wait`/`match` 调用 `job_output`、`job_list` 或反复 `list_agents` 检查运行中子代理）。
 * 用户新消息（`agent/pre-step`）、一次成功的验证命令或任何实质性推进工具立即清零对应计数。
 */

import { editedPathsOf } from "../lib/code-files.ts";
import {
  attachJitContexts,
  type JitNoticeSpec,
  type PostExecuteDecisionWithContexts,
} from "../lib/jit-context.ts";
import { commandFamilyOf, isReadOnlyBashCommand } from "../lib/shell-lex.ts";
import { isWorkerTier, resolvePromptTier } from "../lib/tier.ts";
import type {
  AgentLike,
  Disposer,
  KagariContext,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";

export interface ThrashGuardConfig {
  readonly editFailStreak?: number;
  readonly cmdFailStreak?: number;
  readonly toolErrorStreak?: number;
  readonly pollStreak?: number;
  /** Role suggested for strong-model escalation on sustained thrash (default `"consult"`; `""` disables). */
  readonly escalationRole?: string;
  /** Optional deployment-configured model hint for escalation (never hardcoded in the public preset). */
  readonly escalationModel?: string;
  /** Number of failure thrash alerts (cmd/edit/tool-error) before suggesting escalation (default `2`). */
  readonly escalationAfterAlerts?: number;
}

interface ThrashState {
  editsSincePass: Map<string, number>;
  remindedFiles: Set<string>;
  cmdFamily: string;
  cmdFailCount: number;
  cmdLastSig: string;
  toolErrorCount: number;
  pollCounts: Map<string, number>;
  failureAlerts: number;
  escalated: boolean;
}

interface PollClassification {
  readonly key: string;
  readonly kind: "job" | "agent";
  readonly label: string;
}

interface PreStepEventLike {
  readonly agent?: AgentLike;
  readonly messages?: readonly { readonly source?: { readonly kind?: string } }[];
}

interface PostExecuteDecisionLike {
  readonly kind?: string;
  readonly additionalContexts?: readonly unknown[];
  readonly [key: string]: unknown;
}

export interface ThrashGuardContext extends KagariContext {
  on(event: string, listener: (...args: any[]) => unknown): Disposer;
  effect(run: () => Disposer | void, label?: string): Disposer;
}

export const name = "kagari-thrash-guard";

export const inject = ["tools"];

const DEFAULT_THRESHOLD = 4;
const DEFAULT_ESCALATION_ROLE = "consult";
const DEFAULT_ESCALATION_AFTER_ALERTS = 2;

/**
 * Normalize an error text snippet by stripping volatile line numbers, timestamps, and hex addresses.
 */
function normalizeErrorSignature(text: string): string {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const sample = [...lines.slice(0, 2), ...lines.slice(-2)].join(" | ");
  return sample
    .replace(/\b0x[0-9a-f]+\b/giu, "<hex>")
    .replace(/\b\d+(?:\.\d+)?(?:ms|s|m)\b/giu, "<dur>")
    .replace(/:\d+:\d+/gu, ":<loc>")
    .replace(/\b\d{4,}\b/gu, "<num>")
    .slice(0, 200);
}

/**
 * Extract plain text from a `ToolExecutionResult.content` array.
 */
function resultText(result: ToolResultLike | undefined): string {
  if (!Array.isArray(result?.content)) return "";
  return result.content
    .filter(
      (block) => block !== undefined && block.type === "text" && typeof block.text === "string",
    )
    .map((block) => block.text ?? "")
    .join("\n");
}

/**
 * Whether a `bash` / `pwsh` result indicates a non-zero exit failure.
 */
function isFailedBash(result: ToolResultLike | undefined): boolean {
  if (result?.isError === true) return true;
  const val = result?.value;
  if (val !== null && val !== undefined && typeof val === "object") {
    const record = val as { exitCode?: unknown; timedOut?: unknown };
    if (typeof record.exitCode === "number" && record.exitCode !== 0) return true;
    if (record.timedOut === true) return true;
  }
  return false;
}

/**
 * Whether a `bash` / `pwsh` call actually ran and exited cleanly.
 * Background launches, promoted commands, and admission-held commands have not
 * produced a passing exit status and must never clear failure or edit streaks.
 */
function isSucceededBash(result: ToolResultLike | undefined): boolean {
  if (result?.isError === true) return false;
  const val = result?.value;
  if (val === null || val === undefined || typeof val !== "object") return false;
  const record = val as {
    readonly kind?: unknown;
    readonly exitCode?: unknown;
    readonly timedOut?: unknown;
    readonly aborted?: unknown;
  };
  if (record.kind === "background" || record.kind === "promoted" || record.kind === "held") {
    return false;
  }
  if (record.timedOut === true || record.aborted === true) return false;
  if (typeof record.exitCode === "number") return record.exitCode === 0;
  return record.kind === "foreground";
}

export function apply(ctx: ThrashGuardContext, config: ThrashGuardConfig = {}): void {
  const editFailThreshold =
    typeof config.editFailStreak === "number" && config.editFailStreak >= 2
      ? Math.floor(config.editFailStreak)
      : DEFAULT_THRESHOLD;
  const cmdFailThreshold =
    typeof config.cmdFailStreak === "number" && config.cmdFailStreak >= 2
      ? Math.floor(config.cmdFailStreak)
      : DEFAULT_THRESHOLD;
  const toolErrorThreshold =
    typeof config.toolErrorStreak === "number" && config.toolErrorStreak >= 2
      ? Math.floor(config.toolErrorStreak)
      : DEFAULT_THRESHOLD;
  const pollThreshold =
    typeof config.pollStreak === "number" && config.pollStreak >= 2
      ? Math.floor(config.pollStreak)
      : DEFAULT_THRESHOLD;
  const escalationRole =
    typeof config.escalationRole === "string"
      ? config.escalationRole.trim()
      : DEFAULT_ESCALATION_ROLE;
  const escalationModel =
    typeof config.escalationModel === "string" && config.escalationModel.trim() !== ""
      ? config.escalationModel.trim()
      : undefined;
  const escalationAfterAlerts =
    typeof config.escalationAfterAlerts === "number" && config.escalationAfterAlerts >= 1
      ? Math.floor(config.escalationAfterAlerts)
      : DEFAULT_ESCALATION_AFTER_ALERTS;

  const states = new WeakMap<object, ThrashState>();

  function stateOf(agent: object): ThrashState {
    let s = states.get(agent);
    if (s === undefined) {
      s = {
        editsSincePass: new Map(),
        remindedFiles: new Set(),
        cmdFamily: "",
        cmdFailCount: 0,
        cmdLastSig: "",
        toolErrorCount: 0,
        pollCounts: new Map(),
        failureAlerts: 0,
        escalated: false,
      };
      states.set(agent, s);
    }
    return s;
  }

  /**
   * Classify a non-error tool call as a non-blocking status poll (`kind` + `key`),
   * or `undefined` if it is substantive/blocking work that resets poll streaks.
   */
  function classifyPoll(
    exec: ToolExecLike,
    result: ToolResultLike | undefined,
  ): PollClassification | undefined {
    if (result?.isError === true) return undefined;
    if (exec.name === "job_output") {
      const blocking =
        exec.arguments?.wait === true ||
        (typeof exec.arguments?.match === "string" && exec.arguments.match !== "");
      if (blocking) return undefined;
      const value = result?.value as { job?: { id?: unknown; status?: unknown } } | undefined;
      const status = value?.job?.status;
      if (status !== "running" && status !== "stopping") return undefined;
      const jobId =
        typeof exec.arguments?.job_id === "string" && exec.arguments.job_id !== ""
          ? exec.arguments.job_id
          : typeof value?.job?.id === "string"
            ? value.job.id
            : "job";
      return { key: `job_output:${jobId}`, kind: "job", label: `job_output(${jobId})` };
    }
    if (exec.name === "job_list") {
      const val = result?.value;
      const rows = Array.isArray(val)
        ? val
        : val !== null &&
            typeof val === "object" &&
            Array.isArray((val as { readonly jobs?: unknown }).jobs)
          ? (val as { readonly jobs: readonly unknown[] }).jobs
          : [];
      const hasLive = rows.some((row: unknown) => {
        if (row === null || typeof row !== "object") return false;
        const status = (row as { status?: unknown }).status;
        return status === "running" || status === "stopping";
      });
      if (!hasLive) return undefined;
      return { key: "job_list", kind: "job", label: "job_list" };
    }
    if (exec.name === "list_agents") {
      const target = typeof exec.arguments?.agent === "string" ? exec.arguments.agent.trim() : "";
      if (target !== "") {
        const value = result?.value as { status?: unknown; id?: unknown } | undefined;
        if (value?.status !== "running") return undefined;
        const id = typeof value.id === "string" ? value.id : target;
        return { key: `list_agents:${id}`, kind: "agent", label: `list_agents(${target})` };
      }
      const rows = Array.isArray(result?.value) ? result.value : [];
      const hasRunning = rows.some(
        (row: unknown) =>
          row !== null &&
          typeof row === "object" &&
          (row as { status?: unknown }).status === "running",
      );
      if (!hasRunning) return undefined;
      return { key: "list_agents:roster", kind: "agent", label: "list_agents" };
    }
    return undefined;
  }

  function shouldRemind(count: number, threshold: number): boolean {
    return count === threshold || count === threshold * 2;
  }

  // Clear streaks whenever the user submits a new prompt.
  ctx.effect(
    () =>
      ctx.on("agent/pre-step", (event: PreStepEventLike | undefined, next: () => unknown) => {
        if (event?.agent !== undefined) {
          // Reset only when a real human user message enters the step.
          const hasUser = Array.isArray(event.messages)
            ? event.messages.some((message) => message?.source?.kind === "user")
            : false;
          if (hasUser) states.delete(event.agent);
        }
        return next();
      }),
    "kagari-thrash-guard.pre-step",
  );

  ctx.effect(
    () =>
      ctx.on(
        "tools/post-execute",
        async (
          exec: ToolExecLike,
          result: ToolResultLike | undefined,
          next: () => Promise<PostExecuteDecisionLike>,
        ) => {
          const decision = await next();
          const agent = exec?.agent;
          if (agent === undefined || agent === null || typeof agent !== "object") return decision;

          const state = stateOf(agent);
          const reminders: string[] = [];
          let failureAlertFired = false;

          // 1. Track consecutive tool-level errors across any tool.
          if (result?.isError === true) {
            state.toolErrorCount += 1;
            if (shouldRemind(state.toolErrorCount, toolErrorThreshold)) {
              failureAlertFired = true;
              reminders.push(
                `[thrash-guard] ${state.toolErrorCount} consecutive tool errors (latest: \`${exec.name ?? ""}\`). Stop retrying the same shape — re-read the exact error, inspect the target file/schema, or change approach without shrinking the goal.`,
              );
            }
          } else {
            state.toolErrorCount = 0;
          }

          // 2. Track file edits since the last passing verification command.
          const edited = editedPathsOf(exec.name, exec.arguments);
          if (edited.length > 0 && result?.isError !== true) {
            for (const path of edited) {
              state.editsSincePass.set(path, (state.editsSincePass.get(path) ?? 0) + 1);
            }
          }

          // 3. Track command-family failure streaks & edit-fail thrashing on bash/pwsh.
          if (exec.name === "bash" || exec.name === "pwsh") {
            const failed = isFailedBash(result);
            const language = exec.arguments?.language;
            const family =
              typeof exec.arguments?.command === "string"
                ? (commandFamilyOf(exec.arguments.command) ?? exec.name)
                : typeof language === "string" && language !== ""
                  ? `${exec.name}:${language}`
                  : exec.name;

            if (failed) {
              const sig = normalizeErrorSignature(resultText(result));
              if (state.cmdFamily === family) {
                state.cmdFailCount += 1;
              } else {
                state.cmdFamily = family;
                state.cmdFailCount = 1;
              }
              const repeatedSig = sig !== "" && sig === state.cmdLastSig;
              state.cmdLastSig = sig;

              if (shouldRemind(state.cmdFailCount, cmdFailThreshold)) {
                failureAlertFired = true;
                reminders.push(
                  `[thrash-guard] \`${family}\` failed ${state.cmdFailCount} times in a row${repeatedSig ? " with a similar error" : ""}. Failure is expected in exploratory work and your time/token budget is open-ended — step back, test a new root hypothesis from primary evidence, or consult, never trade the goal for an easier substitute; stop and ask your superior only on a clear divergence or external blocker.`,
                );
              }

              // Check if any single file has been edited >= editFailThreshold times without a passing check.
              for (const [filePath, count] of state.editsSincePass) {
                if (count >= editFailThreshold && !state.remindedFiles.has(filePath)) {
                  state.remindedFiles.add(filePath);
                  failureAlertFired = true;
                  reminders.push(
                    `[thrash-guard] \`${filePath}\` has been edited ${count} times without a passing check. Avoid blind incremental tweaks — re-read the whole failing section and its contract before the next edit; pivot your approach rather than relaxing acceptance or shrinking scope.`,
                  );
                }
              }
            } else if (isSucceededBash(result)) {
              // Pure read-only inspection commands (`git status`, `git diff`, `ls`, `cat`, ...)
              // should not clear an active edit-fail or test-fail streak unless they match the
              // exact failing command family itself.
              const isReadOnlyInspection =
                typeof exec.arguments?.command === "string" &&
                isReadOnlyBashCommand(exec.arguments.command);
              if (!isReadOnlyInspection || (state.cmdFamily !== "" && family === state.cmdFamily)) {
                state.cmdFamily = "";
                state.cmdFailCount = 0;
                state.cmdLastSig = "";
                state.editsSincePass.clear();
                state.remindedFiles.clear();
                state.failureAlerts = 0;
                state.escalated = false;
              }
            }
          }

          // 4. Track consecutive non-blocking status polling loops (`job_output` without
          // wait/match on a live job, `job_list`, or `list_agents` on live children).
          const poll = classifyPoll(exec, result);
          if (poll !== undefined) {
            const nextCount = (state.pollCounts.get(poll.key) ?? 0) + 1;
            state.pollCounts.set(poll.key, nextCount);
            if (shouldRemind(nextCount, pollThreshold)) {
              const guidance =
                poll.kind === "job"
                  ? "call `job_output({ job_id, wait: true })` or `job_output({ job_id, match })`, work on an independent step, or end the turn so the completion notice wakes you"
                  : "call `wait_agent` to block event-driven, work on an independent step, or end the turn so the settlement notice wakes you";
              reminders.push(
                `[thrash-guard] Polled \`${poll.label}\` ${nextCount} times in a row without waiting or advancing other work. Stop busy-polling — ${guidance}.`,
              );
            }
          } else {
            state.pollCounts.clear();
          }

          // 5. Adaptive escalation hint after sustained failure alerts (L0/L1 -> consult subagent;
          // L2 -> upward QUESTION:/CONFLICT: via send_message). Fires at most once per failure cycle.
          if (failureAlertFired) {
            state.failureAlerts += 1;
            if (
              escalationRole !== "" &&
              !state.escalated &&
              state.failureAlerts >= escalationAfterAlerts
            ) {
              state.escalated = true;
              const tier = resolvePromptTier({ agent });
              const contextBits: string[] = [];
              if (state.cmdFamily !== "")
                contextBits.push(`failing command: \`${state.cmdFamily}\``);
              if (state.editsSincePass.size > 0) {
                const files = [...state.editsSincePass.keys()].slice(0, 4).join(", ");
                contextBits.push(`edited files: ${files}`);
              }
              const summary = contextBits.length > 0 ? ` (${contextBits.join("; ")})` : "";
              if (isWorkerTier(tier)) {
                // 中文：L2 叶子执行者不能自行派发子代理，引导其带复现与证据向上汇报。
                reminders.push(
                  `[thrash-guard] Sustained failure streak${summary}. Escalate upward via \`send_message\` with \`QUESTION:\` or \`CONFLICT:\` carrying the exact repro command, error output, and candidate hypotheses instead of iterating blindly.`,
                );
              } else {
                const modelArg =
                  escalationModel === undefined
                    ? ""
                    : `, model: ${JSON.stringify(escalationModel)}`;
                // 中文：L0/L1 持续卡壳时给出具体的会诊派发指令（遵循防失真移交边界：传复现命令、文件路径与原始报错）。
                reminders.push(
                  `[thrash-guard] Sustained failure streak${summary}. Consider escalating via \`subagent({ role: ${JSON.stringify(escalationRole)}${modelArg}, prompt: "..." })\` with the repro command, target file paths, and raw error output (anti-lossy handoff) for an independent root-cause read.`,
                );
              }
            }
          }

          if (reminders.length === 0) return decision;

          const notices: JitNoticeSpec[] = reminders.map((text) => ({
            source: "kagari-thrash-guard",
            text,
            summary: "thrash brake",
          }));
          return attachJitContexts(decision as PostExecuteDecisionWithContexts, notices);
        },
      ),
    "kagari-thrash-guard.post-execute",
  );
}
