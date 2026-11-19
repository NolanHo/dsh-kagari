# 工具词汇对齐

状态：已实现（2026-11-19，分支 `tool-vocabulary`，待合并）。设计与取舍见
`.agents/designs/20261119-tool-vocabulary-alignment.md`。

## 目标与动机

kagari 在宿主同一个 `ctx.subagents` seam 上注册自己的五个操作面，但用的是另一套名词（`spawn` / `list` / `interrupt`）。宿主的模型面政策文本与 `tool-subagent-control` 都写死了另一套（`subagent` / `list_agents` / `interrupt_agent`），于是 `kagari:discipline` 里必须有一段 Team 规则**替换**宿主政策，让模型不会同时收到两套名词。

这次把三个名字改成宿主词汇，让名词不再需要翻译。**只改名，不改实现**：派发、列表、中断三条路径的行为、参数与返回 schema 全部保留。

不做的代价：一份永久的名词对照表，漏改一处就是两套契约；而且每块实现都因此更难在未来单独替换。

## 范围与非目标

**范围内**：三个工具名与模型可见错误前缀、组成文件与 preset 描述里的名词、`constitution` / `discipline` 的提示文本、README / `docs/` / 图示、Web 客户端按工具名匹配的分支、以及一条把模型面钉住的门禁。

**非目标（明确不做）**：

- **不换实现**。工单信封、派发时绑定 Team task、跨 backend 的 alias 路由、external 行与未收割结算计数、子会话原文收割，都是宿主没有的第二份状态，全部保留。
- **不删除 discipline 的 Team 段**。宿主 `TEAM_POLICY` 点名 `subagent_fork` 与 `wait_agent`，本 preset 不提供这两个工具；改为追加会让模型看到两个不存在的工具名。
- **不注册 `subagent_fork` 别名**。宿主的原句是三个名字择一，而 fork 已用 `mode: "fork"` 折叠，再挂一个只做参数预绑定的工具是用工具面换一句话的完整性。
- **不改 `maxDepth` 语义**。宿主 settings 默认 1、本 preset 组成 3、宪法写一层，三者对齐是独立决定。
- **不改 `subagent_read` 的名字**。宿主没有对应物，套用 RFC 式命名会暗示宿主具备该能力。

## 验收

| #   | 断言                                     | 验证方式                                                  | 结果                                       |
| --- | ---------------------------------------- | --------------------------------------------------------- | ------------------------------------------ |
| 1   | 委派面五个工具按宿主词汇注册             | `node --test packages/kagari/tests/tool-surface.test.mjs` | 3 pass                                     |
| 2   | 13 个模型可见工具的 schema 与基线一致    | `node tools/check-tool-surface.mjs`                       | `13 tools match the baseline`              |
| 3   | 参数、必填、返回 schema 与改名前逐字相同 | 改名前后的捕获做 `diff`                                   | 只有三个 `name` 字段变化（过程记录，见下） |
| 4   | 模型可见文本无旧工具名                   | 同上门禁的禁用词与前缀检查                                | 通过                                       |
| 5   | Web 工单视图仍按新名匹配工具调用         | `node --test packages/kagari/tests/client.test.mjs`       | 通过                                       |
| 6   | 全套 kagari 测试不退化                   | `node --test packages/kagari/tests/*.test.mjs`            | 462 pass / 0 fail（基线 459）              |
| 7   | 仓库门禁通过                             | `node tools/check-repo.mjs`                               | 7 gates passed                             |

证据边界：第 3 条发生在门禁脚本存在之前，捕获落在 `/tmp`、未入 git，因此它是**过程记录**而不是可复核证据。可复核的替代是：`git diff` 里三个 `tools.register({ name: … })` 之外，注册定义对象没有其它变化。门禁的职责是从此以后防漂移。

未验证：运行时装载（需要 owner 重启 profile）；Team 段替换宿主政策只有源码层证据。

## 被否决的方案

设计文档「被否决的方案」一节列了 A–E 五条（保持现状 / 换用宿主实现 / Team 段改追加 / 注册 `subagent_fork` 别名 / 给 `subagent_read` 换名），逐条给了拒绝理由。此处不重复。

## 失败怎么退回

改动是纯文本加一份快照，无数据迁移：

1. 在 `tool-vocabulary` 分支上 `git revert` 或直接不合并即可回到 `a90779c`。
2. 门禁误报时的降级路径：只保留 `tool-surface.test.mjs` 的名字断言，去掉快照比对，并在设计文档记录原因。
3. 客户端视图若在新名下失效，保留旧匹配作为兼容分支，不允许视图静默丢卡片。
