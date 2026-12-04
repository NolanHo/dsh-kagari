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

import { commandFamilyOf, isReadOnlyBashCommand } from "../lib/shell-lex.js";

export const name = "kagari-thrash-guard";

export const inject = ["tools"];

const DEFAULT_THRESHOLD = 4;

/**
 * Normalize an error text snippet by stripping volatile line numbers, timestamps, and hex addresses.
 * @param {string} text
 * @returns {string}
 */
function normalizeErrorSignature(text) {
  const lines = text
    .split(/\r?\n/u)
    .map((l) => l.trim())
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
 * @param {any} result
 * @returns {string}
 */
function resultText(result) {
  if (!Array.isArray(result?.content)) return "";
  return result.content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

/**
 * Extract the target file path(s) modified by `edit`, `write`, or `apply_patch`.
 * @param {string} toolName
 * @param {any} args
 * @returns {string[]}
 */
function editedPathsOf(toolName, args) {
  if (toolName === "edit" || toolName === "write") {
    const p = args?.path ?? args?.file_path ?? args?.filePath;
    return typeof p === "string" && p.trim() !== "" ? [p.trim()] : [];
  }
  if (toolName === "apply_patch") {
    const raw = args?.patch ?? args?.input;
    if (typeof raw !== "string") return [];
    const paths = [];
    for (const line of raw.split(/\r?\n/u)) {
      const m = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/u.exec(line.trim());
      if (m !== null) paths.push(m[1].trim());
    }
    return paths;
  }
  return [];
}

/**
 * Whether a `bash` / `pwsh` result indicates a non-zero exit failure.
 * @param {any} result
 * @returns {boolean}
 */
function isFailedBash(result) {
  if (result?.isError === true) return true;
  const val = result?.value;
  if (val && typeof val === "object") {
    if (typeof val.exitCode === "number" && val.exitCode !== 0) return true;
    if (val.timedOut === true) return true;
  }
  return false;
}

/**
 * @param {Record<string, any>} ctx
 * @param {Record<string, any>} [config]
 */
export function apply(ctx, config = {}) {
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

  /** @type {WeakMap<object, any>} */
  const states = new WeakMap();

  function stateOf(agent) {
    let s = states.get(agent);
    if (s === undefined) {
      s = {
        /** @type {Map<string, number>} file -> edits since last passing command */
        editsSincePass: new Map(),
        /** @type {Set<string>} files already reminded in this fail streak */
        remindedFiles: new Set(),
        cmdFamily: "",
        cmdFailCount: 0,
        cmdLastSig: "",
        toolErrorCount: 0,
        /** @type {Map<string, number>} poll target -> consecutive non-blocking polls */
        pollCounts: new Map(),
      };
      states.set(agent, s);
    }
    return s;
  }

  /**
   * Classify a non-error tool call as a non-blocking status poll (`kind` + `key`),
   * or `undefined` if it is substantive/blocking work that resets poll streaks.
   * @param {any} exec
   * @param {any} result
   * @returns {{ key: string, kind: "job" | "agent", label: string } | undefined}
   */
  function classifyPoll(exec, result) {
    if (result?.isError === true) return undefined;
    if (exec.name === "job_output") {
      const blocking =
        exec.arguments?.wait === true ||
        (typeof exec.arguments?.match === "string" && exec.arguments.match !== "");
      if (blocking) return undefined;
      const status = result?.value?.job?.status;
      if (status !== "running" && status !== "stopping") return undefined;
      const jobId =
        typeof exec.arguments?.job_id === "string" && exec.arguments.job_id !== ""
          ? exec.arguments.job_id
          : (result?.value?.job?.id ?? "job");
      return { key: `job_output:${jobId}`, kind: "job", label: `job_output(${jobId})` };
    }
    if (exec.name === "job_list") {
      const rows = Array.isArray(result?.value) ? result.value : [];
      const hasLive = rows.some((row) => row?.status === "running" || row?.status === "stopping");
      if (!hasLive) return undefined;
      return { key: "job_list", kind: "job", label: "job_list" };
    }
    if (exec.name === "list_agents") {
      const target = typeof exec.arguments?.agent === "string" ? exec.arguments.agent.trim() : "";
      if (target !== "") {
        if (result?.value?.status !== "running") return undefined;
        const id = typeof result?.value?.id === "string" ? result.value.id : target;
        return { key: `list_agents:${id}`, kind: "agent", label: `list_agents(${target})` };
      }
      const rows = Array.isArray(result?.value) ? result.value : [];
      if (!rows.some((row) => row?.status === "running")) return undefined;
      return { key: "list_agents:roster", kind: "agent", label: "list_agents" };
    }
    return undefined;
  }

  function shouldRemind(count, threshold) {
    return count === threshold || count === threshold * 2;
  }

  // Clear streaks whenever the user submits a new prompt.
  ctx.effect(
    () =>
      ctx.on("agent/pre-step", (event, next) => {
        if (event?.agent !== undefined) {
          // Reset only when a real human user message enters the step.
          const hasUser = Array.isArray(event.messages)
            ? event.messages.some((m) => m?.source?.kind === "user")
            : false;
          if (hasUser) states.delete(event.agent);
        }
        return next();
      }),
    "kagari-thrash-guard.pre-step",
  );

  ctx.effect(
    () =>
      ctx.on("tools/post-execute", async (exec, result, next) => {
        const decision = await next();
        const agent = exec?.agent;
        if (agent === undefined || agent === null || typeof agent !== "object") return decision;

        const state = stateOf(agent);
        /** @type {string[]} */
        const reminders = [];

        // 1. Track consecutive tool-level errors across any tool.
        if (result?.isError === true) {
          state.toolErrorCount += 1;
          if (shouldRemind(state.toolErrorCount, toolErrorThreshold)) {
            reminders.push(
              `[thrash-guard] ${state.toolErrorCount} consecutive tool errors (latest: \`${exec.name}\`). Stop retrying the same shape — re-read the exact error, inspect the target file/schema, or change approach without shrinking the goal.`,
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
          const family =
            typeof exec.arguments?.command === "string"
              ? (commandFamilyOf(exec.arguments.command) ?? exec.name)
              : exec.arguments?.language
                ? `${exec.name}:${exec.arguments.language}`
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
              reminders.push(
                `[thrash-guard] \`${family}\` failed ${state.cmdFailCount} times in a row${repeatedSig ? " with a similar error" : ""}. Failure is expected in exploratory work and your time/token budget is open-ended — step back, test a new root hypothesis from primary evidence, or consult, never trade the goal for an easier substitute; stop and ask your superior only on a clear divergence or external blocker.`,
              );
            }

            // Check if any single file has been edited >= editFailThreshold times without a passing check.
            for (const [filePath, count] of state.editsSincePass) {
              if (count >= editFailThreshold && !state.remindedFiles.has(filePath)) {
                state.remindedFiles.add(filePath);
                reminders.push(
                  `[thrash-guard] \`${filePath}\` has been edited ${count} times without a passing check. Avoid blind incremental tweaks — re-read the whole failing section and its contract before the next edit; pivot your approach rather than relaxing acceptance or shrinking scope.`,
                );
              }
            }
          } else {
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

        if (reminders.length === 0) return decision;

        const injected = reminders.map((text) => ({
          source: { kind: "kagari-thrash-guard", form: "notice", summary: "thrash brake" },
          content: [{ type: "text", text }],
        }));
        const existing = Array.isArray(decision?.additionalContexts)
          ? decision.additionalContexts
          : [];
        return {
          ...decision,
          additionalContexts: [...injected, ...existing],
        };
      }),
    "kagari-thrash-guard.post-execute",
  );
}
