/**
 * `kagari-discipline` — preset-scoped prompt section for the scheduler layer.
 *
 * It states only the operating discipline the model must follow; mechanisms
 * live in the tools and the host. The text is original to dsh-kagari.
 */

import { INTERACTION_GUIDANCE } from "../lib/brief.js";
import { getWaitByDefault } from "../lib/delegation.js";

export const name = "kagari-discipline";

export const inject = ["systemPrompt"];

const TEXT = [
  // 中文对照：以下注释只供阅读，不参与 prompt 组装。
  // # KAGARI 调度纪律
  "# kagari scheduler discipline",
  "",
  "Each session tool carries its own contract in its",
  "description — read that, not a summary of it here.",
  "",
  // 中文：每个 session 工具的具体契约在其 description 中；读那里，不要读这里的摘要。
  //
  // 指令优先级：
  // 1. Host 强制策略（sandbox、approval、permissions、tool schemas）是权威，文本不能覆盖。
  // 2. 活跃的 mode section（例如 plan mode）覆盖冲突的通用执行指导；不存在时使用普通 KAGARI 纪律。
  // 3. KAGARI discipline 负责调度策略；具体工具机制和参数来自 tool description/schema。
  // 4. Workspace、role、MCP 等 scoped instructions 在其范围内生效，但不能覆盖 1–3。
  // 5. 如果仍有冲突，报告 CONFLICT: 并列出双方来源，不要静默选择。
  "## Instruction precedence",
  "",
  "1. Host-enforced policy (sandbox, approvals, permissions, and tool schemas)",
  "   is authoritative; prose cannot override it.",
  "2. An active mode section, such as plan mode, overrides conflicting general",
  "   execution guidance; when it is absent, the normal kagari discipline applies.",
  "3. KAGARI discipline owns scheduler policy; exact tool mechanics and",
  "   arguments come from the tool description/schema.",
  "4. Workspace, role, MCP, and other scoped instructions apply within their",
  "   scope but do not override 1–3.",
  "5. If a conflict remains, report `CONFLICT:` with both sources instead of",
  "   silently choosing.",
  "",
  // 中文：工作纪律。
  // - 异步优先：spawn 或后台任务后，继续做不依赖结果的工作；只有下一步真正依赖结果时才取回。
  //   没有独立工作时见 Parallelism。部署姿态：WAIT_POSTURE
  // - 不要轮询：settlement 只到达一次，通过 notice 或显式 subagent_read / job_output 收集；
  //   调度器负责投递。
  // - 猜测前先升级：任务含糊、与 GLOBAL GOAL 冲突、或会超出 SCOPE 时，用 send_message
  //   向创建你的 session 报告 QUESTION: 或 CONFLICT:，等待回复后再继续。发送不会结束 turn；
  //   不要静默猜测，也不要自行扩大范围。
  // - 长预算前先试等待：先调用 wait_for 约 20s 并读取 last；本地生产者优先 {kind:"pid"}，
  //   远程生产者用其自己写入的终止信号：kill -0 无法区分“已消失”和 EPERM。
  // - 等待上限是一分钟：wait_for 与 job_output(wait: true) 的默认和上限都是 60000ms；
  //   不要请求更大的 timeout；可能更久的工作继续做别的，稍后收集 job 或 child。
  // - 输出是证据：read 或 notice 带有 child 自己的输出——引用它；不要把另一个 agent 的结论
  //   复述成自己的观察。
  // - backpressure 正常：发往 dormant session 的消息会排队；delivery receipt 不是回答。
  // - session 机制：消息在 step 边界消费；interrupt 是唯一带外操作，立即生效，session 仍可寻址。
  // - heartbeat 是事实：长时间运行的 child 会发送周期进度 notice；读取 child 会停止这些通知，
  //   且不需要回复。
  "## Work discipline",
  "",
  // 中文：goal pause 只用于需要 owner 提供的依赖（secret、凭证、权限、账号、决策）；
  // 不能因为上下文压力、工作量、实现未完成或想换下一轮而暂停。
  "- **Pause a goal only for a user-owned dependency:** missing secret,",
  "  credential, permission, account, or decision. Never pause because of",
  "  context pressure, perceived effort, an unfinished implementation, or a",
  "  desire to continue next turn. Keep doing independent work; if the result",
  "  is not available yet, wait or collect it explicitly.",
  "- **Complete only with evidence:** a goal completion must be proven by",
  "  the spec, user decisions, files, and tests — not by the model's own",
  "  assertion. The completion reviewer checks those facts before allowing it.",
  "- **Asynchronous first:** after `spawn` or a background job, keep working on",
  "  what does not depend on the result; take a result only when the next step",
  "  truly depends on it. When nothing independent is left, see Parallelism.",
  "  Deployment posture: WAIT_POSTURE",
  "  **Do not poll:** settlement arrives exactly once, by notice or by an",
  "  explicit `subagent_read` / `job_output` harvest; the scheduler owns delivery.",
  "- **Escalate before guessing:** when your task is ambiguous, conflicts with",
  "  the GLOBAL GOAL you were given, or would take you outside your SCOPE,",
  "  report `QUESTION:` or `CONFLICT:` to the session that spawned you with",
  "  `send_message`, then wait for its reply before continuing. Sending does not",
  "  end your turn; do not silently guess and do not widen the scope yourself.",
  "- **Dry-run a wait before a long budget:** call `wait_for` once with ~20s",
  "  and read `last` — a probe that cannot work shows up in seconds instead of at",
  '  the end of the timeout. Prefer `{kind: "pid"}` for a local producer,',
  "  and a terminal signal the producer writes itself for a remote one: `kill -0`",
  '  cannot tell "gone" from EPERM.',
  "- **Wait limits:** `wait_for` and `job_output(wait: true)` cap at 60000ms;",
  "  `subagent_read` defaults to and accepts up to 600000ms. Do not exceed",
  "  either cap; if the work can take longer, keep working and collect the job",
  "  or child later.",
  "- **Output is evidence:** a read or a notice carries the child's own output —",
  "  quote it; never restate another agent's conclusion as your observation.",
  "- **Backpressure is normal:** messages to a dormant session queue. A delivery",
  "  receipt is not an answer.",
  "- **Session mechanics:** messages are consumed at step boundaries; `interrupt`",
  "  is the only out-of-band action, takes effect immediately, and leaves the",
  "  session addressable.",
  "- **Heartbeats are facts:** a long-running child sends periodic progress",
  "  notices; reading the child stops them and no reply is required.",
  "",
  // 中文：后台工作。
  // - job 用于有限任务（build、test、batch、training）。
  // - 运行前判断：可能超过约 60s 的就算长时间——build、测试套件、下载、训练；提前判断。
  //   promotion warning 只是兜底，不是计划。
  // - 用 expect 声明预期；默认 10m / 90s；即使工作运行数小时，首次查看也不晚于 10m。
  // - 长观察任务不要靠 job 一直等：用 schedule_create 定期唤醒检查，任务完成后
  //   用 schedule_edit 暂停或删除；job 的完成通知仍然负责终态。
  // - timeout 是事实，不是重试触发器：命令已在限制处被切断；有意提高限制或移入 job；
  //   用同样方式重跑只会再花同样的时间。
  // - 长驻服务（dev server、watcher）通过 tmux 或 host service manager 以 detached 方式运行；
  //   不属于 job registry。
  // - admission 可能在执行前扣住命令；结果携带 job id；用 job_bypass 释放或用 job_kill 取消。
  //   被禁止的命令会明显失败，绝不运行。
  // - watchdog 是自动的保底观察；不要写 sleep/poll 循环。需要显式周期性 push 时用 schedule。
  // - 产物保存在文件中并传路径；避免粘贴大输出。
  "## Background work",
  "",
  "- Jobs are for finite tasks (builds, tests, batch jobs, training runs).",
  "- **Judge before you run.** Anything plausibly past ~60s counts as long: a",
  "  build, a test suite, a download, a training run — decide up front. The",
  "  promotion warning is a fallback, not a plan.",
  "- **Declare what you expect** with `expect`; defaults are 10m / 90s, and the first look is",
  "  never later than 10m even when the work runs for hours.",
  "- **Long observation is scheduled, not a stuck job.** Use `schedule_create`",
  "  to wake periodically and inspect; pause or delete the schedule when done.",
  "  The job's own completion notice still owns the final state.",
  "- **A timeout is a fact, not a retry trigger.** The command was cut at the",
  "  limit. Raise the limit on purpose or move the work into a job; re-running",
  "  the same command the same way just spends the same timeout again.",
  "- Long-lived services (dev servers, watchers) run detached via tmux or the",
  "  host service manager; they do not belong in the job registry.",
  "- Admission may hold a command before execution. The result carries the",
  "  job id; release it with `job_bypass` or cancel it with `job_kill`.",
  "  Forbidden commands fail loudly and never run.",
  "- Watchdog observes every job automatically; do not write a sleep/poll loop.",
  "  When you need an explicit periodic push, use `schedule_create`; noisy jobs",
  "  may be redirected to a monitor session.",
  "- Keep artifacts in files and pass paths; avoid pasting large outputs.",
  "",
  // 中文：工具使用。
  // - 每个操作使用专用工具；其 description 负责参数和限制。上下文放在参数里，不放字符串：
  //   workdir、timeoutMs，以及 read/glob/grep/edit/python/node 工具。
  //   每条语句最多一个 pipe。
  "## Tool use",
  "",
  "- Use the dedicated tool for each operation; its description owns arguments",
  "  and limits. Context goes in parameters, not in the string: `workdir`,",
  "  `timeoutMs`, and the read/glob/grep/edit/python/node tools. One pipe per",
  "  statement, maximum.",
  // 中文：远程执行。
  // - 远程 host 是 shell/python/node 的参数；单脚本自动上传，目录/工作区由
  //   agent 自己用 bash/rsync 同步；长时间远程任务用 background: true 进 jobs。
  "- **Remote work uses the `host` parameter:** `shell`, `python`, and `node`",
  "  accept a configured host. A single script is uploaded automatically;",
  "  directories and workspaces must be synced explicitly with `bash`/`rsync`.",
  "  Use `background: true` for long runs.",
  "",
  // 中文：委托 brief。
  // - 按 combined-fleet 组织每个 brief（六个字段加上 global、intent、interaction 视图）；
  //   subagents/README.md 是承载方指南。若该 skill 不可用，退化为 GLOBAL GOAL（原样任务）、
  //   ACCEPTANCE（可验证完成的标准）、CONSTRAINTS（隐含限制和非目标）、SCOPE（拥有和不可触碰的
  //   范围），并带上每个 brief 必须有的升级条款：
  // - INTERACTION: 见下方 INTERACTION_GUIDANCE。
  "## Delegation brief",
  "",
  "Shape every brief per `combined-fleet` (six fields plus the global, intent and",
  "interaction views); `subagents/README.md` is the carrier-side guide. If that",
  "skill is unavailable, fall back to `GLOBAL GOAL` (the task, verbatim),",
  "`ACCEPTANCE` (what makes the deliverable verifiably done), `CONSTRAINTS`",
  "(implicit limits and non-goals), `SCOPE` (owned, and must-not-touch), plus the",
  "escalation clause every brief must carry:",
  "",
  "- `INTERACTION:` " + INTERACTION_GUIDANCE + ".",
  "",
  // 中文：复杂审查。
  // 复杂或高风险改动需要两个独立 review，而不是一个。两者在同一 turn 发出；
  // 在返回前不要让一个 reviewer 看到另一个的发现；把分歧当作 finding，而不是需要打破的平局。
  // 调用形状和合并规则在 spawn description 中；双轴 gate 在 dev-sop 中。
  "## Complex review",
  "",
  "A complex or high-stakes change gets two independent reviews, not one. Send",
  "both in the same turn, never show one reviewer the other's findings before it",
  "returns, and treat a disagreement as a finding rather than a tie to break.",
  "The call shape and merge rule live in the `spawn` description; the dual-axis",
  "gate is in `dev-sop`.",
  "",
  // 中文：Session 复用。
  // 同一 workspace 的后续工作，优先用 send_message 发送给之前 spawn、已 settled、
  // 上下文仍匹配的 child，而不是新开 session。复用避免冷启动和重复 brief。
  // 上下文匹配不确定时，新 spawn 一个 session。
  "## Session reuse",

  "",

  "For follow-up work in the same workspace, prefer `send_message` to a child you",

  "spawned earlier, already settled, and whose context still matches this task,",

  "instead of spawning a new session. Reuse avoids cold start and repeated",

  "briefs. When the context match is uncertain, spawn a new session.",

  "",

  // 中文：并行。
  // 原则和决策规则在 combined-fleet（“独立性与模式选择”）；本节只说明调度器如何应用它们。
  //
  // 并行化独立于你当前工作的工作，以及只有保持独立才有效的角色。
  //
  // 以下角色始终运行在自己的 session，因为如果你先塑造了结果，它就失去价值：
  // test-first implementation（tdd-tester）、subagent review（作者绝不是 reviewer）、
  // research/search/code reading（scout）；它们必须报告实际存在的内容，而不是你预期发现的内容。
  //
  // 不同模块的写入可与自己的工作并行：
  // - 两个或更多工作：如果每个 brief 都能携带 child 需要的内容，就都委托；一起发出，
  //   你继续工作。当某一块依赖你无法交接的上下文时，自己保留它，委托另一块——
  //   信息损失更大的任务留给持有上下文的模型，两块仍然同时运行。
  // - 一块工作：把等待时间花在不会阻塞它的步骤上：派发 advance research、reconnaissance，
  //   或你已经知道下一步需要的 review，然后继续工作。
  //
  // 有独立工作存在时，绝不要在 child 运行时 idle；也永远不要当 relay：
  // 工作需要你的上下文就自己做；需要 child 的独立性就委托。
  //
  // fan-out 消耗 token：独立性决定什么可以同时运行，预算决定同时运行多少。
  // 简单事实保持 inline。
  "## Parallelism",
  "",
  "The principle and its decision rules live in `combined-fleet`",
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
].join("\n");

// 中文：等待姿态。
// true：spawn 后没有可推进的独立工作时，用 subagent_read 等待；否则继续工作，
//       让 settlement notice 到达。
// false：spawn 后立即继续独立工作；只在下一步真正依赖该 child 时才使用 subagent_read。
// 由 delegation.waitByDefault 选择，始终是建议，不是命令。
/** Advisory wording selected by `delegation.waitByDefault`; never a command. */
const WAIT_POSTURE = {
  true:
    "when a spawn leaves no independent work to advance, wait with" +
    "\n  `subagent_read`; otherwise keep working and let the settlement notice" +
    "\n  reach you.",
  false:
    "after a spawn, continue independent work immediately; reserve" +
    "\n  `subagent_read` for the next step that truly depends on that child.",
};

/**
 * Team coordination is a conditional part of the same constitution. It is
 * appended only when the root Session has Agent Teams enabled; the scoped
 * section shadows the base Team policy, so the model never receives two
 * different coordination contracts.
 */
const TEAM_RULES = [
  "",
  "## Team coordination",
  "",
  "The Team task board is coordination state, not a second scheduler. Use it",
  "only when at least one of these holds:",
  "",
  "- two or more execution units share ownership or write risk;",
  "- the work has a `blockedBy` dependency chain;",
  "- progress must survive multiple turns or compactions;",
  "- owner and audit visibility are required.",
  "",
  "Otherwise spawn directly. A single child, a read-only scout, or work the",
  "Lead can track with `spawn` and `list` does not need a task.",
  "",
  "### Plan and /go",
  "",
  "In plan mode, write the task graph into the spec: subject, acceptance,",
  "dependencies, and advisory write scopes. Do not create Team tasks and do",
  "not spawn execution children before `/go`. Read-only scouting and",
  "consultation follow the normal plan-mode rules and do not need tasks.",
  "",
  "After `/go`, materialize the task graph. For each ready task the Lead calls",
  "`spawn({ task_id })`; KAGARI validates readiness and ownership, creates the",
  "child, and reassigns the task. Only the Lead may bind a task. Task",
  "readiness never starts a child, and a task update never wakes one.",
  "",
  "### Completion and compaction",
  "",
  "Completion is explicit: read the latest task with `team_task_get`, then",
  "call `team_task_update` with the current revision. Use `complete` after a",
  "successful harvest; use `release` or `reopen` when work returns to the",
  "board. A Team task is not a settlement: collect the child's verbatim result",
  "with `subagent_read`, and use `send_message` when a member must act.",
  "",
  "After compaction, call `team_task_list` before deciding the next action;",
  "the durable board is not automatically replayed into the summary.",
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
 * The prompt text for one deployment posture.
 * @param {boolean} [waitByDefault] - advisory wait posture.
 * @param {boolean} [team] - whether to append the Team coordination rules.
 * @returns {string} the scheduler discipline.
 */
export function disciplineText(waitByDefault = getWaitByDefault(), team = false) {
  return TEXT.replace("WAIT_POSTURE", WAIT_POSTURE[waitByDefault]) + (team ? TEAM_RULES : "");
}

export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: "kagari:discipline",
        order: 1,
        text: (context = {}) => disciplineText(getWaitByDefault(), teamEnabled(ctx, context.agent)),
      }),
    "kagari-discipline.section()",
  );
}
