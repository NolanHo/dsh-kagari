# 上下文与压缩

上下文是独立于执行和委派的平面。Session log 是 durable 事实来源；compaction 是对这份日志的策略。

## Durable 上下文

- Session events 记录 turn、step、user message、assistant message、tool call/result、inbox splice 和 terminal reason。
- Projection 重建实时读视图，不另造一份日志。
- Context assembly 和 prompt section 属于宿主 seam；kagari 增加 preset 的 persona 与提示词 section（清单见 [kagari README](../../packages/kagari/README.md) 的「宪法层」）。

## 压缩

kagari 使用 `dsh-better-compact` 的 `goal` 模式，自动压缩和手动 `/compact` 使用同一套规则。profile 拥有 model policy；preset 负责确保 goal 上下文被保留。

当前部署策略：

- 1M 窗口模型在 600,000 tokens 触发；
- 1,048,576 窗口的 Gemini 使用精确比例得到 600,000；
- 小窗口模型使用自己的策略；
- 计量基于当前路由请求的 context window，不是全局比例。

更长的上下文策略属于 profile 的伴随行，不应该写成 plugin 常量。

## Goal、Plan、Worklog

- `dsh-better-goal` 拥有 goal 域和 `/goal` 命令。
- plan mode 是 scheduler 状态；owner 的 `/go` 退出 plan 并授权执行。
- worklog 是 append-only 的 owner 审计记录。
- Team task board 是实时协作状态，不是 worklog；task 的 owner/依赖/进度记录在任务板，决定与理由仍写入 worklog。
- `goal` 模式的压缩会携带 durable goal、todos、jobs 和 children 进入自动/手动摘要。
- `kagari-team-compaction` 在 engine 的 `summarize()` 前注入 active Team tasks；摘要得到压缩时的任务快照，但压缩后仍要 `team_task_list` 读取最新 revision。

## 相关文档

- [架构](../architecture.md)
- [执行与 job](execution-and-jobs.md)
- [Agent Teams](teams.md)
- [仓库布局](../repo-layout.md)
