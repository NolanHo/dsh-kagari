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
    └── read/index.js            # subagent_read 工具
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

已实现：preset 组合、五操作面中的原生四个 + `subagent_read`、运行纪律 prompt。

尚未实现（设计文档中的后续切片）：

- 结算送达的 awaited 抑制（read 与推送通知互斥）
- 进度心跳
- Job admission（forbidden / held / bypass）与通知触发器
- python/node runner
- job settlement 的 log-only 写入
- 即席 `system_prompt` / name 面

## 开发

```sh
pnpm install
pnpm test
```

测试覆盖 YAML 组合解析、本地插件路径、`subagent_read` 插件导入与无派生引用检查。

## 许可

GPL-3.0-or-later，见 [`LICENSE`](LICENSE)。
