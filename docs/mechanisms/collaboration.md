# 协作与开发流程

状态：已接受；2026-11-18 起，协作规则从技能层收进预设提示词，并由一份合并后的 `delivery` 技能承载形态。2026-11-19：派发补贴的工单信封已撤销。2026-11-22：双轴审查的判据收进宪法，`dev-sop` 随包自带、与另一仓库断开。

## 只有两层

协作不是一件独立的事，它是「谁来做、按什么规矩做、怎么证明做对了」三件事叠在一起。切分只有一个真正的分界：**每轮都要用的判断**留在常驻层，**任务到了才用的形态**按需加载。

| 层                  | 文件                                                                                    | 管什么                                                                                | 不管什么                         |
| ------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------- |
| **常驻** · 宪法     | `packages/kagari/presets/kagari/plugins/constitution/index.js`（`kagari:constitution`） | 原则、持久与预算、硬 Gate、协作与委派政策、载体判据、审查义务、记录与汇报政策、路由表 | 具体工具参数、具体交付形态       |
| **常驻** · 纪律     | `packages/kagari/presets/kagari/plugins/discipline/index.js`（`kagari:discipline`）     | 调度机制：异步优先、不轮询、等待上限、任务板驱动、会话复用                            | 政策判断（它只服从宪法）         |
| **按需** · delivery | `nolanho-harness` 的 `skills/delivery/`                                                 | 载体怎么定、brief 怎么写、怎么观测与回收、双塔怎么跑、spec 与波次、会诊               | 代码怎么写、git 怎么操作         |
| **按需** · dev-sop  | 随包：[dev-sop](../../packages/kagari/presets/kagari/skills/dev-sop/SKILL.md)           | 问题分类、路由、领域细则、TDD 与执行纪律                                              | 判据（宪法）、形态（`delivery`） |

宪法与纪律是同一个概念层的两段，不是一个新层：政策可移植，机制不可移植——「什么时候该用任务板」对任何装了 kagari 的人都成立，「`wait_agent` 下限 300000ms、上限 3600000ms」是这套工具面的事实。分成两个 section 只是为了让换工具时不必动政策文。

| 层       | 文件                                                                                    | 管什么                                                                                | 不管什么                             |
| -------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------ |
| 宪法     | `packages/kagari/presets/kagari/plugins/constitution/index.js`（`kagari:constitution`） | 原则、持久与预算、硬 Gate、协作与委派政策、载体判据、审查义务、记录与汇报政策、路由表 | 具体工具参数、具体交付形态           |
| 调度纪律 | `packages/kagari/presets/kagari/plugins/discipline/index.js`（`kagari:discipline`）     | 调度机制：异步优先、不轮询、等待上限、任务板驱动、会话复用                            | 政策判断（它只服从宪法）             |
| 交付形态 | `delivery` 技能（另一仓库 `nolanho-harness` 的 `skills/delivery/`）                     | 载体怎么定、brief 怎么写、怎么观测与回收、双塔怎么跑、spec 与波次、会诊               | 代码怎么写、git 怎么操作             |
| 开发流程 | `dev-sop` 技能（随包）                                                                  | 问题分类、路由（直接/设计-执行/完整）、领域细则、TDD 与执行纪律                       | 判据（宪法）、派发形态（`delivery`） |

**为什么宪法与纪律要分开**：政策会被不同部署接受，机制不会。宪法里的「什么时候该用任务板」对任何装了 kagari 的人都成立；纪律里的「`wait_agent` 下限 300000ms、上限 3600000ms」是这套工具面的事实。两者混在一起，改工具参数就得动政策文。

**为什么形态留在技能里**：brief 六字段、波次脚本、会诊流程这些东西一天用不到几次，但一用就要写满一屏。常驻层只留「什么时候用、用了必须承担什么」，形态按需加载。

## 派发：工单已撤销（2026-11-19）

工单信封曾要求每次派发带 `goal` / `acceptance` / `writeSet` / `risk`，并有两道闸门。撤销的理由：`acceptance.verify` 只校验非空字符串、从不执行，所以「声明即执行」是空头承诺；真实使用中也没有出现依赖它的迹象。原设计记录保留在 `.agents/designs/20261118-work-order-contract.md` 与 `.specs/work-order/`。

取而代之的是三层各管一件事：

| 层         | 谁                      | 负责                                           |
| ---------- | ----------------------- | ---------------------------------------------- |
| 任务板     | 宿主 Agent Teams        | 有哪些活、owner、依赖、进度（durable，跨压缩） |
| 等待与收工 | `wait_agent` + 回合守卫 | 这一轮什么时候算结束                           |
| 派发       | `subagent`              | persona + 后端路由 + 起 activation             |

绑定是两步：`team_task_create` → `subagent` → `team_task_update(reassign, owner: <返回的名字>)`，完成由 Lead 收割后 `complete`。

## 一次任务怎么流过这两层

```text
用户请求
  │
  ├─ 宪法 · Workflow routing ── 触发条件命中 → 先加载 skill 再动手
  │
  ├─ 宪法 · Carriers ───────── 内联 / 单发 spawn / 舰队 / 团队任务板？
  │                              判据：独立性、写集冲突、依赖链、跨轮存活、可视性
  │
  ├─ 派发 · role 路由 ─────── persona 自动拼接 + provider/model/effort
  │                              （跨会话/跨仓库 → 写成文件，prompt 只给路径）
  │
  ├─ discipline · 观测 ─────── 结算只到一次；list / peek / 心跳判活；不轮询；interrupt 回收
  │
  ├─ 宪法 + delivery · 审查 ── 非平凡变更：两轴 fresh reviewer，互不可见，分歧即 finding
  │
  └─ 交付 ─────────────────── 证据先行：子会话报告是线索，实际状态才是结论
```

代码类任务在「实现」这一步进入 `dev-sop`：它决定这次变更算直接改、设计-执行还是完整流程，选定领域细则与验证 gate。`dev-sop` 需要派活时回到 `delivery` 拿形态，需要多 spec 时用 `delivery` 的 `spec.md` 与波次节——两条流程在「谁实现、怎么验」处交汇，但各自不复制对方的判据。

## Agent Teams 的角色

kagari 的 bundle 在会话创建时打开 Agent Teams（`defaultEnabled: true`）。这意味着：

- 任务板工具在**每个**根会话里都可用，子会话通过 `rootOf` 继承根的模式；
- 任务板是**协调状态**，不是第二个调度器：建任务不启动任何东西，`subagent({ task_id })` 才开始执行，完成必须显式 `team_task_update`；
- 宪法 `Carriers` 的准入判据（共享写风险、`blockedBy` 链、跨轮存活、所有者可视）决定要不要建任务；单个子会话、只读侦察、主线程自己能跟住的工作不需要任务；
- 任务板只在根会话写；`write_scopes` 是建议不是文件锁。

关掉 Teams 的会话仍能工作：纪律里的 Team 段整段不组装，协作用 `subagent` + `list_agents` 就够。

## 双塔审查：谁审、审什么

判据的 home 是宪法 `### Review gate`：适用线、两个轴与各自语料、合并规则、降级披露、时机都在那里。本表只回答「派谁、看什么」。

| 轴   | 角色                    | 看什么                                                                     | 典型 finding                             |
| ---- | ----------------------- | -------------------------------------------------------------------------- | ---------------------------------------- |
| 契约 | `reviewer`              | 变更是否满足 spec/任务书、有没有把 MUST 弱化成建议、有没有未声明的行为变化 | 验收标准没实现；声明「已完成」但没有证据 |
| 质量 | `code-quality-reviewer` | 结构、可维护性、测试是否真能捕获退化、文档是否单一 home                    | 测试只断言字符串；同一规则写在两处       |

- 两个审查者同批派；都读实际状态，不读实现摘要。互不可见与「作者不自审」是宪法 `### Review gate` 的条款，这里不重复。
- 结论四态：`APPROVED` / `APPROVED_WITH_NOTES` / `CHANGES_REQUIRED` / `BLOCKED`；`CHANGES_REQUIRED` 修完派 **fresh** reviewer，不追认。
- 降级（单塔 / 单模型双塔 / 非独立自检）怎么披露以宪法为准；本表只列载体。

## dev-sop 的位置

`dev-sop` 回答「这次代码变更怎么算做完」：问题分类 → 路由（直接 / 设计-执行 / 完整）→ 领域细则（前端 / 后端 / 基础设施 / 依赖 / 架构 / 调试 / TDD / 证据 / GitHub / 注释 / 文档）→ 验证 gate。

它不回答「该不该派」「派给谁」「报告怎么读」——那是 `delivery` 与宪法的事。两者的接缝有三处：

1. **实现**：`dev-sop` 的执行纪律（读变更面、最小变更、跑最窄验证、核 diff）由实际执行者遵守，无论执行者是主线程还是 `implementer`。
2. **审查**：宪法 `### Review gate` 判「要不要过双塔、怎么算过」；`dev-sop` 只负责按路由进入审查；两个轴怎么跑、fresh 复审几轮在 `delivery` 与 `git-workflow` 的 `pr` 篇。
3. **spec**：`dev-sop` 的设计-执行与完整路由需要 spec；spec 的契约形态与恢复协议在 `delivery` 技能的 `spec` 篇，多 spec 的波次在 `delivery` 的 §5。

## 改哪一层、跑什么门禁

| 想改的东西                                      | 改这里                                                                      | 门禁                                                                |
| ----------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 原则、硬 Gate、载体判据、审查 gate 判据、路由表 | `packages/kagari/presets/kagari/plugins/constitution/index.js`              | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs`        |
| 调度机制、等待姿态、任务板驱动                  | `packages/kagari/presets/kagari/plugins/discipline/index.js`                | 同上                                                                |
| 交付形态、brief、波次、会诊                     | `nolanho-harness` 的 `skills/delivery/`                                     | `check-skills.py`、`pytest tests`、`workbench.py sync --target dsh` |
| 等待状态、回合守卫                              | `packages/kagari/presets/kagari/plugins/agent-wait/`、`plugins/turn-guard/` | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs`        |
| 开发流程与领域细则                              | `packages/kagari/presets/kagari/skills/dev-sop/`                            | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs`        |

宪法与技能正文都有测试锚点：改条款要同步改锚点，否则测试会红——这是刻意的，锚点表本身就是「这条规则还在」的台账。

## 三个已知的取舍

- **常驻层变大**：宪法在 2026-11-18 收进常驻层时从 12 KB 涨到 17.6 KB（当日数字；当前规模由 `packages/kagari/tests/constitution.test.mjs` 的字节预算守），代价是每个会话（含子代理）多带一份；换来的是载体、审查、观测、语言、表达这些每轮都要用的判断不必再去加载技能。
- **技能数量减少**：`combined-fleet` + `collective-intel` + `orchestration` 合并为 `delivery`；`expression` 折进宪法。少一层路由跳转，代价是 `delivery` 一份文件比原来单份大。
- **派发不再带信封**：承诺与验收交给审查者读变更，组织状态交给任务板；工单那层被证明是空闸门，已撤销。
- **写集不拦截**：`bash` 与外部 AgentPort 子会话都能绕过文件工具，所以越界靠交付时的 diff 记录暴露，由审查者判断。
- **codex 与 dsh 分叉**：`rules/codex` 下的 AGENTS.md 独立维护，不再与 dsh 对拍；`orchestration`、`expression` 仍部署给 codex，dsh 不再部署。
