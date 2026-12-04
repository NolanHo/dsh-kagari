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
 * - LEAD_TIERS：仅根会话与中间协调层需要的派发机制（brief、同 turn 并发、会话复用）与团队任务板。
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
              "- **Pause a goal only for an unclear goal/divergence or a non-reversible",
              "  blocker:** missing owner-only secret/credential/account, irreversible",
              "  destructive/external/production authorization, or an unresolvable goal",
              "  divergence. Reversible setup (installing packages, toolchains, runtimes,",
              "  or rollback-capable configs for the goal) is pre-authorized — never pause",
              "  to ask permission for it, never pause for context pressure or effort, and",
              "  exhaust all independent work first (24/7 loop while owner may sleep).",
              "- **Complete only with evidence:** a goal completion must be proven by",
              "  the spec, user decisions, files, and tests — not by the model's own",
              "  assertion. The completion reviewer checks those facts before allowing it.",
              "- **Asynchronous first:** after `subagent` or a background job, keep working on",
              "  what does not depend on the result; take a result only when the next step",
              "  truly depends on it. When nothing independent is left, see Dispatch mechanics.",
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
        "- Jobs own finite tasks (builds, tests, batch runs); pass",
        "  `run_in_background: true` up front for anything plausibly past ~60s.",
        "  The foreground budget is 60 seconds and cannot be raised (`timeoutMs` is",
        "  ignored); if a result says `promoted`: that is your own mistake — collect",
        "  it with `job_output` or stop it with `job_kill` immediately.",
        "- Do not wrap commands in `timeout` (it competes with the budget and hides",
        "  exit codes in pipes). A timeout is a fact, not a retry trigger — move long",
        "  work into a job.",
        "- Watchdog observes every job automatically (180s silent, 10m deadline); use",
        "  `schedule_create` for long periodic observation (pause/delete when done).",
        "  Long-lived services run via tmux or the host service manager, not jobs.",
        "- Held admission results carry a `job_id`: release with `job_bypass` or stop",
        "  with `job_kill`. Keep large artifacts in files and pass paths.",
      ].join("\n"),
  },

  // 中文：工具使用。所有命令、Python/Node 内联脚本（自动命中预装科学计算与绘图
  // 运行时并落 scratch）与远端执行统一走 `bash`：`host` 跑远端主机且自动上传单个
  // `script`，多文件目录仍显式 rsync；代码结构探索遵循 `code_structure`（AST 骨架与
  // 只读语法检索）→ `grep` → `lsp` → `read`，单文件或批量改写统一走 `edit`/`apply_patch`
  // 而非 `bash`；需要交互式终端/REPL 时用 `job_spawn` + `job_input`。
  {
    tiers: ALL_TIERS,
    text: () =>
      [
        "## Tool use",
        "",
        "- Use dedicated tools and put context in parameters (`workdir`, `host`,",
        "  `language`/`code`/`script`, `read`/`glob`/`grep`/`edit`/`apply_patch`); max",
        "  one pipe per statement. Explore code via `code_structure` (AST outline/repo",
        "  map and read-only syntax search) -> `grep` -> `lsp` -> `read`, and perform",
        "  single or batch edits with `edit`/`apply_patch` (never batch-rewrite source",
        "  files via `bash`). Pass `language` + `code` (or `script`) to `bash` for",
        "  Python/Node computation/plotting on the pre-installed runtime; pass `host`",
        "  for remote hosts (single `script` auto-uploads; sync directories with",
        "  `rsync`). Use `tool_search` to activate deferred tool groups (`memory`,",
        "  `pty`, `schedule`, `workflow`, `recall`, `web-deep`, `mcp:*`) on demand.",
      ].join("\n"),
  },

  // 中文：派发机制（仅 Root / Coordinator）。原 Delegation brief、Complex review、
  // Session reuse 与 Parallelism 四块合为一节，只保留调度器工具机制，策略判据留在
  // 宪法 `## Collaboration & delegation` 与 `delivery` 技能中：
  // 1) Brief 兜底字段 + 必带 INTERACTION 升级条款；
  // 2) 同 turn 并发派发（含宪法 `### Review gate` 的两席独立审查与跨模型/provider 配置）、
  //    强独立角色（tdd-tester / subagent review / scout）单独会话、高信息损失任务自留；
  // 3) 同 workspace 已结算子会话优先 `send_message` 复用，避免冷启动。
  {
    tiers: LEAD_TIERS,
    text: () =>
      [
        "## Dispatch mechanics",
        "",
        "- **Brief fallback:** shape every brief per `delivery`. When that skill is",
        "  unavailable, include `GLOBAL GOAL` (task verbatim), `ACCEPTANCE`",
        "  (verifiable done criteria), `CONSTRAINTS` (limits and non-goals), `SCOPE`",
        "  (owned and must-not-touch), plus the mandatory escalation clause:",
        `  \`INTERACTION:\` ${INTERACTION_GUIDANCE}.`,
        "- **Same-turn fan-out & review:** dispatch independent work together in the",
        "  same turn — including both seats of the constitution's `### Review gate`",
        "  (across distinct models or AgentPort providers when configured; never one",
        "  after another). Keep independence-critical roles (`tdd-tester`, subagent",
        "  review, `scout`) on fresh sessions; keep work with high context loss in",
        "  thread, fill wait windows with non-blocking work (such as advance",
        "  research), and never become a relay.",
        "- **Session reuse:** for follow-up work in the same workspace, prefer",
        "  `send_message` to an earlier settled child whose context still matches",
        "  instead of cold-starting a new session; spawn fresh when context match is",
        "  uncertain.",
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
  "Whether the board is warranted is the constitution's decision; this section",
  "states how the scheduler drives existing tasks.",
  "",
  "- **Plan & /go:** In plan mode, write the task graph into the spec. Do not",
  "  create Team tasks and do not spawn execution children before `/go`. After",
  "  `/go`, dispatch ready tasks with `subagent({ prompt, task_id })` (validates",
  "  ready/unowned, spawns, reassigns, returns `taskRevision`). Only the Lead",
  "  binds tasks; task readiness never starts a child and updates never wake one.",
  "- **Completion & compaction:** Complete explicitly via `team_task_update`",
  "  with `expected_revision` taken from the `subagent` result (or from",
  "  `team_task_list` after compaction). After compaction, call `team_task_list`",
  "  before updating/completing. `write_scopes` is advisory, not a filesystem",
  "  lock; external AgentPort children lack Team tools so the Lead completes for",
  "  them. Keep append-only `worklog.md` as durable audit.",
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
