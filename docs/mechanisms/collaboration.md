# 协作与开发流程

状态：已接受；2026-11-18 起，协作规则从技能层收进预设提示词，并由一份合并后的 `delivery` 技能承载形态；同日起派发补贴一张工单信封。

## 只有两层

协作不是一件独立的事，它是「谁来做、按什么规矩做、怎么证明做对了」三件事叠在一起。切分只有一个真正的分界：**每轮都要用的判断**留在常驻层，**任务到了才用的形态**按需加载。

| 层                  | 文件                                                                                    | 管什么                                                                  | 不管什么                              |
| ------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------- |
| **常驻** · 宪法     | `packages/kagari/presets/kagari/plugins/constitution/index.js`（`kagari:constitution`） | 原则、硬 Gate、协作与委派政策、载体判据、审查义务、路由表               | 具体工具参数、具体交付形态            |
| **常驻** · 纪律     | `packages/kagari/presets/kagari/plugins/discipline/index.js`（`kagari:discipline`）     | 调度机制：异步优先、不轮询、等待上限、任务板驱动、会话复用              | 政策判断（它只服从宪法）              |
| **按需** · delivery | `nolanho-harness` 的 `skills/delivery/`                                                 | 载体怎么定、brief 怎么写、怎么观测与回收、双塔怎么跑、spec 与波次、会诊 | 代码怎么写、git 怎么操作              |
| **按需** · dev-sop  | `nolanho-harness` 的 `skills/dev-sop/`                                                  | 问题分类、路由、领域细则、验证 gate、TDD 与审查载体                     | 一次派发的组织方式（那是 `delivery`） |

宪法与纪律是同一个概念层的两段，不是一个新层：政策可移植，机制不可移植——「什么时候该用任务板」对任何装了 kagari 的人都成立，「`wait_agent` 下限 300000ms、上限 3600000ms」是这套工具面的事实。分成两个 section 只是为了让换工具时不必动政策文。

| 层       | 文件                                                                                    | 管什么                                                                     | 不管什么                              |
| -------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------- |
| 宪法     | `packages/kagari/presets/kagari/plugins/constitution/index.js`（`kagari:constitution`） | 原则、硬 Gate、协作与委派政策、载体判据、审查义务、路由表                  | 具体工具参数、具体交付形态            |
| 调度纪律 | `packages/kagari/presets/kagari/plugins/discipline/index.js`（`kagari:discipline`）     | 调度机制：异步优先、不轮询、等待上限、任务板驱动、会话复用                 | 政策判断（它只服从宪法）              |
| 交付形态 | `delivery` 技能（另一仓库 `nolanho-harness` 的 `skills/delivery/`）                     | 载体怎么定、brief 怎么写、怎么观测与回收、双塔怎么跑、spec 与波次、会诊    | 代码怎么写、git 怎么操作              |
| 开发流程 | `dev-sop` 技能                                                                          | 问题分类、路由（直接/设计-执行/完整）、领域细则、验证 gate、TDD 与审查载体 | 一次派发的组织方式（那是 `delivery`） |

**为什么宪法与纪律要分开**：政策会被不同部署接受，机制不会。宪法里的「什么时候该用任务板」对任何装了 kagari 的人都成立；纪律里的「`wait_agent` 下限 300000ms、上限 3600000ms」是这套工具面的事实。两者混在一起，改工具参数就得动政策文。

**为什么形态留在技能里**：brief 六字段、波次脚本、会诊流程这些东西一天用不到几次，但一用就要写满一屏。常驻层只留「什么时候用、用了必须承担什么」，形态按需加载。

## 派发：工单是信封

一次派发带一张工单：`goal`、逐条带验证方式的 `acceptance`、`writeSet`、`risk`，子会话收到的第一段 prompt 是身份卡。闸门只有两道——**开单**（缺目标/验收/风险不派）与**交付**（无报告或 `complete` 却没有 `verification` 不算完成），审查数量由 `risk` 决定（`low` 1 / `normal` 2 / `high` 3，审查单自身豁免）。

工单不是组织形态：`role` 仍然只是一段可复用的长 prompt 加执行默认值。组织形态是三条结构事实——派发权单点（只有根会话能 `subagent`、写任务板、发单）、交付契约（子代理输入订单、输出报告与环境效果）、计划面与执行面分离（任务板管「有哪些活」，工单管「这一趟谁去、怎么算完」）。

存储是 kagari 自己的文件（`$DSH_HOME/kagari/orders/<sessionId>/`），因为预设插件无法追加宿主的 `plugin:` 记录。Web 的「工单」页签从本会话的工具流量重建订单，只读；子会话经订单文件发的评论要等一次 `order_list` 快照才会出现。

## 一次任务怎么流过这两层

```text
用户请求
  │
  ├─ 宪法 · Workflow routing ── 触发条件命中 → 先加载 skill 再动手
  │
  ├─ 宪法 · Carriers ───────── 内联 / 单发 spawn / 舰队 / 团队任务板？
  │                              判据：独立性、写集冲突、依赖链、跨轮存活、可视性
  │
  ├─ 工单 · 派发契约 ───────── goal + 验收 + 写集 + risk；子会话先读身份卡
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

| 轴   | 角色                    | 看什么                                                                     | 典型 finding                             |
| ---- | ----------------------- | -------------------------------------------------------------------------- | ---------------------------------------- |
| 契约 | `reviewer`              | 变更是否满足 spec/任务书、有没有把 MUST 弱化成建议、有没有未声明的行为变化 | 验收标准没实现；声明「已完成」但没有证据 |
| 质量 | `code-quality-reviewer` | 结构、可维护性、测试是否真能捕获退化、文档是否单一 home                    | 测试只断言字符串；同一规则写在两处       |

- 两个审查者同批派、互不看对方结论；都读实际状态，不读实现摘要。
- 作者不得自审：作者跑一遍检查不等于 gate 通过。
- 结论四态：`APPROVED` / `APPROVED_WITH_NOTES` / `CHANGES_REQUIRED` / `BLOCKED`；`CHANGES_REQUIRED` 修完派 **fresh** reviewer，不追认。
- 只能跑一轴要披露「单塔」；两轴同模型要披露「单模型双塔」。

## dev-sop 的位置

`dev-sop` 回答「这次代码变更怎么算做完」：问题分类 → 路由（直接 / 设计-执行 / 完整）→ 领域细则（前端 / 后端 / 基础设施 / 依赖 / 架构 / 调试 / TDD / 证据 / GitHub / 注释 / 文档）→ 验证 gate。

它不回答「该不该派」「派给谁」「报告怎么读」——那是 `delivery` 与宪法的事。两者的接缝有三处：

1. **实现**：`dev-sop` 的执行纪律（读变更面、最小变更、跑最窄验证、核 diff）由实际执行者遵守，无论执行者是主线程还是 `implementer`。
2. **审查**：`dev-sop` 判「要不要过双塔、什么档位必须过」；具体两个轴怎么跑、fresh 复审几轮在 `delivery` 与 `git-workflow` 技能的 `pr` 篇。
3. **spec**：`dev-sop` 的设计-执行与完整路由需要 spec；spec 的契约形态与恢复协议在 `delivery` 技能的 `spec` 篇，多 spec 的波次在 `delivery` 的 §5。

## 改哪一层、跑什么门禁

| 想改的东西                      | 改这里                                                                        | 门禁                                                                |
| ------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 原则、硬 Gate、载体判据、路由表 | `packages/kagari/presets/kagari/plugins/constitution/index.js`                | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs`        |
| 调度机制、等待姿态、任务板驱动  | `packages/kagari/presets/kagari/plugins/discipline/index.js`                  | 同上                                                                |
| 交付形态、brief、波次、会诊     | `nolanho-harness` 的 `skills/delivery/`                                       | `check-skills.py`、`pytest tests`、`workbench.py sync --target dsh` |
| 工单字段、闸门、帖子、视图      | `packages/kagari/presets/kagari/plugins/orders/`、`packages/kagari/client.js` | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs`        |
| 开发流程与领域细则              | `nolanho-harness` 的 `skills/dev-sop/`                                        | 同上                                                                |

宪法与技能正文都有测试锚点：改条款要同步改锚点，否则测试会红——这是刻意的，锚点表本身就是「这条规则还在」的台账。

## 三个已知的取舍

- **常驻层变大一倍**：宪法从 12 KB 涨到 17.6 KB，代价是每个会话（含子代理）多带一份；换来的是载体、审查、观测、语言、表达这些每轮都要用的判断不必再去加载技能。
- **技能数量减少**：`combined-fleet` + `collective-intel` + `orchestration` 合并为 `delivery`；`expression` 折进宪法。少一层路由跳转，代价是 `delivery` 一份文件比原来单份大。
- **工单只做信封**：它管承诺与状态，不管组织形态；角色分类、席位、编制这些说法都在评审中被删掉了，因为它们只是把「一段可复用 prompt」换了名字。
- **写集不拦截**：`bash` 与外部 AgentPort 子会话都能绕过文件工具，所以越界靠交付时的 diff 记录暴露，由审查者判断。
- **codex 与 dsh 分叉**：`rules/codex` 下的 AGENTS.md 独立维护，不再与 dsh 对拍；`orchestration`、`expression` 仍部署给 codex，dsh 不再部署。
