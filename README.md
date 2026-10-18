# dsh-kagari（篝火）

篝火模式（`kagari`）是 DeepSeek Harness 上的一个**会话调度层** Agent preset。
它把会话当作持久数据，而不是短生命周期的进程：模型通过五个操作面工作，
异步优先，结果按事实交付。

> 目标形态（会话/epoch 模型、通知协议、Job 子系统、载体映射）在
> `nolanho-harness/kagari/` 的设计文档中，本仓库只实现当前切片，不复制设计正文。

## 模型面

| 操作 | 当前工具名 | 说明 |
|---|---|---|
| spawn | `spawn` | 创建子会话并投递首条消息（原生 spawn provider，深度上限 3） |
| send_message | `send_message` | 按 id 投递后续消息 |
| read | `subagent_read` | 等待任一目标结算，返回结束原因与子会话原文；已结算目标立即返回 |
| interrupt | `interrupt_agent` | 中止当前回合，会话仍可继续 |
| list | `list_agents` | 查询子会话目录 |

`subagent_read` 是预设本地插件：已结束的子会话从持久日志读取，运行中的子会话
通过 scoped `subagent/end` 事件观察。框架的结算通知与本工具独立；本版本不抑制
通知（awaited 是后续 seam）。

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
    ├── notify/index.js          # job 输出触发器与 job_notify
    └── lib/state.js             # read 与 heartbeat 共享的读取时间
```

`agent.cordis.yml` 是预设组合的唯一事实源。`!!js` 标量在加载时求值；本地插件名
以 `./` 开头，加载时转成相对本仓库的 `file://` URL。

## 技能

技能内容是 harness 的职责：技能正文维护在 `nolanho-harness/skills/`，由该仓库
同步到 `~/.dsh/skills/`。kagari 只挂 `skill-filesystem` + `tool-skill`，暴露
技能目录（名称/描述/按需加载），不携带任何技能正文。

## 安装与生效

```sh
dsh plugin --profile web add link:/root/code/dsh-kagari
# 或私有仓库
dsh plugin --profile web add 'github:NolanHo/dsh-kagari'
```

预设定义与本地插件在 host 启动时注册，安装或修改后需要重启 dsh 生效。

## 当前切片与未实现项

已实现：

- preset 组合与五操作面：`spawn` / `send_message` / `subagent_read` /
  `interrupt_agent` / `list_agents`
- `subagent_read` v1：已结算/运行中子会话、TerminalFact（turn、failure、
  usage、wall clock）、批量任一返回、600s 上限
- `kagari-heartbeat`：1h 事实心跳、10min 静默窗口、wake budget
- `kagari-runner`：`python` / `node` 落盘脚本，前台有界执行，后台走 jobs
- `kagari-admission`：forbidden / held / TTL / `job_bypass`，并覆写原生
  promote 警示文案
- `kagari-notify`：输出阈值/关键词/静默时间触发、`job_notify` 重定向与
  wake budget
- skill surface：`skill-filesystem` + `tool-skill`；技能正文在
  `nolanho-harness`
- job settlement 的 log-only 记录：jobs registry 已自动写
  `job/registered` / `job/settled`，无需额外插件

尚未实现或属于上游缺口：

- **awaited 抑制**：原生 subagent 的结算通知无条件投递，`subagent/end`
  之后才能观察；只有改为自己 `startActivation({delivery:'caller'})`
  才能让 read 成为唯一投递者（需要替换 spawn 路径）
- **1min 自动转后台**：原生 deadline 是执行器默认 120s；preset 只能改写
  警示文案，不能改 deadline（参数被冻结）
- **即席 `system_prompt` / name 别名**：DSH 无对应面
- **interrupt 不清 inbox**：与 DSH cancel 语义冲突，需探针/上游 seam
- **通知重复**：`kagari-notify` 的触发通知与 tool-jobs 自己的完成通知并存，
  host 没有关闭后者的开关
- **held 的保真度**：tool pre-execute 没有 defer 决策，held 以
  `Error:` 包络返回；held job 仍占用并发槽
- **目录/retention/并发 cursor 预算**：上游未提供 kagari 所需的一等公民面
- 自定义工具的 Web 卡片：目前只有文本输出

## 开发

```sh
pnpm install
pnpm test
```

测试覆盖 preset 组合解析、本地插件路径、`subagent_read` 的 TerminalFact/事件/
超时、心跳事实、runner 前台/后台、admission 规则/held/bypass、notify 触发器与
无派生引用检查。

## 许可

GPL-3.0-or-later，见 [`LICENSE`](LICENSE)。
