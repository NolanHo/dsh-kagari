<h1 align="center">dsh-kagari</h1>

<p align="center">
  DeepSeek Harness 的<strong>会话调度层 Agent preset</strong>：把会话当持久数据，用五个操作面调度，按事实交付
</p>

<p align="center">
  <a href="../../LICENSE"><img alt="License Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="package.json"><img alt="Node ^22.19.0 || >=24.0.0" src="https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24-339933?logo=node.js&amp;logoColor=white"></a>
  <a href="package.json"><img alt="DSH 0.2.2-rc.5" src="https://img.shields.io/badge/DSH-0.2.2--rc.5-4B32C3"></a>
  <a href="https://github.com/NolanHo/dsh-kagari"><img alt="GitHub" src="https://img.shields.io/badge/repo-GitHub-181717?logo=github&amp;logoColor=white"></a>
</p>

<p align="center">
  <a href="#这是什么">是什么</a> ·
  <a href="#能力地图">能力地图</a> ·
  <a href="#模型面">模型面</a> ·
  <a href="#调度准则">调度准则</a> ·
  <a href="#审查与模型">审查</a> ·
  <a href="#安装">安装</a> ·
  <a href="#配置在哪">配置</a> ·
  <a href="#边界与未实现">边界</a> ·
  <a href="#验证状态">验证</a> ·
  <a href="#开发">开发</a>
</p>

## 这是什么

kagari（篝火）是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）上的一个 **agent preset**——不是 host 插件，不是技能包，也不是插件集合。

> _名字取自 Key 的《Rewrite》Moon 线的女主角「篝」（かがり）：月球上的「键」把地球文明放进箱庭里反复演算，推演无数种可能，只为找到一条人类与星球都不会毁灭的路，以及能说服她的「美好记忆」。_
>
> _“Bon Voyage, humanity.”_ —— Kagari，Moon 线结尾

它只主张几件事：

- **会话是持久数据，不是短生命周期的进程。** 模型按 id 寻址会话，调度器决定何时物化、何时释放；结论文本来自子会话自己的原文。
- **结算恰好到达一次。** 调度器负责送达：一条通知，或一次显式收割。
- **退出权属于 owner。** 计划能不能开工，不由模型自己宣布。

### 与谁为邻

| 邻居                                                     | 关系                                                                                                                                                            |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DSH 本体                                                 | 提供 session log、inbox、compaction、jobs、skills、spawn provider；kagari 只做组合，不重造                                                                      |
| `packages/agentport`（本仓库）                           | external 子会话的 provider；同仓库的独立子包，只用 internal 角色可以不装                                                                                        |
| [dsh-apollo](https://github.com/Menghuan1918/dsh-apollo) | 同源的另一支：插件集合与工程预设；思想互相借鉴，实现独立                                                                                                        |
| 角色与技能                                               | 随包分发：角色正文、宪法与 7 个通用技能（`dev-sop` / `delivery` / `code-search` / `git-workflow` / `remote-ops` / `search-sop` / `skill-search`）均在本仓库维护 |

机制的总体分层、ownership 和运行时数据流见
[docs/architecture.md](../../docs/architecture.md)：
[execution/jobs](../../docs/mechanisms/execution-and-jobs.md) ·
[subagents](../../docs/mechanisms/subagents.md) ·
[watchdog](../../docs/mechanisms/watchdog.md) ·
[waiting/scheduling](../../docs/mechanisms/waiting-and-scheduling.md) ·
[context/compaction](../../docs/mechanisms/context-and-compaction.md)。

## 能力地图

| 能力             | 做什么                                                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 命令准入         | forbidden 直接拒跑；held 注册成 job 等释放（释放必须写理由）；规则可带 `unless` 豁免远端命令；判定同时供等待探针复用                                                                                    |
| Job 观测         | 每个 job 注册即有策略：内容、停滞、超期；模型可通过 `bash expect` 声明预期，没有独立 watchdog 工具                                                                                                      |
| 子代理结算       | 结算 notice 是唯一内容通道；`wait_agent` 只回状态；回合守卫让父会话带着在途子代理时收不了工                                                                                                             |
| 定时任务         | `schedule_create` / `schedule_edit` / `schedule_list` / `schedule_view`：到点由宿主恢复会话并投递；一次性与周期任务都持久保存                                                                           |
| 可交互 job       | `job_spawn` 起一个本地 PTY（runner 连接时）或远程 PTY / 管道进程，`job_input` 支持普通文本、原始控制字节与 EOF；输出与终止仍用 `job_output` / `job_kill`                                                |
| 作业输出与等待   | `kagari-jobs` 提供 `job_output` / `job_list` / `job_kill`：`job_output` 兼具增量读取与事件驱动的 `wait`/`match` 等待（1s–3m），已结算未匹配立刻返回                                                     |
| 统一 `bash`      | 收敛本地命令、inline Python/Node（`language` + `code`，落自动清理 scratch 文件并走预装解释器）、单脚本（`script` + `args`）与远程主机（`host` / `tmux`），统一 60s 前台转后台生命周期                   |
| 三阶段卡死监护   | 统一监护 Native 与 AgentPort 子代理的 `llm-wait` / `llm-stream` / `tool:<name>` 三阶段：等待与工具阶段每 10m 提醒父代理不强杀，仅 `llm-stream` 冻结 3m 自动取消                                         |
| Plan 模式        | 模型不能退出；owner 的 `/go` 退出并授权执行；goal 的 objective 带 spec 路径，不确定时回读契约而非相信记忆；worklog 为 append-only（owner 回溯与审计）                                                   |
| 长期目标         | `dsh-better-goal` 提供域；`pause` 走 60s 用户依赖审查，`complete` 走 600s 只读证据审查；轮次上限由宿主固定，续跑提示不把轮次写进模型上下文                                                              |
| PTC 等待豁免     | `dsh-better-ptc` 单例服务在等待工具运行期间暂停 `run_code` wall-clock deadline，覆盖 `exit_plan_mode`、`ask_user_question`、`wait_agent` 与 `job_output`                                                |
| 24/7 提问交互    | `dsh-better-ask-user` 覆写 `ask_user_question` 与 Web 提问卡片：120s 输入续期倒计时；普通提问到期保持 pending（`native`），Goal 运行期到期采用带标记的默认选项（`default`）；计划审批与人工授权始终手动 |
| Workflow / Ralph | 两者都以宿主配置值 `provider: spawn` 作为执行后端                                                                                                                                                       |
| 压缩             | 自动压缩用 shipped 引擎；kagari 会话里的手动 `/compact` 带持久目标                                                                                                                                      |
| 技能             | 目录与按需加载；7 个通用工作流技能随包自带，支持可选 `onDemand: true` frontmatter，宿主环境按需补充私有技能                                                                                             |

### 同源：dsh-apollo

[dsh-apollo](https://github.com/Menghuan1918/dsh-apollo) 与本仓库同源：两支都在 DSH 上把工程工作流做成 preset，并在同一组问题上互相借鉴思想——

| 问题       | dsh-apollo 的答案                                                  | kagari 的答案                                                                          |
| ---------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| 工程纪律   | `eng` / `eng-ptc` 预设内置                                         | 合并单一 `kagari-constitution` + `PROMPT_ARCHITECTURE.md` + `delegation.waitByDefault` |
| 子代理调度 | better-subagent：CLI 子代理、`wait_subagent`、运行中守卫、模型分档 | 五操作面、`subagent`/`wait_agent`、admission                                           |
| 压缩       | better-compact：native / goal / handoff 三种模式                   | 用 better-compact 的 goal 模式（自动与手动同规则），配置在 profile 的伴随行            |
| 长期目标   | better-goal：目标、暂停、轮数策略                                  | `dsh-better-goal` 行：单一 `goal` 工具、`/goal`、宿主固定的轮次上限                    |

两边实现独立，但 kagari 复用同一族的四个插件作为依赖（`dsh-better-goal` 提供目标域、`dsh-better-compact` 提供压缩引擎、`dsh-better-ptc` 提供 PTC deadline 豁免单例、`dsh-better-ask-user` 提供 24/7 提问等待与卡片）；它们不共享 kagari 的代码，装在同一 profile 时保留上游规范行 id。

```mermaid
flowchart TB
    B["bundle<br/>kagari · better-compact engine · better-goal"] --> R["agent preset：kagari"]
    R --> O["官方行<br/>文件 · 执行 · jobs · skills · plan · 压缩"]
    R --> K["kagari 插件<br/>调度 · 准入 · 观测 · 等待 · 监护"]
    O --> S["子会话"]
    K --> S
    S --> I["internal<br/>native spawn / fork"]
    S --> E["external<br/>AgentPort runtime"]
    A["packages/agentport"] -. provider .-> E
    P["dsh-apollo"] -.->|同源 · 互相借鉴| K
```

## 模型面

| 操作              | 一句话                                                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subagent`        | 创建子会话并投递首条消息；进入 final 状态时推一条结算通知                                                                                                        |
| `send_message`    | 按 id 投递；运行中的子会话可以用 `parent` 回话                                                                                                                   |
| `wait_agent`      | 阻塞到任一目标结束，每个 child 一行状态（`done` / `timed_out` / `not_started` / `ended_earlier` / `unconfirmed`）；不回原文                                      |
| `interrupt_agent` | 中止当前回合并保留队列，会话仍可寻址                                                                                                                             |
| `list_agents`     | 枚举子会话目录（含外部 AgentPort 子会话）并展示实时阶段；传入 `agent` 时返回自上次检查以来的只读增量进度摘要（文本/思考/工具增量、近期工具、状态注记与输出尾片） |

子会话的原文只有一条通道：结算 notice。`wait_agent` 只回答「谁结束了、结束得怎么样」，不复制、不重述，因此不存在重复清算。工具的全部参数与判定细节以运行时的工具描述为准（`src/plugins/`）。

## 宪法层

preset 注入唯一一条政策与调度纪律 section（`kagari:constitution`，`order: 1`，常量定义在 `src/plugins/lib/sections.ts`），并在组装阶段自动剥离 DSH 通用的 `harness:identity` 句；架构约束、单归属表与防腐败门禁见 [PROMPT_ARCHITECTURE.md](./PROMPT_ARCHITECTURE.md)。

| 段                 | section name          | 职责                                                                                                                                                                                                       |
| ------------------ | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 统一宪法与调度纪律 | `kagari:constitution` | 可移植共性：四类身份拓扑（L0/L1/L2 + Sidecar）、原则与坚持预算、硬 Gate、协作/队友/模型经济性/防失真边界、Agent Teams 驱动、双轴审查门、向上协作与并行提议（L2）、异步/作业/工具纪律、表达形态、任务路由表 |

每一节内部的小节清单以插件正文为准，`tests/constitution.test.mjs` 的锚点表逐个守住它们。

宪法按**显式四类运行时拓扑**（`src/plugins/lib/tier.ts`）裁剪：`root`（L0）、`coordinator`（L1，角色或参数显式声明）、`worker`（L2，子代理默认，隐藏 `subagent` 并通过 `PARALLEL_SUGGESTION:` 向上提议并行）、`sidecar:inspector`（只读监察型 Sidecar，如 `kagari-goal-review`，复用 L0 前缀保 KV-Cache）与 `sidecar:infra`（基础设施型 Sidecar，如 `dsh-mnemon`，自动剥离宪法与 `persona-prefix`）。

外部 AgentPort 子代理（`codex` / `omp` / `claude`）遵循**能走 system 就走 system（`appendSystemPrompt`）、不支持则自动降级拼到 user prompt 顶部**的规则，无论角色配置 `system`、`appendSystem` 还是 `user` 均完整送达、绝不静默丢弃；模型族默认 harness 由 `modelHarnessDefaults`（如 `deepseek-*` → native、`gpt-*` → `agentport:codex`）与 `modelRoutes` 共同决定。

宪法随包发布，所以每个 kagari 会话（主会话与子代理、任意 workspace）都常驻持有，不依赖本机是否部署了全局 `AGENTS.md`。

**它不装什么**：本机绝对路径、私有知识库、外部账号与服务、默认语言、包管理器与工具别名——这些属于 workspace 指令。`tests/constitution.test.mjs` 按形状守这条边界（路径、endpoint、端口、账号名、CJK、字节预算）。

**字节预算**：上限由 `tests/constitution.test.mjs` 守。它只在常驻层新增可移植政策时移动，移动时要在该测试的注释与本次变更的记录里写明原因。以政策性为主的小节还可以用摘要钉住正文（目前是 `Persistence and budget` 的 `PERSISTENCE_SHA256`；裁掉首尾空白后求 sha256，内部缩进与换行都算）：改它的正文必须同步更新常量，否则测试红。

**跨引用单向**：常驻层可以指向 skill，skill 之间不互相指路；路由的唯一 home 是宪法里的 `Workflow routing` 表。

## 调度准则

- **异步优先**：派完继续做不依赖它的事；真依赖结果时才 `wait_agent` / `job_output`。
- **不轮询**：要等外部状态就把它起成后台作业，等 completion notice；`sleep N` + 探针循环、重复后台命令都是错的等待方式。
- **按事实交付**：子会话的原文就是事实；不把别的 agent 的结论当成自己的观察。
- **派活用五段 brief**：`GLOBAL GOAL / ACCEPTANCE / CONSTRAINTS / SCOPE / INTERACTION`；歧义、与全局目标冲突或需要扩大范围时，用 `send_message` 报 `QUESTION:` / `CONFLICT:`，不静默猜。
- **独立才并行**：先经你手塑形的结果没有价值——测试先行、子代理审查、调研侦察永远单独跑；不同模块的编写可以与自己并行。
- **会话复用优先**：同一 workspace 的后续任务，优先 `send_message` 复用已结算的会话。
- **中断是唯一的带外动作**：消息在步边界消费，`interrupt_agent` 立即生效且会话仍可寻址。

等待姿态只有一个开关：`delegation.waitByDefault`。它只改建议措辞，不改机制——`subagent` 仍立即返回，`wait_agent` 仍是显式调用。

长等待工具在 Web 里显示 elapsed：`wait_agent` 与 `job_output` 都保留 Host 的结构化 `DetailsRow` 卡片，由 DOM timer 装饰器（`src/client/job-timers.ts`）在运行中行头注入实时耗时；有显式 timeout 时显示 `elapsed / limit`，没有时只显示 elapsed，注入失败时保留原卡片并输出 `console.warn`。

Composer 的键盘统一走一条发送策略：Enter 只换行，Cmd/Ctrl+Enter 发送；两者不再分别对应 steer 和 follow，发送按钮与 Cmd/Ctrl+Enter 走同一条默认 follow（排队）路径。需要 steer 时在排队消息行上手动点插话发送。移动端的 GoalBar 收起时只保留阶段、轮次和动作，目标正文通过现有 chevron 展开，不再把操作挤到第二行。

`job_output` 的 `timeout_ms` 合法区间为 `1000..180000`（默认 `120000`），支持 `tail`（`1..2000` 行，原子推进游标并返回省略头），越界在调用开始前直接拒绝，不再静默截断；等待结束后，运行满 1 分钟的 job 会在结果末尾带 `[job ran …]` 或 `[job running …]`。`wait_agent` 的合法区间为 `10000..600000`（10 秒–10 分钟，默认 `300000ms`）；超过上限会在启动前报错，等待超过 1 分钟时结果补一个人类可读时长。

### 与 DSH Agent Teams 的边界

DSH 的 base bundle 提供 Agent Teams 服务和共享任务板；KAGARI 不注册独立的 `team:policy`，而是把 Team 规则直接固化在 `kagari:constitution` 的 `### Team coordination` 段落中，并对 L0（含老会话恢复）与 L1 永远启用。规则使用 kagari 的 `subagent` / `send_message` / `wait_agent` / `interrupt_agent` / `list_agents` 工具面——与 DSH 原生词汇一致。

两者职责不重叠：

- KAGARI 负责子会话生命周期、结算送达和结果收割。
- Team 负责任务的 owner、依赖、状态和共享视图。
- Team 的 `complete` 不是 KAGARI 的 settlement：它不会唤醒 owner，也不会结束 `wait_agent`。
- Team 假设成员共享工作目录；KAGARI 允许不同 `cwd` 或 AgentPort 远端会话，`writeScopes` 仍只是提示，不是文件锁。
- `worklog.md` 仍是 append-only 的长期审计；任务板是实时协调视图，不替代 worklog。
- compaction 会通过 `kagari-team-compaction` 把 active tasks 注入摘要；压缩后仍应调用 `team_task_list` 读取最新 revision。

Lead 先 `team_task_create`，任务就绪后单次调用 `subagent({ prompt, task_id })` 校验并绑定（返回 `taskRevision`），收割后再显式 `team_task_update({ action: "complete", expected_revision })` 完成，不会由 settlement 自动完成。推荐组合是：KAGARI 负责执行与等待，Team 只负责分工和进度；子会话的原话随 settlement notice 到达。

## 随包技能

有些规则属于 kagari 自己，而不是某台机器：开发 SOP 是最明显的一例。它们放在 `presets/kagari/skills/<name>/`，由 `kagari-skills` 插件注册成一个技能提供方（`ctx.skills.registerProvider`），下载即得，不依赖第二个仓库。

- 一个技能就是一个目录：`SKILL.md`（frontmatter 带 `name` / `description`，正文是提示词）加上它的子文件；子文件留在磁盘上，模型通过 `resourceBase` 按需读。
- 排名 600，与内置技能同级：项目内的技能（rank 更低）仍然优先，用户的 `~/.dsh/skills` 不会覆盖它。
- 当前随包的是 `dev-sop`（扁平 5 文件）、`delivery`、`code-search`、`git-workflow`、`remote-ops`、`search-sop` 与 `skill-search`（均受体积、无退休名称、断链与可移植门禁约束）。
- 双轴审查的判据不在技能里，在宪法 `### Review gate`；技能只留指针，`tests/skills.test.mjs` 校验被指的小节真的存在，判据不会随技能缺失而消失。

新增一个随包技能只要建目录、写 `SKILL.md`，不需要改插件——技能目录会扫描 `skills/` 下每个含 `SKILL.md` 的目录。

## 角色正文

`presets/kagari/roles/<role>/PERSONA.md` 是 8 个角色的正文（researcher / scout / tdd-tester / implementer / reviewer / code-quality-reviewer / roundtable / coordinator），`agent.cordis.yml` 的 `rolesRoot: roles` 指向它；`consult` 的 prompt 内联在组件里。正文随包发布，不依赖外部兄弟仓库。

- 目录源：`source: <role>` 由 `src/plugins/spawn/roles.ts` 解析成该目录下的 `PERSONA.md`；`KAGARI_ROLES_ROOT` 仍可整体改指（fork 用），语义不变。
- 来源与哈希见 [`presets/kagari/roles/README.md`](presets/kagari/roles/README.md)；frontmatter 已剥掉（`roles.ts` 运行时本来也会剥），从搬入本包起正文由本仓库维护，分叉是预期的。
- `tests/preset.test.mjs` 守住四件事：9 个角色可加载、目录源就是包内文件、渲染出的 prompt 与文件逐字一致、正文不出现兄弟仓库名。

### 渐进式发现（按需技能）

会话目录是每轮常驻的成本面，所以专门领域的技能可以留在目录外：**由文件系统 provider 提供的**技能在 `SKILL.md` 里写 `disable-model-invocation: true`，目录与 `skill` 工具两侧一起消失，正文改为「读文件」。看不见不等于不存在，补这一环的是 `skill_index` 工具（`src/plugins/skill-index/`）：

- 从 `ctx.skills.snapshot()` 现读，**不生成任何索引文件**，因此不会与部署漂移；
- 每条带 `state`：`resident`（有目录行，用 `skill` 工具加载）或 `on-demand`（无目录行，`read` 它给的 `path`）；
- 每条还带 `provider` 与可选的 `whenToUse` / `resourceBase`：`whenToUse` 是目录为省每轮成本刻意不带的路由提示；`resourceBase` 是 provider 没给 `path` 时的退化读取目标（URL、目录或「由 provider 托管」）；
- 无参数、只读；模型在目录里没有匹配时调一次即可，`skill-search` 就是这个调用的路由入口。
- 随包的 `kagari-skills` provider 默认常驻（`modelInvocable: true`），同时也支持可选的 `onDemand: true` 或 `disableModelInvocation: true` frontmatter，将特定随包技能切为按需发现；
- 工具落在 preset 层：一个 preset revision 只挂载一次，选中它的所有 agent（含继承同一 revision 的子会话）共享该层，各自按自己的 scope 与 cwd 取列表。

工具定义不用 `defineTool` 而写成 `tools.register()` 校验的普通对象：preset 插件从自己的目录 import `@deepseek-ai/dsh-tools` 会 `ERR_MODULE_NOT_FOUND`（宿主那份在 profile 里），而声明依赖又会在 workspace 装一份别的版本贴在运行实例旁。

### Office：一条目录行 + 三条按需

宿主自带的四条 office 技能（router + docx/pptx/xlsx）合计 385 字符常驻描述。它们的 provider 不能按技能调，但**三个工具只要求加载过任一激活名**（`office` 本身就在激活集里），所以可以把三条格式技能移出目录、走「读文件」的按需形态：

- `office-skills` 插件在 preset 层 shadow 宿主那四个名字（近层直接赢），只让 `office` 常驻；
- `office-docx` / `pptx` / `xlsx` 变 on-demand，带真实 `path`；**这三条的描述与正文都在 list/get 时从宿主资产目录现读**，本仓库不存第二份内容（router 那行与正文归本仓库，宿主改 router 规则时要跟）；
- `office` 的正文由本仓库生成（带真实绝对路径），因为宿主那份要求「用 `skill` 加载 docx」，而按需形态下那条会失效；
- 配置给资产目录才生效（`assets`），不配就是 no-op，宿主原样服务四条。

效果：目录 4 行 → 1 行，省 270 字符（385 → 115）；Office 能力不变——加载 `office` 后三个工具上线，正文按路径读。

## 派发与任务板

派发是一次 `subagent` 调用：role 决定 persona 与后端，工具把 persona 拼在 prompt 前面，子会话结束时的结算 notice 带回它的原话。工单信封已撤销（2026-11-19）——它要求「声明即执行」，而 `acceptance.verify` 从未被执行过，留着只会给出一张看起来很严的假闸门。

组织状态交给宿主 Agent Teams，绑定是一次原子调用：先 `team_task_create`，任务就绪后 `subagent({ prompt, task_id })` 校验 ready/unowned 并直接 `reassign`（返回 `taskRevision`）；收割后 Lead 显式 `team_task_update(complete)`。

等待只有一个工具：`wait_agent`，只回状态不回原文；`interrupt_agent` 是唯一带外动作。

## 审查与模型

- 调用方给 `provider` + `model`（缺省落到默认路由），role 只提供 persona 与派发默认值。没有别名表：provider 是宿主自己的名字（如 `deepseek-official`、`gateway`、`agentport:codex`…），model 是该 provider 接受的产品模型 id；`subagent` 回报实际跑的三元组。
- 角色把 prompt 渲染成 `user` / `system` / `appendSystem` 三种通道。内置角色与模型别名都在 `presets/kagari/agent.cordis.yml`，本页不复制它们。
- 通道按 provider 能力降级：native provider 没有请求的槽位时（`fork` 本身没有启动期 system/append 槽，旧 host 上的 provider 也可能不声明 `systemPrompt`/`appendSystemPrompt`），角色 prompt 合并进 user 消息，`subagent` 不因此失败。external 角色由 `src/plugins/spawn/external-payload.ts` 按 system 优先 / user 兜底组装：`system` 与 `appendSystem` 均经 AgentPort 运行信封的 `appendSystemPrompt` 送达（adapter 不支持或配置强制 `user` 时自动拼到 user 消息顶部），`user` 通道直接拼进 user 消息，不再拒绝 `channel: system` 或静默丢弃角色正文。
- 长推理不算停滞：AgentPort external 子会话在回合进行中写节流的 `plugin:agentport/activity` 记录，`kagari-watchdog` 的三阶段停滞监护与 `list_agents` 都按会话事件时间折叠活动，所以 Codex 长时间思考不会被流式停滞判定当成冻结（也就不会被上层误中断）。AgentPort 侧记录字段与节流规则见 [AgentPort README](../agentport/README.md#activity-records)。
- 复杂或高风险变更不接受单模型批准：两塔并行、互不通气，收集后取并集与最严格结论；分歧本身是一条 finding。

## 安装

需要 Node.js `^22.19.0 || >=24.0.0` 与 DSH `>=0.2.2-rc.5 <0.2.3`（测试基线 `0.2.2-rc.5`）。包已具备 npm 公开打包与发布元数据（详见 [`docs/releasing.md`](../../docs/releasing.md)），也可直接从源码构建并通过 `link:` 安装到 profile。

```sh
# 构建 workspace（dsh-kagari 与 dsh-agentport 等 TypeScript 包均编译到 lib/，lib/ 不入库）
pnpm install
pnpm build

# 安装 kagari 整合包（已内置 dsh-agentport、核心预设、工作区扩展与社区依赖）
dsh plugin --profile <profile> add 'link:<repo>/packages/kagari'
```

> **安装、升级或换包都改变运行的代码，必须重启对应 profile 的 DSH 进程**；只刷新网页不够。
>
> `dsh-kagari` 已通过 `package.json` 的 `dsh.bundle.patch` 打包并按序挂载 `dsh-agentport`（`patches/agentport.cordis.patch.yml` 排在 `cordis.patch.yml` 之前）以及全部核心、工作区与社区依赖；**不要**同时执行 `dsh plugin --profile <profile> add 'link:<repo>/packages/agentport'`（否则会重复插入 `- id: agentport` 行）。仅在不安装 `dsh-kagari` 时才单独链接 `packages/agentport`。
>
> `dsh-better-goal`（以及 `dsh-better-compact`）从 npm/GitHub 安装时随依赖带入；若用 `link:` 指向本地工作副本且 profile 的 `node_modules` 未解析到它，需单独装一次：`cd ~/.dsh/profiles/<profile> && pnpm add dsh-better-goal@0.4.5`。**不要用 `dsh plugin add`**——它会把该包同时选进 `dsh.profile.bundles`，于是同一行被插入两次，后出现的无 config 版本可能盖掉这里的 `fixed`/1024。`0.4.5` 的 `engines.dsh` 已对齐 `0.2.2-rc.5`。

- `dsh-kagari` 的整合 patch 已自动将 `agentport` 挂载在 `kagari` 之前；若仅单独使用 `packages/agentport` 与其他 preset 组合，则需确保 `dsh-agentport` 排在消费它的 preset 之前。Headless 场景关闭可选 Web/记忆行及覆盖 `KAGARI_MEMORY_ENDPOINT` 的方式见 [`docs/getting-started.md`](../../docs/getting-started.md)。
- 重启后在预设选择器里选「篝火模式」（`kagari`），或设 `agent-preset-registry.selectedDefault: kagari`。
- **预装科学计算与绘图运行时（推荐）**：执行跨平台脚本在 `$DSH_HOME/runtime/{python,node}` 安装科学计算、统计、中英文无乱码绘图、PDF/Office/图像与常见格式解析依赖，`kagari-bash` 会自动探测命中（优先级：`config.interpreters` > `KAGARI_PYTHON_BIN`/`KAGARI_NODE_BIN` > `$DSH_HOME/runtime/` > 系统默认；`packages/kagari/scripts/setup-runtime.sh` 保留为薄 POSIX 包装脚本）：

```sh
node packages/kagari/scripts/setup-runtime.mjs --verify
```

- **部署侧覆盖（可选）**：`agent.cordis.yml` 本体保持可移植、不写死私有网关或本机路径；未配置默认模型时，`subagent` 自动继承父会话当前激活的 provider/model。如需在 profile 中叠加私有网关路由、角色默认 `cwd`、额外角色或自定义解释器，可在 profile 的 `cordis.patch.yml` 中配置 `- id: kagari`：

```yaml
- id: kagari
  config:
    persona:
      appendPrefix: "Model dispatch: default reviewer/consult to gpt-6.1-sol."
    spawn:
      defaultProvider: my-gateway
      defaultModel: group/fast
      modelRoutes:
        group/strong: { provider: my-gateway-alt, reasoningEffort: high }
      roles:
        researcher: { cwd: /srv/code }
    bash:
      interpreters:
        python: /opt/venv/bin/python
```

## 构建与类型检查

本包是 TypeScript 包：源码全部位于 `src/`（preset 注册、位于 `src/plugins/` 的 preset 本地插件以及位于 `src/client/` 的浏览器端入口），经 `tsc -p tsconfig.build.json` 编译到 `lib/` 并由 `tsdown` 打包浏览器客户端入口；`presets/kagari/agent.cordis.yml` 中的 `./plugins/...` 在 `src/preset.ts` 加载时解析到构建后的 `lib/` 产物。

```sh
pnpm --filter dsh-kagari build       # 编译 src/ 到 lib/ 并打包客户端入口
pnpm --filter dsh-kagari typecheck   # tsc -p packages/kagari/tsconfig.json --noEmit
```

`tsconfig.json` 覆盖 `src/**/*.ts` 与 `src/**/*.tsx`，采用 `module: "NodeNext"`、`strict: true`、`noEmit: true`，`src/types/dsh.ts` 提供宿主注入服务的窄接口类型。

## 配置在哪

配置的落点是 `presets/kagari/agent.cordis.yml`（包括 `kagari-watchdog` 的 `job` 与 `stalled` 三阶段监护策略）；goal 域与提问等待行是例外——两者都自带设置页，下面的 patch 只是默认值。host 侧由 `cordis.patch.yml` 声明：`kagari` 注册 preset，`kagari-compaction` 指向 `dsh-better-compact/engine`（压缩本身由 better-compact 提供，`mode`/阈值配在 `dsh-better-compact` 行上），配置 `spill-policy` 与 `agent-team`，关闭五行原生 goal 行后插入 `dsh-better-goal`（`implementation: enhanced`、`roundLimitMode: fixed`、`roundLimit: 1024`、`jobWaitSeconds: 60`），并关闭 `ui-user-questions` 后插入 `dsh-better-ptc` 与 `dsh-better-ask-user`（`questionTimeoutSeconds: 120`、`timeoutBehavior: native`、`goalTimeoutBehavior: default`；preset 里的 `tool-ask-user` 保持启用供其 shadow）。**轮次与提问等待策略改在对应 host 行上，不在 preset 里**；其余都是 preset 自己的组合。改 YAML 仍要重启 DSH。

## 依赖方向

- **AgentPort 与 kagari 同仓库，仍是独立子包**：`packages/agentport` 有自己的 `package.json` 与 bundle patch，可脱离 kagari 独立安装；同时 `dsh-kagari` 将其作为依赖打包并通过 `patches/agentport.cordis.patch.yml` 自动挂载，安装 `dsh-kagari` 时不要重复链接 `packages/agentport`。
- **目标域、压缩、PTC 豁免与提问交互属于 better 插件族**：`dsh-better-goal`（域）、`dsh-better-compact`（压缩）、`dsh-better-ptc`（PTC deadline 豁免）与 `dsh-better-ask-user`（24/7 提问）作为依赖安装，kagari 只组合，不复制实现。`dsh-better-goal` 的 `0.4.5` 已对齐 `0.2.2-rc.5`；它拒绝在原生 goal 服务仍在时挂载（直接检查 `goals` 服务与 `goal`/`goal-round-driver` 两行），所以那五行必须保持 disabled；`dsh-better-ask-user` 的 `0.3.6` 替换官方 Web 卡片并 shadow `ask_user_question`，所以 host 层禁用 `ui-user-questions` 同时 preset 层保留 `tool-ask-user`。
- AgentPort 是 host bundle：只注册 `agentport:<adapter>` provider，不注册模型工具；控制面只有 kagari 的五面。
- internal 角色只走 native spawn；external 角色在 provider 缺失时 fail loud，不静默换模型。
- **角色正文、宪法与通用技能都在本仓库**：`presets/kagari/roles/` 的角色头、`kagari:constitution` 的可移植层、`presets/kagari/skills/` 的 7 个通用技能随包发布，不依赖外部兄弟仓库（见「角色正文」「宪法层」「随包技能」）。
- 本机特有的私有技能（例如 `secrets`）留在宿主技能目录，宪法路由表通过运行时 `ctx.skills.snapshot()` 按存在性动态挂载。

## 边界与未实现

- **续轮会先等后台任务，但只等一分钟**：better-goal 的驱动在准入下一轮之前等本会话的后台 job，最多 `jobWaitSeconds`（kagari 取 60 秒；上游默认 2400 秒），超时后在续跑提示里点名任务要求收割；原生驱动没有这一步。取一分钟是实测出来的：某部署 9929 个 job 的时长 p75 = 10 秒、p90 = 207 秒，而 2400 秒窗口让每轮平均延后 36 分钟、仍有 86% 的情况是「等完了作业还在跑」。60 秒只兜住本来就快收尾的那批，长任务交给模型用 `job_output` 收。
- **目标写入不再要求人类消息**：better-goal 的 `goal` 只校验调用方是一个活着的 agent；模型可以 `set`/`resume`，但 `pause` 和 `complete` 还会经过 kagari 的 internal review。review 是一个 seeded、ephemeral 的 Agent，不写入 `subagent/catalog`；结果由调用方收取后立即 dispose。`pause` 只允许用户侧依赖，`complete` 需要只读证据校验。`/go` 的授权仍由 kagari 的 notice 记录，是叙事，不是工具侧闸门。
- **既有 goal 的轮次上限会被压到 1024**：`roundLimitMode: fixed` 下每次准入都解析成 1024，原生时代显式设过更高 cap 的 goal 会被对齐到 1024；已跑过 1024 轮的 goal 因此既不会再续跑也无法 `resume`。要保留旧 cap，把该行换成 `roundLimitMode: agent`。
- **模型侧没有 `blocked`**：better-goal 的 enhanced 实现只暴露 `get/set/pause/complete/resume`；`pause` 必须先通过 internal review，带原因的阻塞由人类 `/goal fail <reason>` 写入。
- **不要同时显式安装 `dsh-better-dsh`**：两套 patch 会声明同一批行 id，哪个 config 生效取决于加载顺序（该项目文档称 0.2.2-rc.1 会拒绝对同一 id 写配置）；只保留 kagari 这一个入口。
- **native / external 通道降级**：native provider 不声明请求的 system/append 槽（`fork` 总是如此）时，角色 prompt 合并进 user 消息；external 角色由 `src/plugins/spawn/external-payload.ts` 优先通过 `appendSystemPrompt` 送达（含 `channel: system` 与 `appendSystem`），adapter 不支持或配置强制 `user` 时自动降级到 user 消息顶部。
- **`held` 在旧 host 上回退为 deny**：没有 held 决策或 held job 能力的宿主退回旧行为。
- **目录 / retention / 并发 cursor 预算**：上游没有 kagari 需要的一等公民面。

## 验证状态

只写实际跑过的命令与观察到的状态。

- 根 `pnpm build`、`pnpm test`（单一共享 Vitest 进程 + 并行 `node:test`）、`pnpm typecheck`（全部工作区包，含 `dsh-kagari` 严格 TypeScript）、`pnpm lint`（`oxlint --deny-warnings .`，0 warning）、`pnpm fmt:check` 与 `pnpm check:repo`（8/8 门禁）全量通过。
- 调度宪法已合并为单一常驻段 `kagari:constitution`（原 `kagari:discipline` 已并入并移除），由 `tests/constitution.test.mjs` 与 `tests/preset.test.mjs` 守住。

## 开发

```sh
pnpm install
pnpm build
pnpm test
pnpm typecheck
pnpm run telemetry -- --days 14   # 只读分析本地 DSH JSONL / .jsonl.zstd 会话遥测（零 PII 输出）
```

代码在 `src/`（preset 注册、`src/plugins/` 本地插件与 `src/client/` 浏览器入口，经 `pnpm --filter dsh-kagari build` 输出到 `lib/`）、`presets/kagari/`（YAML 组合、随包角色正文与随包技能）与 `../agentport/`（external 子会话 provider，TypeScript）；`src/client/index.tsx` 打包为 `dsh.client` 浏览器入口，负责长等待计时、composer 快捷键与外部子会话导航；历史残余收口规格已归档至 [20261020-kagari-residual-spec.md](../../.agents/archive/20261020-kagari-residual-spec.md)。

## 许可与致谢

本仓库采用 **Apache-2.0**，见 [LICENSE](../../LICENSE) 与 [NOTICE](../../NOTICE)。`packages/agentport` 并入前以 MIT 发布，其原始声明保留在 [NOTICE](../../NOTICE) 与该子包的 LICENSE。预设里的官方行来自 DeepSeek Harness（MIT）；`presets/kagari/skills/` 下的随包技能与 `presets/kagari/roles/` 下的角色正文在本仓库维护，历史来源版权说明见 [NOTICE](../../NOTICE)；`dsh-better-goal` / `dsh-better-compact` / `dsh-better-ptc` / `dsh-better-ask-user` 按各自 Apache-2.0 使用。本仓库与 [dsh-apollo](https://github.com/Menghuan1918/dsh-apollo) 同源，互相借鉴思想，实现各自独立。

名字致敬：`kagari` 取自 Key《Rewrite》Moon 线的女主角「篝」，仅借用意象，与 Key 无关联。
