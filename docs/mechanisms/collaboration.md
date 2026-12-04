# 协作与开发流程

状态：已接受。协作规则按「常驻政策 + 常驻工具机制 + 按需技能」三层正交切分，每条规则只留一个权威 home，并随运行时层级（`L0 Root` / `L1 Coordinator` / `L2 Worker`）自动裁剪。

## 三层单一权威（One Fact, One Home）

切分只有一个分界：**每轮都要用的判断**留在常驻层，**任务到了才用的操作形态**留在按需技能里。

| 层                            | 文件                                                                                    | 管什么                                                                                                                                                                                        | 不管什么                                      |
| ----------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| **常驻 · 统一宪法与调度纪律** | `packages/kagari/presets/kagari/plugins/constitution/index.js`（`kagari:constitution`） | 原则、四类拓扑（L0/L1/L2 + Sidecar）、持久与预算、硬 Gate、`## Collaboration & delegation`（队友协作/强弱模型经济性/载体/委派/Team 驱动/审查门）、`## Execution & runtime discipline`、路由表 | 具体工具参数、具体交付形态、本机私有模型/路径 |
| **按需 · 交付**（技能）       | 随包：[delivery](../../packages/kagari/presets/kagari/skills/delivery/SKILL.md)         | 载体选型与 `L0 → L1 → L2` 编排、六字段 brief、10m 进度巡检、双轴审查形态、spec/波次、会诊                                                                                                     | 改码细则、git 操作                            |
| **按需 · 开发**（技能）       | 随包：[dev-sop](../../packages/kagari/presets/kagari/skills/dev-sop/SKILL.md)           | 扁平 5 文件：选路、通用工程纪律、`engineering` / `tdd` / `debugging` / `evidence`                                                                                                             | 审查判据（宪法）、派发形态（`delivery`）      |
| **按需 · 远程**（技能）       | 随包：[remote-ops](../../packages/kagari/presets/kagari/skills/remote-ops/SKILL.md)     | `bash` 本地/远端/tmux/单脚本、`job_spawn`+`job_input` PTY、`job_output(wait/match)`、断线恢复                                                                                                 | 远程安全门禁（宪法 `## Remote execution`）    |

**为什么宪法与纪律分开**：政策可移植，机制随工具面演进。宪法里的「什么时候该用任务板、什么时候必须过双轴审查」对任何部署都成立；纪律里的「`job_output` 等待窗口 `1000..180000ms`、`wait_agent` 窗口 `10000..600000ms`」属于当前工具面事实。分开后调整工具参数不必动政策文。

**为什么形态留在技能里**：六字段 brief、波次交付、会诊协议、TDD/排障细则按需加载，避免把每轮常驻 prompt 撑大。同时宪法与纪律都按运行时层级裁剪：`L2 Worker` 自动省去面向用户与调度层的段落，节省超过 35% 的常驻字节。

## 派发与任务板

工单信封已于 2026-11-19 撤销（原记录在 `.agents/designs/20261118-work-order-contract.md`）。取而代之的是三层正交职责：

| 层         | 谁                              | 负责                                           |
| ---------- | ------------------------------- | ---------------------------------------------- |
| 任务板     | 宿主 Agent Teams                | 任务清单、owner、依赖、进度（durable，跨压缩） |
| 等待与收工 | `wait_agent` + 回合守卫         | 这一轮什么时候算结束                           |
| 派发       | `subagent({ prompt, task_id })` | persona + 后端路由 + 单次校验并绑定任务        |

任务绑定是一次原子调用：`team_task_create` → 就绪后 `subagent({ prompt, task_id })`（启动前校验 ready/unowned，创建后立刻 `reassign` 并返回 `taskRevision`）→ 收割后 Lead 用该 revision 显式 `team_task_update({ action: "complete", expected_revision })`。

## 一次任务怎么流过这三层

```text
用户请求
  │
  ├─ 宪法 · Workflow routing ───── 触发条件命中 → 先加载 skill 再动手
  │
  ├─ 宪法 · Collaboration & delegation ── 内联 / 单发 subagent / 舰队 / 团队任务板？
  │                                       支持 L0 → L1 → L2 多层级，受 maxDepth 约束
  │
  ├─ 派发 · subagent + role ────── persona 拼接 + provider/model/effort（或继承父路由）
  │                                （多步/跨仓 → 写进 spec 文件，prompt 只给路径）
  │
  ├─ 观测 · 结算 + 三阶段巡检 ──── 结算 notice 唯一通道；wait_agent 只回状态（10s–10m）；
  │                                10m 提醒后 list_agents({ agent }) 看增量；仅流冻结 3m 自动取消
  │
  ├─ 宪法 + delivery · 双轴审查 ── 非平凡变更：同 turn 并派两席 fresh 审查者，互不可见，分歧即 finding
  │
  └─ 交付 ──────────────────────── 证据先行：子会话报告是线索，实际文件/diff/测试输出才是证据
```

代码类任务在实现阶段进入 `dev-sop`（选路、通用工程纪律与 4 份扁平子指南），需要多代理派发时回到 `delivery`，Git/PR 流程走 `git-workflow`，远程主机与交互式作业走 `remote-ops`。

## Agent Teams 的角色

kagari 的 bundle 在会话创建时打开 Agent Teams（`defaultEnabled: true`）：

- 任务板工具在根会话与协调层可用，`L2 Worker` 不注入 Team 调度规则；
- 任务板是**协调状态**，不是第二个调度器：建任务不启动任何东西，`subagent({ prompt, task_id })` 才开始执行，完成必须显式 `team_task_update`；
- 宪法 `### Carriers` 的准入判据决定要不要建任务；单个子会话、只读侦察、主线程自己能跟住的工作不需要建任务；
- `write_scopes` 是建议不是文件锁。

关掉 Teams 的会话仍能工作：纪律里的 `## Team coordination` 整段不组装，协作用 `subagent` + `list_agents` 就够。

## 双轴审查：谁审、审什么

判据的 home 是宪法 `### Review gate`：适用线、双轴语料、独立性、合并规则、降级披露与时机都在那里。本表只列载体分工：

| 轴   | 角色                    | 看什么                                                                     | 典型 finding                             |
| ---- | ----------------------- | -------------------------------------------------------------------------- | ---------------------------------------- |
| 契约 | `reviewer`              | 变更是否满足 spec/任务书、有没有把 MUST 弱化成建议、有没有未声明的行为变化 | 验收标准没实现；声明「已完成」但没有证据 |
| 质量 | `code-quality-reviewer` | 结构、可维护性、测试是否真能捕获退化、文档是否单一 home                    | 测试只断言字符串；同一规则写在两处       |

- 两个审查者在同一 turn 并派，有跨模型/AgentPort 配置时分派到不同模型/provider；都读实际状态，不读实现摘要。
- 结论四态：`APPROVED` / `APPROVED_WITH_NOTES` / `CHANGES_REQUIRED` / `BLOCKED`；修复后派 **fresh** reviewer 复审，不复用旧审查会话。
- PR 侧的审查与合并闭环在 `git-workflow`（`pr-review.md`）。

## 改哪一层、跑什么门禁

| 想改的东西                                                                    | 改这里                                                                      | 门禁                                                         |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 原则、四类拓扑、硬 Gate、协作/模型经济性/审查门、调度机制、任务板驱动、路由表 | `packages/kagari/presets/kagari/plugins/constitution/index.js`              | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs` |
| 交付形态、brief、波次、会诊                                                   | `packages/kagari/presets/kagari/skills/delivery/`                           | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs` |
| 开发流程与 4 份工程/TDD/排障/证据指南                                         | `packages/kagari/presets/kagari/skills/dev-sop/`                            | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs` |
| 远程执行、后台作业与交互式 PTY 指南                                           | `packages/kagari/presets/kagari/skills/remote-ops/`                         | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs` |
| 等待状态、三阶段监护、回合守卫                                                | `packages/kagari/presets/kagari/plugins/agent-wait/`、`plugins/turn-guard/` | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs` |

统一宪法与随包技能均有自动化锚点、分层字节预算、防腐败门禁、退休名称与断链检查（`packages/kagari/tests/constitution.test.mjs`、`packages/kagari/tests/skills.test.mjs`、`packages/kagari/PROMPT_ARCHITECTURE.md`）。
