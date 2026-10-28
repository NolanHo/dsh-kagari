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
| spawn | `spawn` | 创建子会话并投递首条消息；自研工具，`delivery: parent`（final 状态推一条结算通知）；role 或 model alias 解析 backend/产品 model/effort，结果回报解析后的三元组；name 独立于 label |
| send_message | `send_message` | 按 id 投递后续消息 |
| read | `subagent_read` | 等待任一目标结算，返回结束原因、子会话原文与持久 name；已结算目标立即返回 |
| interrupt | `interrupt` | 中止当前回合并保留 queued messages（keepInbox） |
| list | `list` | 查询 native + external 会话目录（children / descendants）；external 行带 AgentPort label |
| wait | `wait_for` | 阻塞到外部状态成立（file/command/pid/sleep）；调度器内部轮询，不建 job、不发完成通知 |

`spawn` 使用 `delivery: parent`：子会话进入 final 状态时，管理器向父会话推送
一条结算通知（含终态措辞与子会话自己的收尾文本）；同一策略还把父 session id
与 `send_message` 的回话指引注入子会话 prompt。`subagent_read` 仍保留为显式
收割面——需要子会话的 verbatim terminal fact 或必须阻塞时使用。
internal 与 external 子会话都由 `subagent_read` / `interrupt` / `list` 访问；
external 的 terminal fact 与 label 由 AgentPort catalog 提供。
`kagari-wake` 的账本退回兜底：host 通知已插入父 inbox 时，同一结算不再由 tick
重复唤醒；崩溃、监听丢失或跨重启的结算仍会被 tick 覆盖。
已结束的子会话从持久日志读取，运行中的子会话通过 scoped `subagent/end`
事件观察。

### delegation.waitByDefault

```yaml
- id: kagari-spawn
  config:
    delegation:
      waitByDefault: true    # true = 建议阻塞；false = 建议异步
```

只影响 `kagari-discipline` 注入的**建议**措辞：`true` 时「没有可独立推进的
工作就用 `subagent_read` 等」，`false` 时「派完继续推进，下一步真依赖结果才
read」。`spawn` 仍然立即返回，`subagent_read` 仍是显式调用，任何工具 schema
都不随该值变化。

## 模型别名（models）

调用方只选 **role** 或 **model alias**，从不选 backend：alias 在配置里钉死
backend + 产品 model id + reasoning effort，`spawn` 结果如实回报解析出的三元组。

```yaml
- id: kagari-spawn
  config:
    defaultModel: deepseek-flash        # 只对 internal 角色生效
    models:
      # internal alias：native LLM provider（backend 省略或 internal）
      - { alias: deepseek-flash, provider: pai-ds, model: deepseek-flash, reasoningEffort: high }
      # external alias：AgentPort 适配器，不得写 provider
      - { alias: gpt-6.1-sol, backend: agentport:omp, model: gpt-6.1-sol, reasoningEffort: high }
```

- `backend` 省略或 `internal`：internal alias，必须写 `provider`；
  `spawn` 生成 `agentOptions.{provider,model,reasoningEffort}`。
- `agentport:<adapter>[:<harness>]`：external alias，只写产品 model id，
  **不得**写 `provider`；effort 进 per-call 的 `agentOptions.agentport`。
- 加载期校验（fail loud）：alias 唯一、`model` 非空、backend 语法、
  `reasoningEffort` 非空字符串、`maxTokens` 仅 internal、external alias 不写
  `provider`；非法配置让 preset 直接加载失败，而不是退回 provider 默认值。
- 没有 role 时，external alias 直接路由到该 alias 的 AgentPort provider；
  `spawn` 仍回报 `backend` / `model` / `reasoningEffort`。

### provider 策略

```yaml
- id: kagari-spawn
  config:
    providerPreference: [agentport, native]   # 默认值；native family 开关
    allowNative: true                         # 默认值；false 时硬屏蔽 native
```

- alias/role 的 backend 仍然钉死 family：internal 走 host native provider，
  `agentport:<adapter>` 走该 adapter。显式 external backend 不会被这个列表覆盖。
- `providerPreference` 是 **native family 的闸门**，不是跨 family 的自动选路：
  它只接受 `agentport` / `native`，不能为空、不能重复；`agentport` 让
  external-only 配置保持合法，列表顺序不改变任何已解析的 backend。
  `allowNative: false` 从候选中硬剔除 native spawn/fork。两者同时把 native
  关掉会让 `spawn` 在加载期报「no delegation provider is enabled」。
- `spawn` 在调用时做能力探测：目标 provider 未注册就 fail loud，并列出实际
  注册的 provider；不会静默回落到另一条路径。
- `mode: fork` 只能走 native fork provider；`allowNative: false` 时明确报错
  「fork requires the native fork provider」。
- agentport 是可选的 peer。没有 agentport 的部署里，`providerPreference`
  保持默认也能用 internal alias 照常委派。

### spawn 参数

| 参数 | internal（native） | external（AgentPort） |
|---|---|---|
| `mode` | `spawn`（默认）或 `fork`；`fork` 继承父会话已完成回合；non-`user` 角色 prompt 折进 user 消息（fork provider 没有 system slot） | 不接受，传了就 fail loud |
| `tools` | 不接受：host 没有 per-call tool allowlist，用 Agent Preset 固定工具面 | `agentOptions.agentport.tools` allowlist |
| `skills` | `request.skillFilter = { allow }` | `agentOptions.agentport.skills` |
| `images` | 不接受 | 作为 prompt content block 交给 adapter（需 host attachment service） |

四个参数都是**缺失即不产生键**：显式空数组会被拒绝，避免把「没配置」误读成
「允许零个」。`skills` 显式传入时覆盖角色的 `skillFilter`。`tools` / `images`
在 native 路径上不会被静默丢弃，而是直接报错。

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
    ├── wake/index.js            # 结算必达：账本 + 数据化唤醒 tick
    ├── runner/index.js          # python / node 落盘执行
    ├── admission/index.js       # forbidden / held / job_bypass + wait 探针共用判定
    ├── notify/index.js           # job 默认观测与 job_notify
    ├── wait/index.js            # wait_for：调度器负责的 file/command/pid/sleep 等待
    ├── plan/index.js            # 模型不能退出 plan 模式；owner 的 /go 退出并授权执行
    ├── spawn/index.js           # spawn（delivery parent）与 interrupt（keepInbox）
    ├── spawn/models.js          # 模型别名表：backend + 产品 model + effort 校验
    ├── spawn/roles.js           # 角色注册表：prompt source、通道、别名/effort/spawn 默认值
    ├── lib/delegation.js        # delegation.waitByDefault 的共享姿态
    ├── lib/state.js             # read 与 heartbeat 共享的读取时间
    ├── lib/child-log.js         # 子会话日志：增量读取、结算判定、epoch 基线
    ├── lib/watch.js             # 在观察中的子会话注册表（心跳与 wake 共用）
    ├── lib/wake-ledger.js       # 未收割结算的持久账本
    └── lib/scan-index.js        # reconcile 的 revision 索引与轮转游标
```

`agent.cordis.yml` 是预设组合的唯一事实源。`!!js` 标量在加载时求值；本地插件名
以 `./` 开头，加载时转成相对本仓库的 `file://` URL。

## 技能

技能内容是 harness 的职责：技能正文维护在 `nolanho-harness/skills/`，由该仓库
同步到 `~/.dsh/skills/`。kagari 只挂 `skill-filesystem` + `tool-skill`，暴露
技能目录（名称/描述/按需加载），不携带任何技能正文。

## 角色（role）

角色是 kagari 的调度策略，不是 AgentPort 的配置。角色把 prompt 渲染成
`user` / `system` / `appendSystem` 通道，并把模型面钉在已配置的 alias 上：

```yaml
- id: kagari-spawn
  config:
    rolesRoot: ../../../nolanho-harness
    roles:
      reviewer:
        source: subagents/reviewer
        backend: agentport:omp
        model: gpt-6.1-sol        # models 表里的 external alias
        reasoningEffort: high
        channel: appendSystem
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
- `model` 是**已配置的 alias**（不是 adapter model id）：选定 alias 同时钉死
  backend 与产品 model id；`reasoningEffort` 覆盖该 alias 的 effort。角色默认值
  还有 `cwd`、`preset`、`description`/`name`、`maxDepth`（只能收紧部署的
  `maxDepth`）、`skillFilter`；`spawn` 的显式参数覆盖这些默认值。
  `defaultModel` 只填 internal 角色缺失的 `model`。
- `allowedModels`（可选）限定调用方可以传哪些 alias：必须是非空、无重复的
  字符串数组，每个 alias 都要存在于 `models` 表且解析到角色同一个 backend，
  角色的默认 model（其 `model`，或 internal 角色的 `defaultModel`）必须在表内。
  不写时保持原行为（任何同 backend 的 alias 都能覆盖）。工具描述会显示可覆盖
  列表，例如 `reviewer — agentport:omp gpt-6.1-sol, effort high; overrides:
  claude-opus-5.5`；传了表外 alias 直接 fail loud 并列出允许项。
- 加载期校验（这条是「问 GPT 实际问了 DeepSeek」的根因修复）：
  - external 角色必须写 `model`，缺失即加载失败；
  - 角色 `backend` 与 alias 解析出的 backend 不一致是加载错误；
  - 显式 `backend: internal` + external alias 是加载错误；
  - 省略 `backend` + external alias 时，角色按该 alias 变成 external，
    并遵守 external 角色的限制；
  - `reasoningEffort` 必须是非空字符串，且要有一个生效的 alias；
  - `allowedModels` 的条目未知、backend 与角色不一致、重复、为空，或默认
    model 不在表内，都是加载错误；
  - 非法 `maxDepth` 直接失败。
  角色 `source` 是绝对路径或相对 `kagari-spawn.config.rolesRoot`（默认 preset
  root）；默认预设把 root 指向 sibling `nolanho-harness`。
- `backend` 默认 `internal`；`agentport:<adapter>[:<harness>]` 走 AgentPort
  的 provider：角色 prompt 的 `system`/`appendSystem` 通过
  `agentOptions.agentport` 注入外部 runtime，`skillFilter.allow` 变成 per-call
  skills，`model`/`reasoningEffort` 也在这个 envelope 里。external 子级
  进入 native catalog（`source: external`），`subagent_read` / `send_message`
  / `interrupt` / `list` 直接可访问——AgentPort 不再注册任何 `agentport_*`
  模型工具，控制面只有 kagari 这一套。
  external 角色不接受 `preset` / `maxDepth`（AgentPort harness 拥有组装与
  depth），`skillFilter` 只支持 `allow`。
- 角色 id 与它的 backend/产品 model/effort 会出现在 `spawn` 的工具描述中
  （如 `reviewer — agentport:omp gpt-6.1-sol, effort high`）；子会话 label
  默认使用角色的 description/name/id。`spawn` 结果与 Web 卡片回报解析出的
  `backend` / `model` / `reasoningEffort`。

默认预设已带 9 个具名角色：`researcher` / `scout` / `tdd-tester` /
`implementer` / `reviewer` / `consult` / `code-quality-reviewer` / `lark` /
`roundtable`。它们的 prompt 来自 harness 的 `subagents/<role>/PERSONA.md`、
`skills/collective-intel/SKILL.md` 与 `consult` 的内联 prompt；`lark` 固定 cwd
与 skillFilter，其余工程角色继承调用方 cwd。`general`/自定义任务用不传 `role`
的 `spawn({ prompt })`。

- 工程角色（researcher/scout/tdd-tester/implementer/code-quality-reviewer）
  走 `defaultModel`（`deepseek-flash`，internal），`roundtable` 固定
  `deepseek-v4-pro`（internal）。
- `reviewer` 与 `consult` 都是 external：`agentport:omp`，effort `high`，
  `appendSystem`，并且**都接受两个模型**。`reviewer` 默认 `gpt-6.1-sol`、
  `consult` 默认 `claude-opus-5.5`，两边 `allowedModels` 都是
  `[gpt-6.1-sol, claude-opus-5.5]`。`consult` 用内联的只读专家顾问 prompt
  （证据先行，返回结论/证据/未知/验证步骤，不改代码）。
- 需要别的角色模型时，在角色里加 `model: <alias>`；调用方临时换模型就传
  `spawn({ model })`，但必须与角色解析到同一个 backend，且角色声明了
  `allowedModels` 时必须在表内，否则 fail loud。

external 角色的 `model` 必须是 external alias。`backend` 可省略（由 alias 决定），
也可显式写出，但两者必须指向同一个 backend：

```yaml
      reviewer_claude:
        source: subagents/reviewer
        backend: agentport:omp        # 可省略；写了就必须与 alias 的 backend 一致
        model: claude-opus-5.5        # models 表里的 external alias
        reasoningEffort: high
        channel: appendSystem
```

`model` 只写 alias（表内条目），不写 adapter model id；external alias 的产品
model id 还必须落在部署 profile 的 `agentport.providers.<adapter>.allowedModels`
内（AgentPort 在 provider 侧仍会校验该白名单）。`skillFilter.allow`
会变成 per-call `skills`；`spawn({ skills })` 显式覆盖它。external 子级进入
native catalog，`subagent_read` / `send_message` / `interrupt` / `list` 可
直接使用；`name` 映射为 AgentPort label。图片走 `spawn({ images })`，作为
prompt content block 交给 adapter。

### 双塔（double-tower）审查

复杂或高风险变更不接受单一模型的批准：同时派两个独立审查塔，让两个模型各自
独立判断。两个角色都接受两个模型，所以可以混搭，也可以让同一角色换模型：

```js
// 同一条 assistant 响应里并行发出（不是先后串行）
spawn({ role: "reviewer", model: "gpt-6.1-sol", prompt: brief })
spawn({ role: "consult",  model: "claude-opus-5.5", prompt: brief })

// 或者同一个 reviewer 角色，两塔用不同模型
spawn({ role: "reviewer", model: "gpt-6.1-sol", prompt: brief })
spawn({ role: "reviewer", model: "claude-opus-5.5", prompt: brief })
```

- 两塔保持独立：给同一份 brief 与证据路径，但在它返回前不要把一塔的发现给
  另一塔看。
- 用 `subagent_read` 收集两边结果，blocking / should-fix 取并集，结论取最严格
  的一档；分歧本身是一条 finding，不是投票平局。
- 单模型的 APPROVED 不足以放行复杂变更。

## 等待（wait_for）

`wait_for(condition, unless?, timeout_ms?, interval_ms?)` 由调度器负责等待，替代
`sleep 700; ssh node 'grep -c step: /tmp/run.log'` 这类会被提升为 background
job、每条都发完成通知的轮询。等待期间不产生额外对话轮次。

```json
{"condition": {"kind": "file", "path": "/tmp/run.log", "minLines": 12}, "timeout_ms": 1800000}
{"condition": {"kind": "command", "command": "grep -q 'step: 12' /tmp/run.log", "expectExit": 0}}
{"condition": {"kind": "command", "command": "ssh node 'journalctl -u app -n 20 --no-pager'", "contains": "listening on"}}
{"condition": {"kind": "command", "command": "grep -c step: /tmp/run.log", "expectRegex": "^[1-9]"}}
{"condition": {"kind": "file", "path": "/tmp/run.log", "contains": "step: 12"}, "unless": {"kind": "pid", "pid": 12345}}
{"condition": {"kind": "pid", "pid": 12345}}
{"condition": {"kind": "sleep", "ms": 30000}}
```

- `file`：`path` 相对 session cwd 解析；`exists`（默认 true）、`minLines`
  （完整行数，`wc -l` 语义）、`contains`（字面子串，匹配**原始文件内容**、
  区分大小写，不做空白归一化），写出的子句必须全部满足；
  `exists: false` 等待路径消失，不能与另外两者组合。
- `command`：每轮通过 `ctx.shell` 执行一次探测命令，单轮超时取
  `min(30s, 剩余等待预算)`，探测超出预算即按外层超时返回。
  stdout 的**尾部空白**（含 `print()` / `echo` 补的换行、CR）在匹配时忽略，
  文本内部原样保留，所以 `^200$` 能命中 `200\n`，而 `.` 不会跨行；`last` 观察里
  保存的是原始输出，供诊断。
  三个子句写出的都必须满足：`expectExit`（退出码）、`contains`（字面子串，
  区分大小写；needle 与 stdout 都做**内部**空白折叠——连续空白含换行折叠成一个
  空格，所以跨行片段也能命中；needle **自身的首尾空白保留为边界**，`" 200 "`
  命中被空格隔开的 200，不会命中 `HTTP 1200` 的尾部）、`expectRegex`（JS 正则，
  **原样或去掉尾随空白的 stdout 任一匹配即可**——写 `\n`、`\t`、连续空格的旧
  正则照旧有效，多行正则内部的换行也不会被折叠）；
  一个都不写时只要求退出码为 0。**推荐让探测命令自己判断**（`grep -q`、
  `curl -sf`、`test -f`），用 `expectExit` 收口；需要匹配输出时优先 `contains`，
  正则只用于真正需要分支的情况。
  探测命令同样过 kagari admission（注入 `kagariAdmission` 服务的同一份判定）：
  forbidden 规则直接拒绝、不执行；held 规则也拒绝（等待探针里没有 job 可
  bypass）。
- `unless`（可选）：**护栏条件**，取 `file` / `command` / `pid`（`sleep` 不行——它一定满足，
  会立刻结束等待）。每轮先看 `condition`：未满足时再查护栏；护栏成立后按下面的「再读
  一次」规则返回 `unlessMatched: true` 并带上 `unlessLast` 观察，用于「生产者已经死了，
  再等也没意义」——
  例如 `{"kind": "file", "path": "/tmp/run.log", "contains": "step: 12"}` 配
  `{"kind": "pid", "pid": 12345}`。同一轮里 `condition` 满足优先于护栏成立（不会把已经
  到达的状态判成放弃）：护栏成立后还会用剩余预算**再读一次条件**——只有这次读到
  「已应答且预算内」的结果才算数：满足就按成功返回（生产者可能刚好在两次探测之间写完
  再退出），否则报 `unlessMatched`。已应答但不满足的再读会刷新 `last`（那是最新的真实
  观察）；没应答（探针没起来或被超时截断）时保留之前的 `last`。
  command 护栏同样过 kagari admission，判定方式和其它 command 条件一样（默认退出码 0
  即成立），所以**护栏要写成「生产者已经不在时成功」**，写反了会在它活着时就放弃等待。
  本地进程直接用 `{"kind": "pid"}`。远端进程没有可靠的「不存在 vs 权限不足」区分：
  `kill -0` 在 EPERM 时同样返回失败，`! kill -0` 还会把 ssh 断连（255）算成成功，所以
  远端护栏应优先用生产者自己写出的终态信号（结束时的 flag 文件、最后一行日志），而不是
  猜进程状态。
- `pid`：进程不存在即满足（`EPERM` 视为仍存在）。
- `sleep`：调度器自己的等待，同样受 timeout 约束；它没有轮询，所以不接受 `unless`。
- 默认 timeout 600000ms（上限 1800000），interval 5000ms（最小 250，上限
  60000）。超时返回 `{satisfied: false, timedOut: true}`（不是错误）；调用被
  中断返回 `{satisfied: false, aborted: true}`；结果固定带 `waitedMs` /
  `attempts` 与一个有界的 `last` 观察（路径/行数/退出码/stdout 尾部/pid）。
- 它**不创建 job、不发完成通知**，也不走 jobs registry。
- 长等待前先干跑一次：给 20s 左右的短预算跑一遍，看 `last` 里的真实输出。探针本身跑
  不起来（命令不存在、文件不存在、输出形状不对）会立刻暴露，而不是拖到 20 分钟超时才
  看见。（`timeout_ms: 0` 是「一次观测后按超时返回」，不查 `unless`；它给 command 探针
  的截止时间只有 1ms，探针很可能直接被杀，不适合当干跑。）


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
- AgentPort 是 **host bundle**（只注册 `agentport:<adapter>` provider），不是
  kagari agent preset 的一行；agent preset 只组合 agent 面，不能挂 host plugin。
  AgentPort 不注册模型工具，控制面只有 kagari 的 `spawn` / `send_message` /
  `subagent_read` / `interrupt` / `list`。
- internal 角色只走 native spawn，不依赖 AgentPort；external 角色需要
  AgentPort provider，缺失时 `spawn` 会 fail loud，并列出实际注册的 provider。
- 本部署 profile 的顺序已经是 `dsh-agentport` → `dsh-kagari`。

## 当前切片与未实现项

已实现：

- preset 组合与五操作面全部由本仓库实现：`spawn` / `send_message` /
  `subagent_read` / `interrupt` / `list`，外加调度器自己的 `wait_for`
- `spawn`：`delivery: parent`（final 状态一条结算通知）、preset/role/model
  alias/cwd、
  `mode` / `tools` / `skills` / `images`；provider 解析做能力探测，
  `providerPreference` / `allowNative` 让部署选择 family 与是否屏蔽 native；
  `name` 是写入子会话日志的独立持久 name，`description` 是展示 label；
  `interrupt` 保留 inbox；`send_message` / `list` 为本地控制工具
- **model alias 驱动 dispatch**：`models` 条目带 backend（internal 或
  `agentport:<adapter>[:<harness>]`）、产品 model id 与 effort；`spawn` 解析
  role/alias 后回报 `backend` / `model` / `reasoningEffort`，调用方没有
  backend 参数
- **child name**：`spawn({ name })` 写标准的 `session/title` 事件
  （`source: user`，pin 住自动改名）到子会话；`list` 显示 `name (label)`，
  `subagent_read` 结果也带 `name`。label 仍是 descriptor 的展示字段，child id
  仍是唯一地址，冷恢复后名字仍可读
- **Web 卡片**：调度工具都声明 `presentCall` / `presentationMeta` /
  `presentResult`；Web UI 用 generic card 展示 spawn 的
  child/name/label/role/backend/model/effort、read 的 terminal facts、list 的
  会话表、send/interrupt 状态与 wait_for 的等待结果
- **role registry**：`spawn({ role })` 从 `roles` 配置解析 prompt 通道与
  model alias/effort/defaultModel/cwd/preset/description/maxDepth/skillFilter；
  prompt 可来自 inline 或 harness 的 `subagents/<role>/PERSONA.md`；internal
  角色默认 `channel: system`（fork 的 native spawn 暴露
  `capabilities.systemPrompt`），external 角色默认 `appendSystem`，经
  AgentPort prompt envelope 注入；`consult` 使用内联的只读专家顾问 prompt
- **`wait_for`**：`file` / `command` / `pid` / `sleep` 四类条件，调度器内部
  轮询，不建 job、不发完成通知；command 探针受剩余预算约束并复用
  admission 判定（`kagariAdmission` 服务，两行同处一个 isolate realm）；
  超时与中断都是结果而不是错误
- **plan / ralph / workflow**：官方 `planning` group（`dsh-plan-mode` +
  `kagari-plan`）与 `workflows` group（`workflow-ptc` + `tool-workflow` +
  `tool-ralph`，provider `spawn`，`maxRounds: 64`）
- **plan 模式由 owner 退出**：`kagari-plan` 在 plan 模式下拦截
  `exit_plan_mode` 并拒绝——模型对"我讲完了"的判断不等于 owner 的"我理解了、
  可以做"；owner 的 `/go` 通过 `ctx.planMode.set(agent, false)` 真正退出并授权
  执行，同时 steer 一条通知要求模型自己 `create_goal`（objective 取自动机层，
  不硬建），`plan` 提示词也据此改写（不再要求 call `exit_plan_mode`）。插件与
  `plan-mode` 同处一个 `planMode` isolate realm
- `subagent_read`：已结算/运行中子会话、TerminalFact（turn、failure、
  usage、wall clock）、批量任一返回、600s 上限；结果带 `lastActivityAt` /
  `idleMs` / `toolCallsSinceLastRead`，超时或 `stall_after_ms` 触发时返回
  `pending[]` 与 `stalled`（等待可观测与止损）；`waitMs` 记录本次等待时长；
  usage 增加 `contextPeak` / `contextMean`（注意力账单）
- `kagari-heartbeat`：首次 10min、之后 30min 的事实心跳，10min 静默窗口，
  wake budget；事实从子会话自己的日志增量折叠，不依赖生命周期事件——spawn 的
  parent delivery 只为 final 状态推通知，续轮（`send_message`）不发布 manager
  的生命周期边，日志是唯一对所有子会话都成立的观察面（`plugins/lib/watch.js`
  记录观察位点）
- `kagari-wake`：结算账本 + 数据化 tick。`spawn` / `send_message` / AgentPort 工具
  把子会话登记进 `watch` 注册表，tick 读子会话日志的 `turn/end` 作为结算事实（唯一
  权威来源），`subagent/end` 只做触发；结算后 watch 留在原处进入下一 epoch（续轮
  仍被观察），只有长时间无活动的记录才被回收。host 结算通知插入父 inbox 时
  （`agent/inbox/inserted` + `source.kind === 'subagent-settled'`），账本把该
  child 记为已通知，tick 不再为同一结算发第二条；通知丢失时才由账本兜底。
  父会话正在 `subagent_read` 等这个 child 时，read 的返回值就是收割：post-execute
  只在本次 read 实际返回该 child 时移除那条重复通知；超时/未返回则保留。
  另有按 `scanFloor` 补盲的 reconcile
  （只覆盖进程看不见的窗口，不回填历史）。心跳只对运行中的轮发送（`turn/end` 后
  静默，续轮从该轮起点重新计时）。**边界**：父会话未物化时收不到唤醒，只能在下次
  物化后用 `list(include='pending')` 看到；escalated 条目保留 7 天
- **brief 软结构**：spawn 首条消息按 `GLOBAL GOAL / ACCEPTANCE / CONSTRAINTS /
  SCOPE / INTERACTION` 五段引导（prompt 模板，不强制）；spawn 返回并在
  read/list 结果里带 `briefComplete` 五元组（只做存在性审计，不阻塞）
- **list**：`status=running|inactive` 过滤；子会话行带 `lastActivityAt` 与
  `usageBrief`（`ctxNk outNk`）；`briefComplete` 随行展示
- **会话复用软提示**：`kagari-discipline` prompt 写明"同一 workspace 的后续
  任务优先 `send_message` 复用已结算会话"，不做机制默认
- **并行准则（`kagari-discipline` 的 Parallelism 节）**：并行只由"独立"决定——
  ① 必须独立的角色永远单独跑：`tdd-tester`、subagent review（作者不得是审查者）、
  `scout`/调研/搜索/代码阅读；② 多模块编写与自己并行：两件以上工作且 brief 能承载
  上下文时两件都外派、`subagent_read` 收集；其中一件依赖无法转交的上下文时，
  自己做信息损失大的那件、外派另一件，两者同时运行；只有一件工作时，在干活期间
  派出不阻塞的后续（预研、侦察、下一步注定要用的 review）；③ 明确"不要空转、
  不要当传话员"：需要上下文的活自己做，需要独立性的活外派。token 预算只决定
  同时跑多少，不决定该不该并行
- `kagari-runner`：`python` / `node` 落盘脚本，前台有界执行，后台走 jobs
- `kagari-admission`：forbidden / held / TTL / `job_bypass`，并把编译后的规则
  以 `kagariAdmission` 服务发布给 kagari 自有探针（`wait_for` command 条件）；
  provider 与消费者是同一个 `cordis:group` 的成员，group 上 `isolate` 该服务名
  ——隔离 realm 之外的 preset 服务会写进 root realm，agent-preset 注册表会拒绝
  整个 preset 的 mount；并覆写原生
  promote 警示文案；在支持 `ctx.tools.supportsHeldDecision` 的 host 上返回
  成功的 held 结果（无 `Error:` 包络）；在支持 `ctx.jobs.supportsHeldJobs`
  的 host 上 held job 不占 per-owner 并发槽，`job_bypass` 通过
  `ctx.jobs.release` 启动；否则各自回退旧行为
- `kagari-notify`：job 观测默认开启——每个 job 注册即建 policy，内容阈值/关键词、
  `quiet` 停滞（默认 5m）与 `duration` 超期（初值上限 10min，2× 延长至 4h）分别判定，
  另有距上次关注 4h 的注意力兜底；`job_output` 读取即重置停滞计时器与待消费标记。
  同一 job 的同类告警一次性 + 重新武装，无 cooldown；上一条通知未被消费时跳过新通知
  并累计内容（结算通知不受挤占），连续未读按 wake budget 降级为注入。`job_notify`
  覆盖单个 job 的 `expect` / 关键词 / 阈值；`bash` 接受 `expect: { duration, quiet }`
  并在越界或 observer 二次 clamp 时把生效值回显进工具结果（含 held/promoted）。
  显式策略持有一个 live wait，让 tool-jobs 在结算时跳过自己的完成通知，由
  kagari-notify 发送最终 settlement 通知；默认策略的完成通知仍由宿主 tool-jobs 负责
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
最终结算、spawn/interrupt 语义、model alias 表（backend 语法/effort/冲突）、
role registry（alias 解析、effort 覆盖、allowedModels 白名单与加载错误、缺
model / backend 不一致 / internal + external alias 的加载错误）、spawn 解析
三元组与 external alias 无 role 路径、
`wait_for` 的 file/command/pid/sleep、超时与 abort、plan/workflow preset 组合、
child name/cards 与无派生引用检查。

## 许可

GPL-3.0-or-later，见 [`LICENSE`](LICENSE)。
