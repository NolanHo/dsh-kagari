# Watchdog

Watchdog 是 kagari 的观察策略层。它独立于 agent loop，也独立于终态 completion。

![Watchdog 流程](../diagrams/watchdog-flow.png)

可编辑源文件：[diagrams/watchdog-flow.drawio](../diagrams/watchdog-flow.drawio)

## 三种权威

| 权威       | 负责                     | 不能做                       |
| ---------- | ------------------------ | ---------------------------- |
| completion | terminal fact 和结束原文 | 被提醒替代                   |
| watchdog   | 短窗口异常/遗忘提醒      | 判定任务失败                 |
| monitor    | 显式长观察               | 为每个 job/subagent 隐式创建 |

## Policy

| Policy     | 触发                                   | 默认                                           |
| ---------- | -------------------------------------- | ---------------------------------------------- |
| `job`      | job 输出/静默/超时/未关注              | 180 秒静默、10 分钟 overdue、10 分钟 attention |
| `subagent` | parent turn end + direct child running | 60 秒 grace，每个 idle epoch 一条提醒          |
| `progress` | 长时间 child                           | first/interval/quiet 都不超过 10 分钟          |
| `stalled`  | 同一 open turn 长时间无 session record | 15 分钟静默，cancel 后 60 秒未结束再报一次     |
| `monitor`  | 显式 scheduler 请求                    | 最小 60 秒，可超过 10 分钟                     |

`job` 与 `stalled` 挂在 `kagari-watchdog` preset row 下，由同一个 watchdog core 驱动，policy 不再各自持有 timer。`subagent` 提醒与 `progress` 心跳已于 2026-11-19 删除：回合守卫让父会话带着在途子代理收不了工，结算 notice 又是唯一的内容通道，第二套观察器只会重复宿主已交付的东西。`monitor` 仍是显式 scheduler-backed 路径；模型没有独立 watchdog 工具，需要声明 job 预期时用 `bash expect`，需要显式周期 push 时用 `schedule_*`。

## job 的两个事实

每个 job 在注册时就拿到 policy（模型不用 opt-in），观察器 15 秒一跳，**只报两种事实，各一次**，直到条件变化：

| 触发       | 条件                              | 默认                           | 说明                       |
| ---------- | --------------------------------- | ------------------------------ | -------------------------- |
| `deadline` | `now - startedAt >= durationMs`   | 600 秒（`bash expect` 可声明） | 超出预期时长：去读或去杀   |
| `silent`   | `now - lastActivityAt >= quietMs` | 180 秒                         | 生产者不再说话：去读或去杀 |

没有周期性提醒，也**不报结果**。理由来自两个外部产品的做法：

| 产品                 | 后台任务的投递模型                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex `exec_command` | 早退（`yield_time_ms`）后回一个 session id，模型自己去 `write_stdin` 看；提示里明说「prefer longer waits (minutes) to avoid busy polling」——**从不主动叙述状态**            |
| omp async jobs       | 守护进程管 unit（`omp ps` / `logs` / `send`），结果**作为新一轮**送回会话：「start another turn in the same session with each job's result」；会话在后台工作排空前不 settle |

两者都没有「每 10 分钟提醒你它还在跑」这种东西。结果的投递归完成通知（宿主已经会 `followup` 唤醒空闲会话），状态只在**模型问的时候**才给它。所以 kagari 的 watchdog 只补两个宿主不会说的事实：**它安静了**和**它超期了**——这两种情况下，完成通知可能永远不会来。

还在被创建它的工具调用等待的 job 不发通知（`armed === false`）：那一刻工具结果就是投递，重复只会噪音；`bash` 的后台返回、promoted 结果会把它武装起来。

## 投递

policy 只返回 notice；owner 通过 Agent 契约接收。三个方法只差在「排到哪」和「要不要叫醒」：

| 方法       | 排到   | 唤醒   | 对空闲 owner 的效果                                            |
| ---------- | ------ | ------ | -------------------------------------------------------------- |
| `followup` | 下一轮 | 是     | **开新一轮**，立刻处理这条 notice                              |
| `steer`    | 下一步 | 是     | 开新一轮（当前没有轮可插）                                     |
| `inject`   | 下一步 | **否** | 只是落进 inbox，**什么都没有发生**，直到有别的东西叫醒这个会话 |

宿主的实现只有一句区别：Agent 的 `send(message, target, wakeup)` 里 `wakeup` 为真才调用 `wakeDriver()`；`followup`/`steer` 传 `true`，`inject` 传 `false`。

wake budget（默认 5）用完之后的处理值得单独说：**不排队，也不留着过期文本**。把 notice 塞进 inbox 意味着它会在某个更晚的轮次被读到，而那时 job 可能早就结束了——「still quiet for 3 minutes」读起来就是假话。watchdog 因此只在 policy 上记一个事实位，到下一个 **step 边界**（`agent/pre-step`）时按**当下**状态重新判定：还在跑就现渲染一行并入这一步，已结算就什么都不加。晚到的提醒要么是新的，要么不存在。

其余抑制规则：pending notice 被 claim 之前不重复投递（位移抑制）；read 或 settlement 会清掉 policy 状态。

所以 watchdog 是提醒，不是第二个 scheduler：它能唤醒空闲的 parent，但**一个 job 最多唤醒 5 次**，之后只做注入；job 结算并投完 `uncollected` 后 policy 直接丢弃。这与回合守卫方向相反——守卫拦的是「还有 child 在跑就想收工」，watchdog 拉的是「已经收工但 job 没人看」。

## 硬上限

Job 和 subagent 的通知间隔不能超过 10 分钟。这是对“忘记后台任务”的明确边界，只约束这两个 policy 的短窗口提醒：

- job：90 秒 stalled、10 分钟 overdue、10 分钟 attention；
- subagent：60 秒 turn-end 提醒、progress 最长 10 分钟；
- monitor：显式 scheduler 请求的长观察，最小 60 秒，不受 10 分钟限制。

`stalled` 是这个上限的唯一例外，因为它观察的正是“长时间没有动静”的 turn：默认 15 分钟静默才触发，`stallMs` 可配置，`stallMs: 0` 关闭该 policy。它只做三件事——发现停滞、发出与合作式 cancel 相同的那次尝试、把事实如实讲给 parent 一次；turn 是否真的结束取决于 host 是否响应取消，它也从不代写 `turn/end`。策略本体见 [`packages/kagari/presets/kagari/plugins/watchdog/stalled.js`](../../packages/kagari/presets/kagari/plugins/watchdog/stalled.js)。

## 通知与观察

- 持续输出不代表不会遗忘；仍受 attention floor 约束。
- child 在 parent 空闲时继续运行，只在一个 idle epoch 提醒一次阻塞等待；`wait_agent` 是动作，不是轮询循环。
- Team task 的 owner/依赖变化不是 watch 事件，也不会产生 notice；需要驱动成员时用 `send_message`。
- 长外部观察使用显式 scheduled monitor，并写清终态后删除或暂停 schedule 的条件。

## 相关文档

- [执行与 job](execution-and-jobs.md)
- [Subagent](subagents.md)
- [Agent Teams](teams.md)
- [等待与定时](waiting-and-scheduling.md)
