# dsh-kagari（篝火）

篝火模式（`kagari`）是 DeepSeek Harness 上的一个**会话调度层** Agent preset。
它把会话当作持久数据，而不是短生命周期的进程：模型通过五个操作面工作，
异步优先，结果按事实交付。

> 目标形态（会话/epoch 模型、通知协议、Job 子系统、载体映射）在
> `nolanho-harness/kagari/` 的设计文档中，本仓库只实现当前切片，不复制设计正文。
> 残余收口规格见 [`SPEC.md`](SPEC.md)。

## 模型面

| 操作 | 当前工具名 | 说明 |
|---|---|---|
| spawn | `spawn` | 创建子会话并投递首条消息；自研工具，`delivery: caller`，支持 role/preset/model/cwd/name；name 独立于 label |
| send_message | `send_message` | 按 id 投递后续消息 |
| read | `subagent_read` | 等待任一目标结算，返回结束原因、子会话原文与持久 name；已结算目标立即返回 |
| interrupt | `interrupt` | 中止当前回合并保留 queued messages（keepInbox） |
| list | `list` | 查询 native + external 会话目录（children / descendants）；external 行带 AgentPort label |

`spawn` 使用 `delivery: caller`：管理器不向父会话推送结算通知。
internal 与 external 子会话都由 `subagent_read` / `interrupt` / `list` 访问；
external 的 terminal fact 与 label 由 AgentPort catalog 提供。
已结束的子会话从持久日志读取，运行中的子会话通过 scoped `subagent/end`
事件观察。

## 结构

```
cordis.patch.yml                 # bundle patch：插入 kagari host 行
src/index.js                     # 注入 agentPresets，注册预设
src/preset.js                    # 解析 presets/kagari/*.yml，解析本地插件 file:// URL
presets/kagari/
├── agent.cordis.yml             # 官方工具行 + 调度操作行
├── preset.yml                   # 展示名 / 描述 / order
└── plugins/
    ├── discipline/index.js      # kagari 运行纪律 prompt section
    ├── read/index.js            # subagent_read 工具
    ├── heartbeat/index.js       # 长时间子会话心跳
    ├── runner/index.js          # python / node 落盘执行
    ├── admission/index.js       # forbidden / held / job_bypass
    ├── notify/index.js           # job 输出触发器与 job_notify
    ├── spawn/index.js           # spawn（delivery caller）与 interrupt（keepInbox）
    ├── spawn/roles.js           # 角色注册表：prompt source、通道、spawn 默认值
    └── lib/state.js             # read 与 heartbeat 共享的读取时间
```

`agent.cordis.yml` 是预设组合的唯一事实源。`!!js` 标量在加载时求值；本地插件名
以 `./` 开头，加载时转成相对本仓库的 `file://` URL。

## 技能

技能内容是 harness 的职责：技能正文维护在 `nolanho-harness/skills/`，由该仓库
同步到 `~/.dsh/skills/`。kagari 只挂 `skill-filesystem` + `tool-skill`，暴露
技能目录（名称/描述/按需加载），不携带任何技能正文。

## 角色（role）

角色是 kagari 的调度策略，不是 AgentPort 的配置。角色把 prompt 渲染成
`user` / `system` / `appendSystem` 通道，并提供 `spawn` 默认值：

```yaml
- id: kagari-spawn
  config:
    rolesRoot: ../../../nolanho-harness
    roles:
      reviewer:
        source: subagents/reviewer
        channel: system
        model: deepseek-flash
        description: Reviewer
```

- `prompt` 与 `source` 二选一；`source` 可以是文件，也可以是目录（读目录里的
  `PERSONA.md`）。相对路径按 `presets/kagari/` 解析；harness 的角色目录可以
  直接作为 source。
- `channel: user` 把角色 prompt 放在任务前；`channel: system` 把角色 prompt
  作为子级 persona 前缀，要求 spawn provider 暴露 `capabilities.systemPrompt`
  （fork 的 native spawn 已提供，部署重启后生效）。`channel: appendSystem`
  是追加式通道；external AgentPort 角色已通过 per-call prompt envelope 支持，
  native spawn 还没有追加槽。internal 角色默认 `system`，external 角色默认
  `appendSystem`；旧 host 用 `channel: user`。
- 角色默认值：`model`（alias）、`cwd`、`preset`、`description`/`name`、
  `maxDepth`（只能收紧部署的 `maxDepth`）、`skillFilter`。`spawn` 的显式
  参数覆盖角色默认值。`kagari-spawn.config.defaultModel` 是未写 `model` 的
  角色的默认别名，`models` 是别名表；两者都必须指向表内条目。默认预设的
  defaultModel 是 `deepseek-flash`，表含 `deepseek-flash` / `glm-5.3` /
  `deepseek-v4-pro` / `gpt-6-sol` / `macaron-v1-venti`；这些 internal alias
  不适用于 external role，external 的 `model` 是 adapter model id，且不套
  defaultModel。`models` 条目在加载时校验（非空 alias/provider/model、alias
  唯一），非法 `maxDepth` 直接失败。角色 `source` 是绝对路径或相对
  `kagari-spawn.config.rolesRoot`（默认 preset root）；默认预设把 root 指向
  sibling `nolanho-harness`。
- `backend` 默认 `internal`；`agentport:<adapter>[:<harness>]` 走 AgentPort
  的 provider：角色 prompt 的 `system`/`appendSystem` 通过
  `agentOptions.agentport` 注入外部 runtime，`skillFilter.allow` 变成 per-call
  skills；`model` 是 adapter 的 model id（不走 internal 别名表）。external 子级
  现在进入 native catalog（`source: external`），`subagent_read` / `interrupt` /
  `list` 直接可访问；AgentPort 的 `agentport_send` / `agentport_wait` /
  `agentport_interrupt` 仍可用于原始控制。
  external 角色不接受 `preset` / `maxDepth`（AgentPort harness 拥有组装与
  depth），`skillFilter` 只支持 `allow`。
- 角色 id 出现在 `spawn` 的工具描述中；子会话 label 默认使用角色的
  description/name/id。

默认预设已带 8 个具名角色：`researcher` / `scout` / `tdd-tester` /
`implementer` / `reviewer` / `code-quality-reviewer` / `lark` / `roundtable`。
它们的 prompt 来自 harness 的 `subagents/<role>/PERSONA.md` 与
`skills/collective-intel/SKILL.md`；`lark` 固定 cwd 与 skillFilter，其余工程
角色继承调用方 cwd。`general`/自定义任务用不传 `role` 的 `spawn({ prompt })`。
工程角色默认走 `defaultModel`（`deepseek-flash`），`roundtable` 固定
`deepseek-v4-pro`；reviewer 投票可以显式传 `model: glm-5.3`。需要别的角色
模型时，在角色里加 `model`。

external 角色把 `backend` 指向 AgentPort provider 即可：

```yaml
      reviewer_codex:
        source: subagents/reviewer
        backend: agentport:codex       # 或 agentport:codex:<harness>
        channel: appendSystem
        model: <codex adapter model id>
```

它的 `model` 是 adapter model id，不走 internal alias；`skillFilter.allow`
会变成 per-call `skills`。external 子级进入 native catalog，`subagent_read` /
`interrupt` / `list` 可直接使用；`name` 映射为 AgentPort label。

## 安装与生效

```sh
dsh plugin --profile web add link:/root/code/dsh-kagari
# 或私有仓库
dsh plugin --profile web add 'github:NolanHo/dsh-kagari'
```

预设定义与本地插件在 host 启动时注册，安装或修改后需要重启 dsh 生效。

## 依赖方向

- **kagari 依赖 AgentPort，AgentPort 不依赖 kagari。** `dsh-kagari` 声明
  `dsh-agentport` peer dependency；profile 的 `dsh.profile.bundles` 必须把
  `dsh-agentport` 放在 `dsh-kagari` 之前。AgentPort 可以单独存在于 profile。
- AgentPort 是 **host bundle**（provider + `agentport_*` 工具），不是 kagari
  agent preset 的一行；agent preset 只组合 agent 面，不能挂 host plugin。
- internal 角色只走 native spawn，不依赖 AgentPort；external 角色需要
  AgentPort provider，缺失时 `spawn` 会 fail loud。external 的
  `agentport_send` / `agentport_wait` / `agentport_interrupt` 由 AgentPort
  bundle 提供。
- 本部署 profile 的顺序已经是 `dsh-agentport` → `dsh-kagari`。

## 当前切片与未实现项

已实现：

- preset 组合与五操作面全部由本仓库实现：`spawn` / `send_message` /
  `subagent_read` / `interrupt` / `list`
- `spawn`：`delivery: caller`（无结算推送）、preset/model alias/cwd；
  `name` 是写入子会话日志的独立持久 name，`description` 是展示 label；
  `interrupt` 保留 inbox；`send_message` / `list` 为本地控制工具
- **child name**：`spawn({ name })` 写标准的 `session/title` 事件
  （`source: user`，pin 住自动改名）到子会话；`list` 显示 `name (label)`，
  `subagent_read` 结果也带 `name`。label 仍是 descriptor 的展示字段，child id
  仍是唯一地址，冷恢复后名字仍可读
- **Web 卡片**：五个调度工具都声明 `presentCall` / `presentationMeta` /
  `presentResult`；Web UI 用 generic card 展示 spawn 的 child/name/label/role/model、
  read 的 terminal facts、list 的会话表和 send/interrupt 状态
- **role registry**：`spawn({ role })` 从 `roles` 配置解析 prompt 通道与
  model/defaultModel/cwd/preset/description/maxDepth/skillFilter；prompt 可来自
  inline 或 harness 的 `subagents/<role>/PERSONA.md`；internal 角色默认
  `channel: system`（fork 的 native spawn 暴露 `capabilities.systemPrompt`），
  external 角色默认 `appendSystem`，经 AgentPort prompt envelope 注入
- **plan / ralph / workflow**：官方 `planning` group（`dsh-plan-mode` +
  `exit_plan_mode`）与 `workflows` group（`workflow-ptc` + `tool-workflow` +
  `tool-ralph`，provider `spawn`，`maxRounds: 64`）
- `subagent_read`：已结算/运行中子会话、TerminalFact（turn、failure、
  usage、wall clock）、批量任一返回、600s 上限；结果带 `lastActivityAt` /
  `idleMs` / `toolCallsSinceLastRead`，超时或 `stall_after_ms` 触发时返回
  `pending[]` 与 `stalled`（等待可观测与止损）；`waitMs` 记录本次等待时长；
  usage 增加 `contextPeak` / `contextMean`（注意力账单）
- `kagari-heartbeat`：首次 10min、之后 30min 的事实心跳，10min 静默窗口，
  wake budget
- **brief 软结构**：spawn 首条消息按 `GLOBAL GOAL / ACCEPTANCE / CONSTRAINTS /
  SCOPE / INTERACTION` 五段引导（prompt 模板，不强制）；spawn 返回并在
  read/list 结果里带 `briefComplete` 五元组（只做存在性审计，不阻塞）
- **list**：`status=running|inactive` 过滤；子会话行带 `lastActivityAt` 与
  `usageBrief`（`ctxNk outNk`）；`briefComplete` 随行展示
- **会话复用软提示**：`kagari-discipline` prompt 写明"同一 workspace 的后续
  任务优先 `send_message` 复用已结算会话"，不做机制默认
- `kagari-runner`：`python` / `node` 落盘脚本，前台有界执行，后台走 jobs
- `kagari-admission`：forbidden / held / TTL / `job_bypass`，并覆写原生
  promote 警示文案；在支持 `ctx.tools.supportsHeldDecision` 的 host 上返回
  成功的 held 结果（无 `Error:` 包络）；在支持 `ctx.jobs.supportsHeldJobs`
  的 host 上 held job 不占 per-owner 并发槽，`job_bypass` 通过
  `ctx.jobs.release` 启动；否则各自回退旧行为
- `kagari-notify`：输出阈值/关键词/静默时间触发、`job_notify` 重定向与
  wake budget；附加策略时持有一个 live wait，让 tool-jobs 在结算时跳过自己的
  完成通知，由 kagari-notify 发送最终 settlement 通知
- skill surface：`skill-filesystem` + `tool-skill`；技能正文在
  `nolanho-harness`
- job settlement 的 log-only 记录：jobs registry 已自动写
  `job/registered` / `job/settled`，无需额外插件
- 1min 自动转后台：本部署的 base `bash-sandbox` 已配置
  `timeoutMs: 60000`；上游默认 120s 属于部署配置项
- **goal**：补回官方 `command-goal` + `tool-goal` 行
  （`/goal`、`create_goal`、`get_goal`、`update_goal`），由 host goal
  服务与 driver 承载。kagari 从设计文档重建时只保留调度原语，goal 属于
  编排能力，之前被裁掉；它是官方 host 能力，不属于 fork 缺口。
  `tool-goal` 设置 `minGoalRounds: 200`：模型估算的 `max_goal_rounds`
  低于 200 会被抬到 200，且模型可见提示要求往大估算。

尚未实现或属于上游缺口：

- **native 子会话的 `appendSystem` 槽**：external AgentPort 角色已通过
  per-call prompt envelope 支持；native spawn 仍只有 persona 位的
  `systemPrompt`。旧 host 上的 internal role 用 `channel: user`。
- **目录/retention/并发 cursor 预算**：上游未提供 kagari 所需的一等公民面

## 开发

```sh
pnpm install
pnpm test
```

测试覆盖 preset 组合解析、本地插件路径、`subagent_read` 的 TerminalFact/事件/
超时、心跳事实、runner 前台/后台、admission 规则/held/bypass、notify 触发器与
最终结算、spawn/interrupt 语义、role registry（prompt 通道、默认值覆盖、
source 加载、配置校验、external AgentPort 选项）、plan/workflow preset 组合、
child name/cards 与无派生引用检查。

## 许可

GPL-3.0-or-later，见 [`LICENSE`](LICENSE)。
