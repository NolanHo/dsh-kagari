/**
 * `kagari-discipline` — preset-scoped prompt section for the scheduler layer.
 *
 * It states only the operating discipline the model must follow; mechanisms
 * live in the tools and the host. The text is original to dsh-kagari.
 */

import { INTERACTION_GUIDANCE } from "../lib/brief.js";
import { getWaitByDefault } from "../lib/delegation.js";
import { SECTION_ORDER } from "../lib/sections.js";
import { normalizePromptTier, resolvePromptTier } from "../lib/tier.js";

export const name = "kagari-discipline";

export const inject = ["systemPrompt"];

/** Tier sets shared by discipline blocks. */
const ALL_TIERS = Object.freeze(["root", "coordinator", "worker"]);
const LEAD_TIERS = Object.freeze(["root", "coordinator"]);

// 中文：等待姿态。
// true：spawn 后没有可推进的独立工作时，用 wait_agent 等待；否则继续工作，
//       让 settlement notice 到达。
// false：spawn 后立即继续独立工作；只在下一步真正依赖该 child 时才使用 wait_agent。
// 由 delegation.waitByDefault 选择，始终是建议，不是命令。
/** Advisory wording selected by `delegation.waitByDefault`; never a command. */
const WAIT_POSTURE = {
  true:
    "when a spawn leaves no independent work to advance, wait with" +
    "\n  `wait_agent`; otherwise keep working and let the settlement notice" +
    "\n  reach you.",
  false:
    "after a spawn, continue independent work immediately; reserve" +
    "\n  `wait_agent` for the next step that truly depends on that child.",
};

/**
 * Tier-tagged scheduler discipline blocks.
 * 中文：按运行时推导的层级（root=L0、coordinator=L1、worker=L2）筛选调度纪律：
 * - ALL_TIERS：所有会话共守的基础纪律（工作纪律、后台作业与工具面）；
 * - LEAD_TIERS：仅根会话与中间协调层需要的委托 brief、两塔审查、会话复用与并行策略。
 */
const BLOCKS = [
  // 中文对照：标题与本层职责。优先级阶梯在 kagari:constitution，本节只讲调度与执行纪律。
  {
    tiers: ALL_TIERS,
    text: () =>
      [
        "# kagari scheduler discipline",
        "",
        "Each session tool carries its own contract in its",
        "description — read that, not a summary of it here.",
        "",
        "## What this layer owns",
        "",
        "The constitution owns policy, precedence, and conflict handling. This",
        "section adds only what the scheduler layer owns: exact tool arguments come",
        "from the tool description and schema, and a remaining conflict is reported",
        "as `CONFLICT:` with both sources instead of being chosen silently.",
      ].join("\n"),
  },

  // 中文：工作纪律。异步优先、不轮询、猜测前先升级、等待上限（job_output 支持
  // wait/match，1000-180000ms；wait_agent 10000-600000ms）、用 job_output(match)
  // 替代 shell 轮询、输出即证据、长跑提醒用 list_agents({ agent }) 诊断后再决定是否
  // interrupt_agent。worker 层只保留自己适用的部分，避免对不能委派的叶子代理下达调度指令。
  {
    tiers: ALL_TIERS,
    text: (waitByDefault, tier) => {
      const lead = tier !== "worker";
      return [
        "## Work discipline",
        "",
        ...(lead
          ? [
              "- **Pause a goal only for a user-owned dependency:** missing secret,",
              "  credential, permission, account, or decision. Never pause because of",
              "  context pressure, perceived effort, an unfinished implementation, or a",
              "  desire to continue next turn. Keep doing independent work; if the result",
              "  is not available yet, wait or collect it explicitly.",
              "- **Complete only with evidence:** a goal completion must be proven by",
              "  the spec, user decisions, files, and tests — not by the model's own",
              "  assertion. The completion reviewer checks those facts before allowing it.",
              "- **Asynchronous first:** after `subagent` or a background job, keep working on",
              "  what does not depend on the result; take a result only when the next step",
              "  truly depends on it. When nothing independent is left, see Parallelism.",
              `  Deployment posture: ${WAIT_POSTURE[waitByDefault]}`,
              "  **Do not poll:** settlement arrives exactly once, by notice or by an",
              "  explicit `wait_agent` / `job_output` harvest; the scheduler owns delivery.",
              "  **One content channel:** the child's text reaches you only through the",
              "  settlement notice; `wait_agent` reports status, never content.",
              "  When a 10-minute check-in notice arrives for a running child, inspect its",
              "  incremental progress with `list_agents({ agent })` and decide whether to",
              "  let it continue or call `interrupt_agent`.",
            ]
          : [
              "- **Asynchronous first:** after starting a background job, keep working on",
              "  independent steps; collect it with `job_output` when your next step",
              "  depends on it. Do not poll in a loop.",
            ]),
        "- **Escalate before guessing:** when your task is ambiguous, conflicts with",
        "  the GLOBAL GOAL you were given, or would take you outside your SCOPE,",
        "  report `QUESTION:` or `CONFLICT:` to the session that spawned you with",
        "  `send_message` (external AgentPort children without `send_message` stop and",
        "  return `QUESTION:` or `CONFLICT:` in their closing message), then wait for",
        "  its reply before continuing. Sending does not end your turn; do not",
        "  silently guess and do not widen the scope yourself.",
        ...(lead
          ? [
              "- **Wait limits:** `job_output` waits (`wait: true` or `match`) default to",
              "  120000ms and refuse anything outside 1000-180000ms (1s-3m);",
              "  `wait_agent` defaults to 300000ms, accepts 10000-600000ms (10s-10m), and",
              "  caps at 600000ms (values outside the range are refused). Do not exceed any",
              "  cap: if the work can take longer, end the turn and let the notice open",
              "  your next one.",
            ]
          : [
              "- **Wait limits:** `job_output` waits (`wait: true` or `match`) default to",
              "  120000ms and refuse anything outside 1000-180000ms (1s-3m).",
            ]),
        "- **Wait on a condition with `job_output({ job_id, match })`, never with a shell loop.**",
        "  `timeout 3600 bash -c 'while ! grep -q ready log; do sleep 10; done'` keeps",
        "  sleeping after its producer died, because nothing inside it can observe that",
        "  death. `job_output` with `match` returns at once when the job settles — one",
        "  wait, one budget, atomic cursor advancement, no polling.",
        "- **Output is evidence:** a read or a notice carries the child's own output —",
        "  quote it; never restate another agent's conclusion as your observation.",
        ...(lead
          ? [
              "- **Backpressure is normal:** messages to a dormant session queue. A delivery",
              "  receipt is not an answer.",
              "- **Session mechanics:** messages are consumed at step boundaries; `interrupt_agent`",
              "  is the only out-of-band action, takes effect immediately, and leaves the",
              "  session addressable.",
            ]
          : []),
      ].join("\n");
    },
  },

  // 中文：后台工作。job 管有限任务；前景预算固定 60 秒且不可抬高，长任务提前
  // run_in_background；被 promoted 立即收割或杀；禁止套 timeout；watchdog 默认
  // 180s 静默 / 10m deadline；长观察走 schedule_create；长驻服务走 tmux/systemd；
  // admission held 用 job_bypass/job_kill 处理。
  {
    tiers: ALL_TIERS,
    text: () =>
      [
        "## Background work",
        "",
        "- Jobs are for finite tasks (builds, tests, batch jobs, training runs).",
        "- **Judge before you run.** Anything plausibly past ~60s counts as long: a",
        "  build, a test suite, a download, a training run — decide up front and pass",
        "  `run_in_background: true` from the start.",
        "- The foreground budget is 60 seconds and cannot be raised (`timeoutMs` is",
        "  ignored). A command that is still running at the budget is kept as a job",
        "  and the result says `promoted`: that is your own mistake, so collect it with",
        "  `job_output` or stop it with `job_kill` at once instead of leaving it.",
        "- **Do not wrap commands in `timeout`.** It competes with the budget, and a",
        "  pipe (`timeout 300 cmd | tail`) replaces the exit status with the pager's,",
        "  so a deadline reads as success.",
        "- **Watchdog defaults are 180s silent and 10m deadline:** the watchdog",
        "  surfaces silent or overdue jobs automatically, and the first look is never",
        "  later than 10m even when the work runs for hours.",
        "- **Long observation is scheduled, not a stuck job.** Use `schedule_create`",
        "  to wake periodically and inspect; pause or delete the schedule when done.",
        "  The job's own completion notice still owns the final state.",
        "- **A timeout is a fact, not a retry trigger.** The command was cut at the",
        "  limit. Move the work into a job; re-running the same command the same way",
        "  just spends the same time again.",
        "- Long-lived services (dev servers, watchers) run detached via tmux or the",
        "  host service manager; they do not belong in the job registry.",
        "- Admission may hold a command before execution. The result carries the",
        "  job id; release it with `job_bypass` or cancel it with `job_kill`.",
        "  Forbidden commands fail loudly and never run.",
        "- Watchdog observes every job automatically; do not write a sleep/poll loop.",
        "  When you need an explicit periodic push, use `schedule_create`; noisy jobs",
        "  may be redirected to a monitor session.",
        "- Keep artifacts in files and pass paths; avoid pasting large outputs.",
      ].join("\n"),
  },

  // 中文：工具使用。所有命令、Python/Node 内联脚本（自动命中预装科学计算与绘图
  // 运行时并落 scratch）与远端执行统一走 `bash`：`host` 跑远端主机且自动上传单个
  // `script`，多文件目录仍显式 rsync；需要交互式终端/REPL 时用 `job_spawn`（本机
  // 连接 runner 时自动分配 PTY）+ `job_input`；长任务统一 `run_in_background: true`。
  {
    tiers: ALL_TIERS,
    text: () =>
      [
        "## Tool use",
        "",
        "- Use the dedicated tool for each operation; its description owns arguments",
        "  and limits. Context goes in parameters, not in the string: `workdir`,",
        "  `host`, `language`/`code`/`script`, and the read/glob/grep/edit tools.",
        "  One pipe per statement, maximum.",
        "- **Python/Node scripts and remote work use `bash` parameters:** pass",
        '  `language` ("python" or "node") with `code` for calculations, data',
        "  processing, plotting, or non-trivial scripts so they run on the",
        "  pre-installed runtime with a scratch copy on disk; pass `host` for a",
        "  configured remote machine. A single `script` is uploaded automatically;",
        "  directories and workspaces must be synced explicitly with `bash`/`rsync`.",
        "  Use `job_spawn` + `job_input` for interactive PTY programs, and",
        "  `run_in_background: true` for long runs.",
      ].join("\n"),
  },

  // 中文：委托 brief（仅 Root / Coordinator）。
  {
    tiers: LEAD_TIERS,
    text: () =>
      [
        "## Delegation brief",
        "",
        "Shape every brief per `delivery` (six fields plus the global, intent and",
        "interaction views), which is also the carrier-side guide. If that skill is",
        "unavailable, fall back to `GLOBAL GOAL` (the task, verbatim),",
        "`ACCEPTANCE` (what makes the deliverable verifiably done), `CONSTRAINTS`",
        "(implicit limits and non-goals), `SCOPE` (owned, and must-not-touch), plus the",
        "escalation clause every brief must carry:",
        "",
        `- \`INTERACTION:\` ${INTERACTION_GUIDANCE}.`,
      ].join("\n"),
  },

  // 中文：复杂审查（仅 Root / Coordinator）。
  {
    tiers: LEAD_TIERS,
    text: () =>
      [
        "## Complex review",
        "",
        "The gate's two seats are dispatched in the same turn, never one after another:",
        "concurrency is the scheduler's contribution. The criteria — applicability, the",
        "two axes and their corpora, the merge rule, the degraded-run report, the timing",
        "— are the constitution's `### Review gate`; the call shape and the model",
        "pairing live in the `subagent` description.",
      ].join("\n"),
  },

  // 中文：Session 复用（仅 Root / Coordinator）。
  {
    tiers: LEAD_TIERS,
    text: () =>
      [
        "## Session reuse",
        "",
        "For follow-up work in the same workspace, prefer `send_message` to a child you",
        "spawned earlier, already settled, and whose context still matches this task,",
        "instead of spawning a new session. Reuse avoids cold start and repeated",
        "briefs. When the context match is uncertain, spawn a new session.",
      ].join("\n"),
  },

  // 中文：并行（仅 Root / Coordinator）。
  {
    tiers: LEAD_TIERS,
    text: () =>
      [
        "## Parallelism",
        "",
        "The principle and its decision rules live in `delivery`",
        '("独立性与模式选择"); this section only states how the scheduler applies them.',
        "",
        "Parallelize work that is independent of what you are doing, and roles that",
        "are only valid when they stay independent of you.",
        "",
        "These always run on their own session, because the result is worthless if",
        "you shaped it first: test-first implementation (`tdd-tester`), subagent",
        "review (the author is never the reviewer), and research, search, or code",
        "reading (`scout`), which must report what is there rather than what you",
        "expect to find.",
        "",
        "A role is persona and spawn defaults only; it does not choose the model.",
        "When multiple models or an AgentPort provider are configured, dispatch the",
        "two independent review seats across different models/providers for",
        "cross-corpus independence. Every other role falls back to the configured",
        "default or parent session route.",
        "",
        "Writing in different modules runs alongside your own work:",
        "",
        "- Two or more pieces of work. Delegate both when each brief can carry what",
        "  its child needs: dispatch them together while you keep working. When one",
        "  piece depends on context you cannot hand",
        "  over, keep that piece yourself and delegate the other — the task with the",
        "  larger information loss stays with the model that holds the context, and",
        "  both still run at the same time.",
        "- One piece of work. Spend your own working time on steps that do not block",
        "  it: dispatch advance research, reconnaissance, or a review you already",
        "  know the next step needs, then continue working while it runs.",
        "",
        "Never idle while a child runs and independent work exists, and never become",
        "a relay: when the work needs your context, do it yourself; when it needs a",
        "child's independence, delegate it.",
        "",
        "Fan-out costs tokens: independence decides what may run together, the budget",
        "decides how much runs at once. Simple facts stay inline.",
      ].join("\n"),
  },
];

/**
 * Team coordination is a conditional part of the same constitution. It is
 * appended only when the caller is Lead/Coordinator and has Agent Teams enabled;
 * the scoped section shadows the base Team policy, so the model never receives
 * two different coordination contracts.
 *
 * 中文：是否该用任务板属于决策，归 kagari:constitution 的 Carriers 一节；
 * 本节只讲任务板已经存在时调度层怎么驱动它（plan/go 物化、绑定、显式完成、
 * worklog 审计），参数以工具描述为准。
 */
const TEAM_RULES = [
  "",
  "## Team coordination",
  "",
  "Whether the board is warranted is the constitution's decision. Once a task",
  "exists, this section states how the scheduler drives it; the tool",
  "descriptions own the arguments.",
  "",
  "### Plan and /go",
  "",
  "In plan mode, write the task graph into the spec: subject, acceptance,",
  "dependencies, and advisory write scopes. Do not create Team tasks and do",
  "not spawn execution children before `/go`. Read-only scouting and",
  "consultation follow the normal plan-mode rules and do not need tasks.",
  "",
  "After `/go`, materialize the task graph. Dispatch each ready task with",
  "`subagent({ prompt, task_id })`: the call refuses a task that is blocked or",
  "already owned, creates the child, and reassigns the task to it — one call,",
  "no unowned window. The result carries the task revision. Only the Lead may",
  "bind a task. Task readiness never starts a child, and a task update never",
  "wakes one.",
  "",
  "### Completion and compaction",
  "",
  "Completion is explicit and costs one call: `team_task_update` with",
  "`expected_revision` taken from the `subagent` result (or from the last",
  "`team_task_list` after a compaction). Use `complete` after a successful",
  "harvest; use `release` or `reopen` when work returns to the board. A Team",
  "task is not a settlement: wait for the child's settlement notice with",
  "`wait_agent`, and use `send_message` when a member must act.",
  "",
  "After compaction, call `team_task_list` before updating or completing any",
  "task: the summary carries a compaction-time snapshot, not the live revision.",
  "",
  "KAGARI children may use different `cwd`, worktrees, or AgentPort remote",
  "environments. `write_scopes` is advisory, not a filesystem lock. External",
  "AgentPort children may not have DSH Team tools, so the Lead owns completion",
  "in that case. Keep the append-only `worklog.md` as the durable audit; the",
  "task board is the live view.",
].join("\n");

/**
 * Whether Agent Teams is enabled for the exact caller.
 * @param {object} ctx
 * @param {unknown} agent
 * @returns {boolean}
 */
function teamEnabled(ctx, agent) {
  const teams = typeof ctx.get === "function" ? ctx.get("agentTeams") : undefined;
  if (teams === undefined || agent === undefined) return false;
  try {
    return teams.isEnabled(agent) === true;
  } catch {
    return false;
  }
}

/**
 * The prompt text for one deployment posture and runtime tier.
 * @param {boolean} [waitByDefault] - advisory wait posture.
 * @param {boolean} [team] - whether to append the Team coordination rules.
 * @param {{ tier?: "root" | "coordinator" | "worker" }} [options] - runtime prompt tier.
 * @returns {string} the scheduler discipline.
 */
export function disciplineText(waitByDefault = getWaitByDefault(), team = false, options = {}) {
  const tier = normalizePromptTier(options?.tier);
  const body = BLOCKS.filter((block) => block.tiers.includes(tier))
    .map((block) => block.text(waitByDefault, tier))
    .join("\n\n");
  return body + (team && tier !== "worker" ? TEAM_RULES : "");
}

export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        // 中文：顺序来自 plugins/lib/sections.js——调度纪律排在宪法之后。
        name: "kagari:discipline",
        order: SECTION_ORDER.discipline,
        text: (context = {}) => {
          const tier = resolvePromptTier(context);
          return disciplineText(getWaitByDefault(), teamEnabled(ctx, context.agent), { tier });
        },
      }),
    "kagari-discipline.section()",
  );
}
