# 借 dsh-better-subagent 的等待与收工机制

状态：已接受（2026-11-19）。实施计划见 [`.specs/subagent-adoption/spec.md`](../../.specs/subagent-adoption/spec.md)。

## 来源与许可

| 项           | 值                                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| 仓库         | `omdsh-dev/dsh-better-dsh`（GitHub）                                                                               |
| 包路径       | packages/dsh-better-subagent（上游仓内）                                                                           |
| 版本         | `@oh-my-dsh/dsh-better-subagent@0.5.3`                                                                             |
| 读取时的提交 | `676af7673ef0`（2026-11-12，Better DSH 0.11.4，目标 DSH 0.2.2-rc.2）                                               |
| 许可         | Apache-2.0（与本仓一致）                                                                                           |
| 我们搬的模块 | src/wait-subagent.js（378 行）、src/child-exit-guard.js（约 100 行）                                               |
| 我们不搬的   | src/cli-adapter.js、src/cli/**、src/client.js、src/panel.js、src/config.js、src/settings.js、`dsh-better-ptc` 依赖 |

搬运属 Apache-2.0 的二次分发，义务是保留版权头、在仓库 `NOTICE` 里增一节、在衍生文件头注明来源。仓库已有先例：`packages/agentport` 那节记录的是从 MIT 仓库合并进来的代码。

## 上游的两个机制

### 一、`wait_subagent`：只回状态，内容走 notice

- 参数 `subagent_id: string[]`（去重保序、并发等全部）+ 可选 `timeout_ms`；超时值低于 15 分钟自动抬到 15 分钟；省略即等到全部结束。
- 接受 `list_agents` 的名字或 durable id（`resolveName`），只接受**直属**子代理。
- 返回一行一个状态的纯文本，**绝不返回子会话内容**——注释原话：_"The child's content belongs to the framework settlement notice; this tool never drains or re-narrates the parent inbox."_
- 它把「等到了」和「被触发」统一成同一件事：内容只有一条投递通道（结算 notice），工具只做同步与状态。

### 二、`child-exit-guard`：不让父会话带着在途子代理收工

- 接宿主 `agent/turn-stopping`（宿主定义为串行监听器，阻塞结果经 `steer()` 强制再走一步；Claude Code 的 `Stop` hook 也走这里）。
- 若该 Agent 仍有 `status === running` 的直属子代理，`agent.steer()` 一条 user-role 通知，点名每个 child 并指向 `wait_subagent`。
- fail-open；设置 `childExitGuard`，**上游默认 false**。

## 为什么这比 kagari 现有的好

kagari 的 `subagent_read` 与宿主 notice 构成**两条内容通道**，因此需要一套 ledger 去重，且两条通道的文本提取规则不同（notice 在「子会话最后一步给父发过消息」时会故意省略，read 扫日志照样返回）。统一到一条通道后，去重、规则分歧、压缩行为不一致三个问题同时消失。

收工方面，kagari 是「允许回合结束 + 60 秒后提醒」，上游是「结束前拦住」。前者依赖「提醒能把父会话叫醒」，后者不依赖任何事后机制。

## 我们改了什么

1. **超时下限 15 分钟 → 5 分钟**（我们的纪律里等待上限本来是 600 秒）。
2. **注入面换成 `sessionPersistence`**：上游为了读 durable log 必须 host-plane 并注入 `sessionQuery`；kagari 的 preset 插件用 `ctx.sessionPersistence.open(id, "read")` 能拿到同一批事件（`inheritedEventCount`、`agent/inbox/spliced`、`turn/end`），因此不必新增宿主行。
3. **只搬两个模块**：CLI adapter（我们用 AgentPort）、设置页与面板（128 KB 前端）、`dsh-better-ptc` 依赖都不进来。
4. **判定外部子会话用 activity**：上游用 `ctx.agents.get(id)?.status === 'running'`；kagari 的 `packages/kagari/presets/kagari/plugins/lib/activity.js` 已经为 AgentPort 子会话准备了 activity 兜底，守卫的判定改用同一套。

## 保留的差异（不跟随上游）

- 参数名用 `agent_id`（与我们其余工具一致），不用 `subagent_id`。
- 返回结构化对象 `{ timedOut, results }`，不用纯文本行；状态词表固定为 `done` / `timed_out` / `aborted` / `not_started` / `ended_earlier` / `unconfirmed`。

## 未验证

- AgentPort 子会话在 `turn-stopping` 时刻是否出现在 `ctx.agents`、`status` 是否可信——决定守卫默认值。
- `sessionPersistence` 折叠对 AgentPort 子会话可读性；读不到时必须落到 `unconfirmed`。
- 上游 `childExitGuard` 默认关闭本身是一个信号：这机制在真实负载下他们也没敢默认开。我们的默认值同样是 false，实测后再议。
