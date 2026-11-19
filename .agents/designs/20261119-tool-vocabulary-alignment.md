# 工具词汇对齐（kagari 五个操作面改用宿主命名）

状态：已实现；2026-11-19。`spawn` / `list` / `interrupt` 已改名为 `subagent` / `list_agents` / `interrupt_agent`；工具的操作能力与参数/返回语义未变，模型面名称有意变更（旧名称调用不兼容）。

## 背景

kagari 在同一个 `ctx.subagents` seam 上注册自己的模型面工具，名字与 DSH 原生的一套不同：

| kagari 现状     | DSH 原生                     |
| --------------- | ---------------------------- |
| `spawn`         | `subagent` / `subagent_fork` |
| `list`          | `list_agents`                |
| `interrupt`     | `interrupt_agent`            |
| `send_message`  | `send_message`               |
| `subagent_read` | 无对应物                     |

宿主 `@deepseek-ai/dsh-tool-agent-team` 的模型面政策文本（`TEAM_POLICY` 常量）点名 `subagent`、`subagent_fork`、`list_agents`、`wait_agent`、`send_message`；`tool-subagent-control` 的工具名硬编码、不可配置。因此 kagari 的 `kagari:discipline` 里有一段 Team 规则**替换**（shadow）宿主政策，否则模型会收到两套对不上的名词。

## 目标

把 kagari 的模型面工具名换成宿主词汇，使名词不再需要翻译。**只改名，不改实现**：`spawn` / `list` / `interrupt` / `subagent_read` 的实现保留，工具的操作能力与参数、返回语义不变。

边界：模型面工具名本身是契约的一部分——旧名字的调用方（技能正文、外部脚本、用户肌肉记忆）在改名后不兼容，这是本次有意接受的破坏面。持久化层面另有一个人工兼容：Web 客户端同时识别 `subagent` 与旧事件里的 `spawn`，旧会话的工单卡片不会因改名而消失。

改名的价值按效果计，共三条：

1. **词汇表归一**：模型、文档、宿主政策文本、其它 preset、跨仓库技能用同一批名词。
2. **Team 段的理由从「名词不同」变成「能力不同」**：它仍需 shadow（见下「被否决的方案」），但真实差异只剩缺 `subagent_fork`/`wait_agent`、多一个 `subagent_read`。文档与提示里不必再解释两套词汇，升级 DSH 时要复核的是能力缺口而不是名词表。
3. **未来可以按件收敛**：名词对齐后，若宿主补上某个能力（原文读取、可配置 Team 政策），替换单件是局部改动，不再是一次提示词重写。

## 不做什么

- 不换实现。工单信封、派发时绑定 Team task、跨 backend 的 alias 路由、external 行与未收割结算计数、子会话原文收割，这些是宿主没有的第二份状态，全部保留。
- 不删除 discipline 的 Team 段（理由见被否决方案 C）。
- 不改 `maxDepth` 语义（宿主 settings 默认 1、本 preset 组成 3、宪法写一层，三者对齐是独立决定）。
- 不动 `wait_for` / `job_output` / `schedule_*`。

## 改名映射

| 旧              | 新                | 落点                                                                             |
| --------------- | ----------------- | -------------------------------------------------------------------------------- |
| `spawn`         | `subagent`        | `packages/kagari/presets/kagari/plugins/spawn/index.js` 注册名与模型可见错误前缀 |
| `list`          | `list_agents`     | `packages/kagari/presets/kagari/plugins/control/index.js` 注册名                 |
| `interrupt`     | `interrupt_agent` | `packages/kagari/presets/kagari/plugins/spawn/index.js` 注册名                   |
| `send_message`  | 不变              | —                                                                                |
| `subagent_read` | 不变              | 宿主无对应物，保留自有名词                                                       |

## 验收

验收条目、验证命令与结果在 [`.specs/tool-vocabulary/spec.md`](../../.specs/tool-vocabulary/spec.md)；本文件只记设计与取舍。可写范围同在该 spec。

## 被否决的方案

- **A. 保持现状，继续维护名词对照。** 否决：所有者决定对齐；对照表一旦漏改就是两套契约。
- **B. 改用宿主的工具实现（`tool-subagent` + `tool-subagent-control`）。** 否决：五个字段级能力缺失（工单信封、`task_id` 派发时绑定、跨 backend 单入口、`skills`/`images`、`role`），`list_agents` 无 external 行与未收割计数，且没有任何工具能取子会话原文。代价是功能损失，不满足「改造前后没有功能代价」。
- **C. Team 段从替换改为追加（base + delta）。** 否决：宿主 `TEAM_POLICY` 文本点名 `subagent_fork` 与 `wait_agent`，kagari 不提供这两个工具；改为追加会让模型看到两个不存在的工具名，是新增不一致而非消除。
- **D. 额外注册一个 `subagent_fork` 别名以满足 C 的前提。** 否决：宿主的原句是「`subagent`、`subagent_fork` 或 `list_agents`」的择一表述；kagari 已用 `mode: "fork"` 折叠 fork，再挂一个只做参数预绑定的工具，是用工具面换一句话的完整性。
- **E. 同时把 `subagent_read` 并入某个原生名词。** 否决：宿主无对应物，RFC 式改名会暗示宿主有该能力。

## 失败怎么退回

改动是纯文本 + 一个快照文件，无数据迁移：

1. 单分支单提交，`git revert` 或删除 `tool-vocabulary` 分支即回到 `a90779c`。
2. 若快照门禁误报（例如插件在无宿主服务时无法 mount），降级路径是只保留 `packages/kagari/tests/tool-surface.test.mjs` 的名字断言，去掉 `tools/` 下的快照比对，并在本文件记录降级原因。
3. 若 `client.js` 的视图匹配无法在新名字下成立，保留旧匹配作为兼容分支并按用户可见行为回归，不允许视图静默丢卡片。

## 实施与验证

逐轮的实现与审查记录在 [`.specs/tool-vocabulary/worklog.md`](../../.specs/tool-vocabulary/worklog.md)；验收结果在 [spec](../../.specs/tool-vocabulary/spec.md)。

## 已知限制（接受，不修）

- **插件覆盖面靠字符串代理判断**：门禁扫描 `plugins/*/index.js` 是否出现 `tools.register(`，而不是以组成文件为准。写法规避（解构 `register`、经 helper 注册）会让新插件逃过检查；在 `plugins/` 之外 compose 的工具插件则不会被要求登记。改成组成文件 + 显式分类清单是下一步，代价是要引入一份「不注册工具的插件」名单。
- **工具级 description 不入基线，参数级 description 入基线**：后者不随挂载配置变化，丢失即等于契约退化，接受这点 churn。
- **`discipline` 的中文注释按节而非按行**：本次改动的三处模型可见文本（Asynchronous first、Session mechanics、TEAM_RULES）都由所在节的注释块覆盖，没有逐条加注；该文件的既有约定就是节级注释。
- **prose 里的裸名枚举无法被门禁覆盖**：`spawn / send_message / subagent_read / interrupt / list` 这种列表里，`spawn` 与动词同形，正则区分不了；只能靠审查。
- **Team 段替换宿主政策只在源码层验证**：没有端到端组装证据证明运行时一定替换而非并存。
- **错误前缀检查会被普通日志前缀触发**：任何以 `spawn: ` / `list: ` / `interrupt: ` 开头的字符串（含 `logger.debug(…)`）都会命中。今天树里 0 命中，接受；真的出现时按提示改写措辞即可，不为此引入「哪些字符串算模型可见」的静态分析。
