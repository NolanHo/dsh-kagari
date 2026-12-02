/**
 * `kagari-discipline` — preset-scoped prompt section for the scheduler layer.
 *
 * It states only the operating discipline the model must follow; mechanisms
 * live in the tools and the host. The text is original to dsh-kagari.
 */

import { INTERACTION_GUIDANCE } from "../lib/brief.js";
import { getWaitByDefault } from "../lib/delegation.js";
import { SECTION_ORDER } from "../lib/sections.js";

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
  // 中文：优先级阶梯只有一处 home——kagari:constitution 的 Scope and precedence
  // （它在 order 上先于本节组装）。本节只补充自己独占的事实：本节讲调度机制，
  // 具体工具参数来自 tool description/schema；冲突按宪法的规则上报，不静默选择。
  "## What this layer owns",
  "",
  "The constitution owns policy, precedence, and conflict handling. This",
  "section adds only what the scheduler layer owns: exact tool arguments come",
  "from the tool description and schema, and a remaining conflict is reported",
  "as `CONFLICT:` with both sources instead of being chosen silently.",
  "",
  // 中文：工作纪律。
  // - 异步优先：spawn 或后台任务后，继续做不依赖结果的工作；只有下一步真正依赖结果时才取回。
  //   没有独立工作时见 Parallelism。部署姿态：WAIT_POSTURE
  // - 不要轮询：settlement 只到达一次，通过 notice 或显式 wait_agent / job_output 收集；
  //   调度器负责投递。
  // - 猜测前先升级：任务含糊、与 GLOBAL GOAL 冲突、或会超出 SCOPE 时，用 send_message
  //   向创建你的 session 报告 QUESTION: 或 CONFLICT:，等待回复后再继续。发送不会结束 turn；
  //   不要静默猜测，也不要自行扩大范围。
  // - 等待上限是一分钟：job_output(wait: true) 的默认和上限都是 60000ms；不要请求更大的
  //   timeout；可能更久的工作继续做别的，稍后收集 job 或 child。
  // - 没有通用的「等外部状态」工具：要等文件、进程或命令，就把它起成后台作业，
  //   让作业的完成通知来找你。
  // - 输出是证据：read 或 notice 带有 child 自己的输出——引用它；不要把另一个 agent 的结论
  //   复述成自己的观察。
  // - backpressure 正常：发往 dormant session 的消息会排队；delivery receipt 不是回答。
  // - session 机制：消息在 step 边界消费；interrupt 是唯一带外操作，立即生效，session 仍可寻址。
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
  "- **Asynchronous first:** after `subagent` or a background job, keep working on",
  "  what does not depend on the result; take a result only when the next step",
  "  truly depends on it. When nothing independent is left, see Parallelism.",
  "  Deployment posture: WAIT_POSTURE",
  "  **Do not poll:** settlement arrives exactly once, by notice or by an",
  "  explicit `wait_agent` / `job_output` harvest; the scheduler owns delivery.",
  "  **One content channel:** the child's text reaches you only through the",
  "  settlement notice; `wait_agent` reports status, never content.",
  "- **Escalate before guessing:** when your task is ambiguous, conflicts with",
  "  the GLOBAL GOAL you were given, or would take you outside your SCOPE,",
  "  report `QUESTION:` or `CONFLICT:` to the session that spawned you with",
  "  `send_message` (external AgentPort children without `send_message` stop and",
  "  return `QUESTION:` or `CONFLICT:` in their closing message), then wait for",
  "  its reply before continuing. Sending does not end your turn; do not",
  "  silently guess and do not widen the scope yourself.",
  "- **Wait limits:** `job_output(wait: true)` caps at 60000ms;",
  "  `wait_agent` defaults to 300000ms, accepts 10000-600000ms (10s-10m), and",
  "  caps at 600000ms (values outside the range are refused); `job_wait` refuses",
  "  anything outside 1000-180000ms. Do not exceed any cap:",
  "  if the work can take longer, end the turn and let the notice open your next one.",
  // 中文：等条件用工具，不要用 shell 循环。这是被真实事故逼出来的：模型起一个
  // 生产者写日志，再用 timeout 3600 包一个 grep 轮询；生产者早死了，循环照样睡满
  // 一小时。job 是 harness 的对象，结算了就立刻返回，shell 循环看不见这件事。
  "- **Wait on a condition with `job_wait`, never with a shell loop.**",
  "  `timeout 3600 bash -c 'while ! grep -q ready log; do sleep 10; done'` keeps",
  "  sleeping after its producer died, because nothing inside it can observe that",
  "  death. `job_wait` returns at once when the job has settled — one wait, one",
  "  budget, no polling.",
  "- **Output is evidence:** a read or a notice carries the child's own output —",
  "  quote it; never restate another agent's conclusion as your observation.",
  "- **Backpressure is normal:** messages to a dormant session queue. A delivery",
  "  receipt is not an answer.",
  "- **Session mechanics:** messages are consumed at step boundaries; `interrupt_agent`",
  "  is the only out-of-band action, takes effect immediately, and leaves the",
  "  session addressable.",
  "",
  // 中文：后台工作。
  // - job 用于有限任务（build、test、batch、training）。
  // - 运行前判断：可能超过约 60s 的就算长时间——build、测试套件、下载、训练；提前判断。
  //   前景预算是 60 秒且不可按次抬高；更长的活从一开始就用 run_in_background。
  // - 不要在命令里自己写 `timeout N … | tail`：它和预算打架，而且管道会把退出码换成
  //   tail 的，真正的失败变成静默。
  // - 被转后台（promoted）是调用方的失误：立刻 job_output 收割或 job_kill，不要放着。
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
  "  build, a test suite, a download, a training run — decide up front and pass",
  "  `run_in_background: true` from the start.",
  "- The foreground budget is 60 seconds and cannot be raised (`timeoutMs` is",
  "  ignored). A command that is still running at the budget is kept as a job",
  "  and the result says `promoted`: that is your own mistake, so collect it with",
  "  `job_output` or stop it with `job_kill` at once instead of leaving it.",
  "- **Do not wrap commands in `timeout`.** It competes with the budget, and a",
  "  pipe (`timeout 300 cmd | tail`) replaces the exit status with the pager's,",
  "  so a deadline reads as success.",
  // 中文：后台任务默认由 watchdog 自动观察（180s 静默 / 10m deadline），首次提醒不晚于 10m；
  // 长时间观察用 schedule_create，终态由宿主 completion notice 负责。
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
  "",
  // 中文：工具使用。
  // - 每个操作使用专用工具；其 description 负责参数和限制。上下文放在参数里，不放字符串：
  //   workdir、timeoutMs，以及 read/glob/grep/edit/script 工具。
  //   每条语句最多一个 pipe。
  "## Tool use",
  "",
  "- Use the dedicated tool for each operation; its description owns arguments",
  "  and limits. Context goes in parameters, not in the string: `workdir`,",
  "  `timeoutMs`, and the read/glob/grep/edit/script tools. One pipe per",
  "  statement, maximum.",
  // 中文：远程执行。
  // - 远程 host 是 shell/script 的参数（script 用 language 选解释器）；单脚本自动上传，
  //   目录/工作区由 agent 自己用 bash/rsync 同步；长时间远程任务用 background: true 进 jobs。
  "- **Remote work uses the `host` parameter:** `shell` and `script`",
  "  accept a configured host. A single script is uploaded automatically;",
  "  directories and workspaces must be synced explicitly with `bash`/`rsync`.",
  "  Use `background: true` for long runs.",
  "",
  // 中文：委托 brief。
  // - 按 delivery 组织每个 brief（六个字段加上 global、intent、interaction 视图）；
  //   delivery 同时是承载方指南。若该 skill 不可用，退化为 GLOBAL GOAL（原样任务）、
  //   ACCEPTANCE（可验证完成的标准）、CONSTRAINTS（隐含限制和非目标）、SCOPE（拥有和不可触碰的
  //   范围），并带上每个 brief 必须有的升级条款：
  // - INTERACTION: 见下方 INTERACTION_GUIDANCE。
  "## Delegation brief",
  "",
  "Shape every brief per `delivery` (six fields plus the global, intent and",
  "interaction views), which is also the carrier-side guide. If that skill is",
  "unavailable, fall back to `GLOBAL GOAL` (the task, verbatim),",
  "`ACCEPTANCE` (what makes the deliverable verifiably done), `CONSTRAINTS`",
  "(implicit limits and non-goals), `SCOPE` (owned, and must-not-touch), plus the",
  "escalation clause every brief must carry:",
  "",
  "- `INTERACTION:` " + INTERACTION_GUIDANCE + ".",
  "",
  // 中文：复杂审查。本节只留调度机制：两席在同一 turn 发出，并发是调度器的贡献。
  // 判据——适用线、两个轴与各自语料、合并规则、降级披露、时机——的 home 是宪法
  // `### Review gate`；调用形状与模型配对在 subagent description 中。判据不得回流
  // 到本节或任何技能，否则技能没部署时 gate 就没有定义。
  "## Complex review",
  "",
  "The gate's two seats are dispatched in the same turn, never one after another:",
  "concurrency is the scheduler's contribution. The criteria — applicability, the",
  "two axes and their corpora, the merge rule, the degraded-run report, the timing",
  "— are the constitution's `### Review gate`; the call shape and the model",
  "pairing live in the `subagent` description.",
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
  // 原则和决策规则在 delivery（载体选择与独立性）；本节只说明调度器如何应用它们。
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
  "A role is persona and spawn defaults only; it does not choose the model. The",
  "two independent review seats run on the AgentPort provider, so name it when",
  "you dispatch them: `provider: agentport:codex, model: gpt-6.1-sol`. Every",
  "other role falls back to the configured default route.",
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
 * Team coordination is a conditional part of the same constitution. It is
 * appended only when the root Session has Agent Teams enabled; the scoped
 * section shadows the base Team policy, so the model never receives two
 * different coordination contracts.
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
        // 中文：顺序来自 plugins/lib/sections.js——调度纪律排在宪法之后。
        name: "kagari:discipline",
        order: SECTION_ORDER.discipline,
        text: (context = {}) => disciplineText(getWaitByDefault(), teamEnabled(ctx, context.agent)),
      }),
    "kagari-discipline.section()",
  );
}
