<h1 align="center">dsh-kagari</h1>

<p align="center">
  DeepSeek Harness 的<strong>会话调度层 Agent preset</strong>：持久会话 · 五个操作面 · 调度器自持的执行与观测
</p>

<p align="center">
  <a href="LICENSE"><img alt="License GPL-3.0-or-later" src="https://img.shields.io/badge/license-GPL--3.0--or--later-blue"></a>
  <a href="package.json"><img alt="Node ^22.19.0 || >=24.0.0" src="https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24-339933?logo=node.js&amp;logoColor=white"></a>
  <a href="package.json"><img alt="DSH >=0.2.1-rc.2" src="https://img.shields.io/badge/DSH-%3E%3D0.2.1--rc.2-4B32C3"></a>
  <a href="https://github.com/NolanHo/dsh-kagari"><img alt="GitHub" src="https://img.shields.io/badge/repo-GitHub-181717?logo=github&amp;logoColor=white"></a>
</p>

<p align="center">
  <a href="#这是什么">是什么</a> ·
  <a href="#能力地图">能力地图</a> ·
  <a href="#模型面">模型面</a> ·
  <a href="#调度准则">调度准则</a> ·
  <a href="#角色与模型">角色</a> ·
  <a href="#安装">安装</a> ·
  <a href="#行归属与配置">配置</a> ·
  <a href="#边界与未实现">边界</a> ·
  <a href="#验证状态">验证</a> ·
  <a href="#开发">开发</a>
</p>

## 这是什么

kagari（篝火）是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）上的一个 **agent preset**——不是 host 插件，不是技能包，也不是插件集合。

> *名字取自 Key 的《Rewrite》Moon 线的女主角「篝」（かがり）：月球上的「键」把地球文明放进箱庭里反复演算，推演无数种可能，只为找到一条人类与星球都不会毁灭的路，以及能说服她的「美好记忆」。*
>
> *“Bon Voyage, humanity.”* —— Kagari，Moon 线结尾

安装它得到的是会话里的一整套工作方式：

- **五个操作面**：`spawn` / `send_message` / `subagent_read` / `interrupt` / `list`，全部由本仓库实现；
- **执行与观测**：命令准入（forbidden / held）、job 默认观测、脚本落盘执行、调度器自己的外部状态等待（`wait_for`）；
- **编排能力**：长期目标、plan 模式（只有 owner 的 `/go` 能退出）、workflow 与 ralph（都以 `spawn` 作为 provider）；
- **角色与模型**：9 个内置角色；调用方只选 role 或 model alias，backend 与 effort 钉在配置里。

核心主张只有一句：**会话是持久数据，不是短生命周期的进程。** 模型按 id 寻址会话，调度器决定何时物化、何时释放；结论文本来自子会话自己的原文，不来自别人的转述。

### 与谁为邻

| 邻居 | 提供什么 | 边界 |
|---|---|---|
| DSH 本体 | session log / replay、inbox、compaction、jobs、skills、spawn provider | kagari 不重造：能组合官方行的一律用官方行 |
| [dsh-agentport](https://github.com/NolanHo/dsh-agentport) | `agentport:<adapter>` 外部子会话 provider（Codex / Claude 等 runtime） | 可选 peer；只用 internal 角色时可以不装 |
| [dsh-apollo](https://github.com/Menghuan1918/dsh-apollo) | 同源的另一支：插件集合（流程技能、`eng` / `eng-ptc` 预设、goal / subagent / compact / ask-user 增强） | 思想互相借鉴，实现独立；同一 profile 可共存 |
| `nolanho-harness`（角色 prompt 与技能正文所在仓库） | 角色 `PERSONA.md`、技能目录 | kagari 只挂表面（`skill-filesystem` + `tool-skill`），不携带正文 |

DSH 已有的行为都用官方行组合，DSH 没有的才落在 `presets/kagari/plugins/`。这条分工决定排查方向：先在 DSH 的扩展点上找，找不到再看 kagari 的插件。

### 同源：dsh-apollo

[dsh-apollo](https://github.com/Menghuan1918/dsh-apollo) 与本仓库同源：两支都在 DSH 上把工程工作流做成 preset，并在同一组问题上互相借鉴思想——

| 问题 | dsh-apollo 的答案 | kagari 的答案 |
|---|---|---|
| 工程纪律 | `eng` / `eng-ptc` 预设内置 | `kagari-discipline` + `delegation.waitByDefault` |
| 子代理调度 | better-subagent：CLI 子代理、`wait_subagent`、运行中守卫、模型分档 | 五操作面、`wait_for`、admission、wake 账本 |
| 压缩 | better-compact：native / goal / handoff 三种模式 | `kagari-compaction`：手动 `/compact` 接持久 goal |
| 长期目标 | better-goal：目标、暂停、轮数策略 | `goal` 行：`/goal` + `minGoalRounds` |

两边实现独立：不共享代码、不互为依赖；装在同一 profile 时不抢行 id。

```mermaid
flowchart TB
    B["bundle patch<br/>kagari · kagari-compaction"] --> R["agent preset：kagari<br/>presets/kagari/agent.cordis.yml"]
    R --> O["官方行<br/>fs · bash · jobs · skills · goal<br/>plan-mode · ask-user · web · compaction"]
    R --> K["kagari 插件行<br/>spawn · control · read · wait · admission<br/>notify · heartbeat · wake · runner · plan"]
    O --> S["子会话"]
    K --> S
    S --> I["internal child<br/>native spawn / fork"]
    S --> E["external child<br/>agentport:omp"]
    A["dsh-agentport（host bundle）"] -. 注册 provider .-> E
    H["nolanho-harness<br/>角色 prompt · 技能正文"] -. source .-> K
    P["dsh-apollo<br/>插件集合 · eng 预设 · 流程技能"] -.->|同源 · 互相借鉴| K
```

## 能力地图

| 模块 | 入口 | 提供什么 |
|---|---|---|
| 调度五面 | 工具 `spawn` `send_message` `subagent_read` `interrupt` `list` | 创建子会话、投递消息、收割结算、中止回合、枚举目录 |
| 调度器等待 | 工具 `wait_for` | `file` / `command` / `pid` / `sleep` 四类条件；内部轮询，不建 job、不发完成通知 |
| 命令准入 | 行 `kagari-admission`；工具 `job_bypass` | forbidden 直接拒跑；held 注册成 job 等释放；`wait_for` 探针复用同一份判定 |
| Job 观测 | 行 `kagari-notify`；工具 `job_notify`；`bash` 的 `expect` | 每个 job 注册即有观测策略：内容阈值 / 关键词、`quiet` 停滞、`duration` 超期 |
| 长任务心跳 | 行 `kagari-heartbeat` | 首条 10 min、之后每 30 min 一条只含事实的心跳 |
| 结算必达 | 行 `kagari-wake` | 持久账本 + 数据化 tick：host 通知丢了，结算仍会送达父会话 |
| 脚本执行 | 工具 `python` / `node` | 先落盘 `.kagari/scratch/<session>/`，前台有界，`background: true` 进 jobs |
| Plan 模式 | `planning` group：`plan-mode` + `kagari-plan`；命令 `/go` | 模型不能退出 plan 模式；owner 的 `/go` 退出并授权执行 |
| 长期目标 | 行 `command-goal` / `tool-goal`；命令 `/goal` | goal 的创建、读取、编辑；`max_goal_rounds` 下限 200 |
| Workflow / Ralph | `workflows` group | 两者都以 `spawn` 作为 provider；ralph 上限 64 轮 |
| 压缩 | host 行 `kagari-compaction` | 自动压缩仍用 shipped 引擎；kagari 会话里的手动 `/compact` 用 kagari 提示词 + 持久 goal |
| 技能目录 | 行 `skill-filesystem` + `tool-skill` | 暴露技能名称 / 描述 / 按需加载；正文在 harness 仓库 |

### 命令准入

- **forbidden**：命中即拒绝，命令不执行，模型拿到结构化原因。
- **held**：注册成一个可见 job，但**不启动进程**。模型用 `job_bypass` 释放，`job_kill` 取消，TTL 到点自动结算。支持 held 决策的 host 上返回的是成功结果（没有 `Error:` 包络）；没有该能力的 host 回退为 deny。
- **共用判定**：编译后的规则以 `kagariAdmission` 服务发布，`wait_for` 的 command 探针调用同一份判定——forbidden 不跑，held 也拒绝（等待探针没有 job 可 bypass）。

### Job 观测

- 默认开启：每个 job 注册时自动建策略，模型忘了的 job 也有人看着。
- 两个来源：模型显式声明（`bash` 的 `expect: { duration, quiet }`、`job_notify`）与部署默认（`quietMs: 300000`、`durationMs: 1800000`）。
- 同类告警一次性 + 重新武装（新输出、被读取、延长时长），没有 cooldown；上一条通知没被消费时跳过新通知并累计内容，连续未读降级为注入。
- `job_output` 读取即重置停滞计时器。默认策略的完成通知仍由宿主 tool-jobs 负责；显式策略交给 kagari-notify 发最终 settlement。

### Plan 模式：退出权属于 owner

模型判断「我讲完了」不等于 owner 判断「我理解了、可以动手」。kagari 把退出权交给 owner：

- `exit_plan_mode` 在 plan 模式下被拒绝；
- owner 的 `/go` 通过 `ctx.planMode.set(agent, false)` 真正退出，并 steer 一条通知：模型自己 `create_goal`（objective 取计划里的动机层，不是任务标题的复述）、开始执行，并在 spec 旁边维护 `worklog.md`——每条一分钟级时间戳 + 一行标题，只追加，长材料写成被引用的文件。

### 压缩

bundle patch 把 host 的 `compaction-basic` 关掉，换成 `kagari-compaction`：它继承 shipped 的 `BasicCompactionEngine`，自动压力 / 溢出路径完全不变；只有 **kagari 会话里的手动 `/compact`** 走 kagari 的提示词与会话持久 goal。锁、checkpoint、事件与裁剪事务仍由宿主持有。

## 模型面

| 操作 | 工具 | 关键语义 |
|---|---|---|
| spawn | `spawn` | 创建子会话并投递首条消息。`delivery: parent`：子会话进入 final 状态时推一条结算通知（终态措辞 + 子会话原文）。role / alias 解析成 backend + 产品 model + effort，结果如实回报三元组。 |
| send_message | `send_message` | 按 id 投递后续消息；`agent_id: "parent"` 让运行中的子会话直接回话给父会话（工具带 host 需要的相邻标记，子会话才会拿到父 id 指引）。投递回执不是回答。 |
| read | `subagent_read` | 等到任一目标结算，返回终态与子会话自己的原文；已结算目标立即返回，续轮中的目标继续等而不是返回旧事实。多 id 并发、默认/上限 600 s、`stall_after_ms` 提前止损。 |
| interrupt | `interrupt` | 中止直接子会话的当前回合并保留队列（keepInbox）；会话仍可寻址，随后可发纠正消息。 |
| list | `list` | children / descendants 目录；`status` 过滤（`dormant` / `settled` 是 `inactive` 的别名）；`include=pending` 返回未收割的结算。 |
| wait | `wait_for` | 阻塞一次工具调用直到外部状态成立；调度器内部轮询，不建 job、不发通知。 |

`spawn` 用 `delivery: parent`，所以「结算」有两条路径：宿主推的那一条通知，和 `subagent_read` 的显式收割。前者到点即达；需要原文或必须阻塞时用后者。同一条重复通知会在 read 真正返回该 child 之后被移除。

`spawn` 的三个回报字段值得记住：

- `backend` / `model` / `reasoningEffort`：解析后的三元组，用来核实「派出去的到底是谁」。
- `external`：这次派发是否走 AgentPort；external 子级由 AgentPort catalog 提供 label 与 terminal fact，但仍从 `subagent_read` / `send_message` / `interrupt` / `list` 访问——控制面只有这一套。
- `name`：写进子会话日志的持久 name（`session/title` 事件，pin 住自动改名）；`list` 显示 `name (label)`，冷恢复后仍可读。

### spawn 参数

| 参数 | internal（native） | external（AgentPort） |
|---|---|---|
| `mode` | `spawn`（默认）或 `fork`；fork 继承父会话已完成回合；non-`user` 角色 prompt 折进 user 消息（fork provider 没有 system 槽） | 不接受；传了就 fail loud |
| `tools` | 不接受：host 没有 per-call tool allowlist，用 Agent Preset 固定工具面 | `agentOptions.agentport.tools` allowlist |
| `skills` | `skillFilter.allow` | per-call `skills` |
| `images` | 不接受 | 作为 prompt content block 交给 adapter |
| 通用 | `prompt` / `role` / `model` / `cwd` / `preset` / `name` / `description` | 同左，`preset` 除外 |

四个 per-call 参数都是**缺失即不产生键**；显式空数组会被拒绝，避免把「没配置」读成「允许零个」。native 路径不会静默丢弃 `tools` / `images`，而是直接报错。

### wait_for 的条件

| 条件 | 参数 | 什么时候满足 |
|---|---|---|
| `file` | `path`（相对 session cwd）、`exists`、`minLines`、`contains` | 写出的子句全部成立；`contains` 匹配原始文件内容，区分大小写 |
| `command` | `command`、`expectExit`、`contains`、`expectRegex` | 写出的子句全部成立；一个都不写时只要求 exit 0 |
| `pid` | `pid` | 进程不存在（EPERM 视为仍存在） |
| `sleep` | `ms` | 固定延时；没有轮询，因此不接受 `unless` |

几条容易踩的：

- **超时是结果不是错误**：`{satisfied:false, timedOut:true}`；调用被中断返回 `aborted:true`。两者都带 `waitedMs` / `attempts` 与一个有界的 `last` 观察。
- **`unless` 是护栏**：只在 `condition` 未满足时检查。护栏成立后会用剩余预算**再读一次**条件——生产者可能刚好写完就退出；只有「已应答且预算内」的再读才算成功返回，否则报 `unlessMatched`。
- **护栏要写成「生产者已经不在时成功」**，写反了会在它活着时就放弃等待。本地进程用 `{kind: "pid"}`；远端没有可靠的「不存在 vs 权限不足」区分（`kill -0` 在 EPERM 时同样失败，`! kill -0` 还会把 ssh 断连算成成功），用生产者自己写出的终态信号。
- **长等待先干跑**：给 20 s 左右的预算跑一遍看 `last`，探针起不来会立刻暴露，而不是拖到 20 分钟超时。
- 默认 timeout 600000 ms（上限 1800000），interval 5000 ms（250–60000）。

## 调度准则

`kagari-discipline` 只放模型必须遵守的纪律，机制在工具和宿主里。几条核心：

- **异步优先**：派完继续做不依赖它的事；下一步真依赖结果时才 `subagent_read` / `job_output`。
- **不轮询**：外部状态交给 `wait_for`，会话与 job 的结算恰好到达一次——要么通知，要么显式收割。`sleep N` + 探针循环、重复后台命令都是错误的等待方式。
- **按事实交付**：子会话的原文就是事实；不要把别的 agent 的结论当成自己的观察。
- **派活用五段 brief**：`GLOBAL GOAL / ACCEPTANCE / CONSTRAINTS / SCOPE / INTERACTION`。`spawn` 会审计这五段是否存在（结果里的 `briefComplete`），只审计、不阻塞。`INTERACTION:` 写明：歧义、与全局目标冲突或需要扩大范围时，用 `send_message` 报 `QUESTION:` / `CONFLICT:` 等回复，不静默猜。
- **独立才并行**：测试先行（`tdd-tester`）、子代理 review（作者不得是审查者）、调研 / 搜索 / 代码阅读（`scout`）永远单独跑——先经你手塑形的结果没有价值。不同模块的编写可以与自己并行。
- **会话复用**：同一 workspace 的后续任务优先 `send_message` 复用已结算且上下文匹配的会话；上下文拿不准就新开。
- **中断是唯一的带外动作**：消息在步边界消费，`interrupt` 立即生效且会话仍可寻址。

等待姿态只有一个开关：

```yaml
- id: kagari-spawn
  config:
    delegation:
      waitByDefault: true    # true = 没独立工作就等；false = 派完继续推进
```

它只改纪律里的**建议措辞**：`spawn` 仍立即返回，`subagent_read` 仍是显式调用，任何工具 schema 都不随它变化。

## 角色与模型

调用方只选 **role** 或 **model alias**，从不选 backend：alias 在配置里钉死 backend + 产品 model id + reasoning effort，`spawn` 结果回报解析出的三元组。

### 模型别名（models）

```yaml
- id: kagari-spawn
  config:
    defaultModel: deepseek-flash        # 只对 internal 角色生效
    models:
      - { alias: deepseek-flash, provider: pai-ds, model: deepseek-flash, reasoningEffort: high }
      - { alias: gpt-6.1-sol, backend: agentport:omp, model: gpt-6.1-sol, reasoningEffort: high }
      - { alias: claude-opus-5.5, backend: agentport:omp, model: claude-opus-5.5, reasoningEffort: high }
```

- `backend` 省略或 `internal`：internal alias，必须写 `provider`，`spawn` 生成 `agentOptions.{provider,model,reasoningEffort}`。
- `agentport:<adapter>[:<harness>]`：external alias，只写产品 model id，**不得**写 `provider`；effort 进 per-call 的 `agentOptions.agentport`。
- 加载期 fail loud：alias 唯一、`model` 非空、backend 语法、effort 非空、`maxTokens` 仅 internal、external alias 不写 `provider`。非法配置让 preset 直接加载失败，而不是退回 provider 默认值。

### provider 策略

```yaml
- id: kagari-spawn
  config:
    providerPreference: [agentport, native]   # 默认值：native family 的闸门
    allowNative: true                         # false 时硬屏蔽 native spawn/fork
```

`providerPreference` 不是跨 family 的自动选路：alias / role 的 backend 已经钉死 family，它只决定 native family 是否可用（`agentport` 让 external-only 配置保持合法）。两者同时关掉 native 会让 `spawn` 在加载期报「no delegation provider is enabled」。`spawn` 调用时还做能力探测：目标 provider 未注册就 fail loud 并列出实际注册的 provider，不静默回落。`mode: fork` 只能走 native fork provider。

### 内置角色

| 角色 | backend / model | 通道 | 用途 |
|---|---|---|---|
| `researcher` | internal · `deepseek-flash` | system | 外部搜索、头脑风暴、计划；产出带来源的结论 |
| `scout` | internal · `deepseek-flash` | system | 快速只读侦察，返回压缩、可检验、自包含的上下文 |
| `tdd-tester` | internal · `deepseek-flash` | system | 从验收标准写测试、跑门禁、做 mutation 检验 |
| `implementer` | internal · `deepseek-flash` | system | 单个边界清晰变更的实现 |
| `code-quality-reviewer` | internal · `deepseek-flash` | system | 结构、异味、命名、复杂度、语言惯用写法 |
| `roundtable` | internal · `deepseek-v4-pro` | system | 多视角审议，对同一问题做去相关判断 |
| `lark` | internal · `deepseek-flash` | system | 飞书域执行者；固定 cwd 与 skillFilter |
| `reviewer` | external · `agentport:omp` · `gpt-6.1-sol` | appendSystem | 独立只读审查：正确性与需求符合度 |
| `consult` | external · `agentport:omp` · `claude-opus-5.5` | appendSystem | 只读专家顾问：结论 / 证据 / 未知 / 验证步骤 |

- 角色 prompt 来自 harness 的 `subagents/<role>/PERSONA.md`（`source` 指向目录时读其中的 `PERSONA.md`）或内联 `prompt`，二选一。
- `rolesRoot` 默认指向 sibling `nolanho-harness`；worktree 或 CI 里用 `KAGARI_ROLES_ROOT`（绝对路径）改基址，显式 `rolesRoot` 仍然优先。解析失败时报错会点名解析到的 root 与这个变量。
- `model` 必须是 models 表里的 alias，不是 adapter model id。`allowedModels` 限定调用方可覆盖的 alias：每个条目都要解析到角色同一个 backend，且角色默认 model 必须在表内，否则 fail loud。
- `channel`：`system` 走 fork 的 native `systemPrompt` persona 位；`appendSystem` 是追加式通道（external 已支持，native 还没有槽）；旧 host 用 `user`。
- 角色默认值还有 `cwd`、`preset`、`description` / `name`、`maxDepth`（只能收紧部署值）、`skillFilter`；`spawn` 的显式参数覆盖它们。不传 role 的 `spawn({ prompt })` 就是通用子会话。
- external 角色不接受 `preset` / `maxDepth`（AgentPort harness 拥有组装与 depth），`skillFilter` 只支持 `allow`；`name` 映射为 AgentPort label，图片走 `spawn({ images })`。external alias 的产品 model id 还必须落在部署 profile 的 `agentport.providers.<adapter>.allowedModels` 白名单内——AgentPort 在 provider 侧仍会校验。

### 双塔审查

复杂或高风险变更不接受单一模型的批准：

```js
// 同一条 assistant 响应里并行发出，不是先后串行
spawn({ role: "reviewer", model: "gpt-6.1-sol", prompt: brief })
spawn({ role: "consult",  model: "claude-opus-5.5", prompt: brief })
```

两塔保持独立：同一份 brief 与证据路径，但在它返回前不要给另一塔看。用 `subagent_read` 收两边，blocking / should-fix 取并集，结论取最严格的一档；分歧本身是一条 finding，不是投票平局。

## 安装

需要 Node.js `^22.19.0 || >=24.0.0` 与 DSH `>=0.2.1-rc.2`（见 `engines`）。包本身 `private: true`，尚未发布 npm，从仓库安装。

```sh
# 1) external 角色需要 AgentPort；只用 internal 角色可跳过
dsh plugin --profile <profile> add 'github:NolanHo/dsh-agentport'

# 2) 再装 kagari
dsh plugin --profile <profile> add 'github:NolanHo/dsh-kagari'

# 本地开发：链接工作副本
dsh plugin --profile <profile> add link:/root/code/dsh-kagari
```

> **安装、升级或换包都改变运行的代码，必须重启对应 profile 的 DSH 进程**；只刷新网页不够。

- **顺序**：profile 的 `dsh.profile.bundles` 里 `dsh-agentport` 必须排在 `dsh-kagari` 之前——先有 provider，external 角色才解析得到 backend。
- **选预设**：重启后在预设选择器里选「篝火模式」（`kagari`，order 12），或在 profile patch 里设 `agent-preset-registry.selectedDefault: kagari`。
- **同装其它 bundle**：kagari 的 host 行只有 `kagari` / `kagari-compaction`，preset 行在预设作用域内，不与其它 bundle 的 host 行冲突。本机 profile 同时装了 `dsh-apollo` 与 `dsh-kagari`，默认预设由 `selectedDefault` 决定。

### 只用 internal 角色

`dsh-agentport` 是可选的 peer：不装也能跑 internal 角色。external 角色在 provider 缺失时 `spawn` fail loud 并列出实际注册的 provider，不会静默换模型。

## 行归属与配置

### host 行（`cordis.patch.yml`）

| 行 | 实现 | 作用 |
|---|---|---|
| `kagari` | `src/index.js` | 注册 agent preset：`id: kagari`，显示名「篝火模式」，order 12 |
| `kagari-compaction` | `src/compaction.js` | 压缩后端：继承 shipped 引擎，只替换 kagari 会话里的手动 `/compact` |
| `compaction-basic` | — | 被 patch **禁用**，由 `kagari-compaction` 接管 |

### preset 行（`presets/kagari/agent.cordis.yml`）

| 分组 | 行 | 说明 |
|---|---|---|
| 身份与上下文 | `persona` `agent-instructions` `time-context` `kagari-discipline` | 固定身份、项目指令、时间上下文、调度纪律 |
| 文件与执行 | `tool-bash` / `tool-pwsh` `tool-fs` `tool-fs-search` `tool-jobs` | 官方行；bash / pwsh 按平台二选一 |
| 技能 | `skill-filesystem` `tool-skill` | 只挂表面 |
| 目标 | `command-goal` `tool-goal` | `minGoalRounds: 200` |
| Plan | `planning` group（`plan-mode` + `kagari-plan`） | 共享 `planMode` isolate |
| 调度 | `kagari-spawn` `kagari-control` `kagari-read` `kagari-wake` `kagari-heartbeat` `kagari-runner` | 五面 + 观测 |
| 准入与等待 | `admission` group（`kagari-admission` + `kagari-wait`） | 共享 `kagariAdmission` isolate |
| Job 观测 | `kagari-notify` | `quietMs: 300000`、`durationMs: 1800000` |
| Workflow | `workflows` group（`workflow-ptc` `tool-workflow` `tool-ralph`） | provider `spawn`；ralph `maxRounds: 64` |
| 会话工具 | `tool-ask-user` `tool-todo` `tool-web` `tool-present` | 官方行 |
| 压缩 | `compaction` group（`compaction-basic` `command-compact` `tool-result-pruner`） | 会话内事务 |

> **配置的落点是 YAML，不是设置页。** 调度层设置（models、roles、provider 策略、notify 默认值、goal 下限）都在 `presets/kagari/agent.cordis.yml` 里；官方行自己的设置仍走 DSH 的设置机制。改 YAML 或插件源码都要重启 dsh。

- `agent.cordis.yml` 是预设组合的唯一事实源。`!!js` 标量在加载时求值；本地插件名以 `./` 开头，加载时转成相对本仓库的 `file://` URL。
- isolate 不是可选项：`kagariAdmission`、`planMode`、`workflowEngine` 上的服务如果发布到 root realm，agent-preset 注册表会拒绝整个 preset 的 mount（见 `dsh-kagari#3`）。

## 什么时候需要重启

| 改动 | 生效方式 |
|---|---|
| `presets/kagari/**`：组合、插件源码、角色配置 | 重启对应 profile |
| `cordis.patch.yml`、bundle 的安装 / 升级 / 移除、bundle 顺序 | 重启对应 profile |
| `KAGARI_ROLES_ROOT` 等进程环境变量 | 重启（启动时读取） |
| 官方行的运行时设置 | 按 DSH 自身的设置机制 |

## 依赖方向

- **kagari 依赖 AgentPort，AgentPort 不依赖 kagari。** `dsh-kagari` 声明 `dsh-agentport` peer（可选）；profile 的 bundles 必须把 `dsh-agentport` 排在前面。
- AgentPort 是 **host bundle**：只注册 `agentport:<adapter>` provider，不注册任何模型工具。控制面只有 kagari 的 `spawn` / `send_message` / `subagent_read` / `interrupt` / `list`。
- internal 角色只走 native spawn，不依赖 AgentPort；external 角色在 provider 缺失时 fail loud。
- 角色 prompt 与技能正文在 `nolanho-harness`，本仓库只解析路径，不复制正文。

## 边界与未实现

- **native 子会话没有 `appendSystem` 槽**：external AgentPort 角色已通过 per-call prompt envelope 支持；native spawn 只有 persona 位的 `systemPrompt`。旧 host 上的 internal 角色用 `channel: user`。
- **父会话未物化时收不到唤醒**：结算留在账本里，下次物化后用 `list(include='pending')` 看到；escalated 条目保留 7 天。
- **`held` 在旧 host 上回退为 deny**：没有 `ctx.tools.supportsHeldDecision` 的宿主拿不到成功结果包络，没有 `ctx.jobs.supportsHeldJobs` 的宿主也不能让 held job 免占并发槽。
- **目录 / retention / 并发 cursor 预算**：上游没有 kagari 需要的一等公民面。
- **尚未发布 npm**：`package.json` 是 `private: true`，目前从仓库安装；`0.1.0` 是安装标识，不是 npm 版本号。
- **1 min 自动转后台是部署配置**：本机 shell provider（`dsh-shellout`，替代被禁用的 `bash-sandbox`）设了 `local.timeoutMs: 60000`，执行器默认是 120 s。它不是 kagari preset 的一部分；kagari 只改写 promote 警示文案。

## 验证状态

只写实际跑过的命令与观察到的状态。

在本仓库当前提交上跑过（2026-10-29）：

- `pnpm test`：267 个测试全部通过，0 失败（`node --test`，约 6.3 s）。

部署侧观察到的事实：

- 本机 `web` profile 的 `dsh.profile.bundles` 同时列出 `dsh-agentport` 与 `dsh-kagari`（前者在前），`agent-preset-registry.selectedDefault` 为 `kagari`。

**未验证 / 明确限制**：

- 未跑 `pnpm install --frozen-lockfile` 的安装烟雾，也未在其它机器 / 其它 DSH 版本上验证。
- 测试用手写的 fake ctx 驱动真实插件，不调用真实模型、也不跑真实 AgentPort runtime：覆盖行为契约，不代表真实模型质量或外部 runtime 的表现。
- Web 卡片的展示效果（spawn / read / list 的 `present*`）未逐个截图核验。

## 开发

```sh
pnpm install
pnpm test        # node --test，无需凭据
```

```text
cordis.patch.yml                 # bundle patch：插入 kagari / kagari-compaction host 行
src/index.js                     # 注册 agent preset
src/preset.js                    # 解析 presets/kagari/*.yml，本地插件名转 file:// URL
src/compaction.js                # kagari 压缩后端（手动 /compact 分支）
presets/kagari/
├── agent.cordis.yml             # 预设组合的唯一事实源
├── preset.yml                   # 显示名 / 描述 / order
└── plugins/
    ├── spawn/                   # spawn + interrupt；models.js 别名表、roles.js 角色表
    ├── control/                 # send_message + list
    ├── read/                    # subagent_read
    ├── wait/                    # wait_for
    ├── admission/               # forbidden / held / job_bypass
    ├── notify/                  # job 默认观测 + job_notify
    ├── heartbeat/               # 长时间子会话心跳
    ├── wake/                    # 结算账本 + 唤醒 tick
    ├── runner/                  # python / node 落盘执行
    ├── plan/                    # owner-only 的 plan 模式退出
    └── lib/                     # brief、child-log、watch、wake-ledger、scan-index、state、delegation、name、activity
tests/                           # node --test：行为契约 + 手写 ctx
SPEC.md                          # 调度器残余收口规格（R1–R8）
```

测试覆盖：preset 组合解析、本地插件路径、`KAGARI_ROLES_ROOT`、`subagent_read` 的 TerminalFact / 事件 / 超时、心跳事实、runner、admission 规则 / held / bypass、notify 触发器与最终结算、spawn / interrupt 语义、model alias 表、role registry（alias 解析、effort 覆盖、`allowedModels`、加载错误）、spawn→read→send→read 端到端、`wait_for` 四类条件与超时 / abort、plan / workflow 组合、child name 与无派生引用检查。

残余收口规格见 [SPEC.md](SPEC.md)。目标形态（会话 / epoch 模型、通知协议、Job 子系统、载体映射）的设计正文在 harness 仓库的 `kagari/` 目录，本仓库只实现当前切片，不复制设计正文。

## 许可与致谢

本包采用 **GPL-3.0-or-later**，见 [LICENSE](LICENSE)。预设里的官方行来自 DeepSeek Harness（MIT）；角色 prompt 与技能正文来自 `nolanho-harness`，版权与许可归该仓库；AgentPort 按其自身许可使用。本仓库与 [dsh-apollo](https://github.com/Menghuan1918/dsh-apollo) 同源，互相借鉴思想，实现各自独立。

名字致敬：`kagari` 取自 Key《Rewrite》Moon 线的女主角「篝」，仅借用意象，与 Key 无关联。
