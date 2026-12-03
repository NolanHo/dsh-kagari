# Watchdog

Watchdog 是 kagari 的观察策略层。它独立于 agent loop，也独立于终态 completion。

![Watchdog 流程](../diagrams/watchdog-flow.png)

可编辑源文件：[diagrams/watchdog-flow.drawio](../diagrams/watchdog-flow.drawio)

## 三种权威

| 权威       | 负责                     | 不能做                       |
| ---------- | ------------------------ | ---------------------------- |
| completion | terminal fact 和结束原文 | 被提醒替代                   |
| watchdog   | 短窗口异常/遗忘提醒      | 随意判定长思考或长工具为失败 |
| monitor    | 显式长观察               | 为每个 job/subagent 隐式创建 |

## Policy

| Policy    | 触发                                                                              | 默认                                                                    |
| --------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `job`     | job 静默 / 超期（仅真实输出与 `job_output` 读/等重置静默时钟）                    | 180 秒静默、10 分钟 deadline                                            |
| `stalled` | 统一三阶段监护 Native 与 AgentPort 子代理（`llm-wait` / `llm-stream` / `tool:*`） | 等待与工具阶段每 10 分钟非致死提醒；仅 `llm-stream` 冻结 3 分钟自动取消 |
| `monitor` | 显式 scheduler 请求                                                               | 最小 60 秒，可超过 10 分钟                                              |

`job` 与 `stalled` 挂在宿主行 `kagari-watchdog` 下，由同一个 watchdog core 驱动，policy 不再各自持有 timer。`job-watchdog` 声明 `inject: ["jobs", "agents", "tools"]` 并监听 `tools/result`（DSH 按 `Scoped<ToolsService>` 派发工具事件），确保实时会话中后台/promoted 作业可靠武装。模型没有独立 watchdog 工具，需要显式周期 push 时用 `schedule_*`。

## job 的两个事实

每个 job 在注册时就拿到 policy（模型不用 opt-in），观察器 15 秒一跳，**只报两种事实，各一次**，直到条件变化：

| 触发       | 条件                              | 默认   | 说明                       |
| ---------- | --------------------------------- | ------ | -------------------------- |
| `deadline` | `now - startedAt >= durationMs`   | 600 秒 | 超出预期时长：去读或去杀   |
| `silent`   | `now - lastActivityAt >= quietMs` | 180 秒 | 生产者不再说话：去读或去杀 |

结果的投递归完成通知（宿主已经会 `followup` 唤醒空闲会话），状态只在**模型问的时候**才给它。所以 kagari 的 job watchdog 只补两个宿主不会说的事实：**它安静了**和**它超期了**——这两种情况下，完成通知可能永远不会来。

还在被创建它的工具调用等待的 job 不发通知（`armed === false`）：那一刻工具结果就是投递，重复只会噪音；`bash` 的后台返回、promoted 结果通过 `tools/result` 把它武装起来；`held` 作业保持未武装直到 `job_bypass` 放行。

## 子代理三阶段监护（`stalled`）

子代理（无论 Native 还是 AgentPort `BridgeAgent`）的一个运行中 turn 由 [`packages/kagari/presets/kagari/plugins/lib/child-progress.js`](../../packages/kagari/presets/kagari/plugins/lib/child-progress.js) 精确分为三个阶段，由 [`packages/kagari/presets/kagari/plugins/watchdog/stalled.js`](../../packages/kagari/presets/kagari/plugins/watchdog/stalled.js) 统一看护：

| 阶段          | 含义                                             | 阈值与默认行为                                                                                                  |
| ------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `llm-wait`    | 等待模型首包（含 Codex/推理模型静默深度思考）    | **不杀**；持续超过 `reminderMs`（默认 10 分钟）周期推送父代理检查，调用 `list_agents({ agent })` 看增量进展     |
| `tool:<name>` | 正在执行工具调用（构建、测试、远端命令等）       | **不杀**；同样按 `reminderMs`（默认 10 分钟）推送父代理查看阶段与近期工具，由父代理决定继续或 `interrupt_agent` |
| `llm-stream`  | 已开始吐流（text / reasoning / tool-call chunk） | **中途彻底冻结超 `streamFreezeMs`（默认 3 分钟）才触发合作式 cancel**，并向父代理上报一次                       |

父代理调用 `list_agents({ agent })` 或 `wait_agent` 会重置该子代理的检查时钟与增量水位，下一次提醒从检查时刻重新计 10 分钟。此外，外部 harness 自身抛出的 LLM 失败错误事件由 AgentPort 直接透传为真实错误结果，而不靠超时猜测。

## 投递与退避

policy 只返回 notice；owner 通过 Agent 契约接收：

| 方法       | 排到   | 唤醒   | 对空闲 owner 的效果                                            |
| ---------- | ------ | ------ | -------------------------------------------------------------- |
| `followup` | 下一轮 | 是     | **开新一轮**，立刻处理这条 notice                              |
| `steer`    | 下一步 | 是     | 开新一轮（当前没有轮可插）                                     |
| `inject`   | 下一步 | **否** | 只是落进 inbox，**什么都没有发生**，直到有别的东西叫醒这个会话 |

wake budget（默认 5）用完之后：**不排队，也不留着过期文本**。watchdog 只在 policy 上记一个事实位，到下一个 **step 边界**（`agent/pre-step`）时按**当下**状态重新判定：还在跑就现渲染一行并入这一步，已结算就什么都不加。其余抑制规则：pending notice 被 claim 之前不重复投递（位移抑制）；`job_output` 读/等或 settlement 会清掉 policy 状态。

## 硬上限

- **job**：180 秒 silent、10 分钟 deadline；
- **子代理提醒**：`llm-wait` / `tool:*` 10 分钟周期提醒（非致死），`llm-stream` 3 分钟冻结取消（`reminderMs: 0` / `streamFreezeMs: 0` 可单独关闭）；
- **monitor**：显式 `schedule_*` 长观察，最小 60 秒，不受 10 分钟限制。

## 相关文档

- [执行与 job](execution-and-jobs.md)
- [Subagent](subagents.md)
- [Agent Teams](teams.md)
- [等待与定时](waiting-and-scheduling.md)
