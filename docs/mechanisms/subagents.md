# Subagent

Subagent 是 durable 的委派平面：child 是一个 Session 加一个 Agent，而不是一次短生命周期进程的返回值。

## 宿主 seam

`ctx.subagents` 提供 provider registry、activation、catalog 和 settlement 生命周期。kagari 使用这个 seam，不维护第二套 subagent registry。

两类 provider 共享同一个 child 对外契约：

| Provider  | 执行方式                                                            |
| --------- | ------------------------------------------------------------------- |
| native    | 宿主 spawn/fork，进程内 child Agent                                 |
| AgentPort | 外部 OMP / Codex / Claude 进程，桥接成真实的 child Agent 和 Session |

child Session log、inbox 语义、assistant/tool 事件、turn/step 边界、取消原因和 terminal fact 都是契约。AgentPort 只负责把外部产品适配到这套契约，不另造一套。

## 调度操作

工具清单与一句话职责在 [包的 README](../../packages/kagari/README.md)（模型面的唯一 home）；本节只讲它们背后的机制。

`subagent` 立即返回。Settlement notice 推给 parent，带着 child 的收尾原文；要阻塞到某个 child 结束，parent 调用 `wait_agent`，它只回状态，不回原文。回合守卫让 parent 在还有直属子代理在跑时收不了工，所以正常流程里「通知到达时父会话不在」这个窗口不会出现。

wake 与心跳在 2026-11-19 被删除：守卫让父会话保持在 turn 里，结算 notice 又是唯一的内容通道，第二套观察器只会重复宿主已经交付的东西。删除前记下的边界是：

- 宿主与 kagari 都**没有**「释放空闲会话」的实现——在宿主仓的 agent / session / web 三个目录与 kagari 全仓都搜不到 evict / idle-ttl / reap；空闲会话的 Agent 一直在；
- 因此 wake 只在「结算已由**本进程**观测到（账本有记录）但父会话当时未物化」时生效，例如头less composition 或会话尚未被打开；
- 进程重启救不回来：本地子会话随进程消失，外部子会话的结算也不会被新进程观测；
- 已归档会话拒绝唤醒投递（宿主 session controller 的 archived-session gate）。

（wake 与心跳已于 2026-11-19 删除，本文的这一节只记录当时的边界。）

## Team 任务绑定

原生 `subagent` 没有 `task_id` 参数，绑定因此是两步：

```text
team_task_create(...) → subagent({ prompt, role }) → team_task_update(reassign, owner: <返回的名字>)
```

- 先建任务，再派发；派发返回 child 的名字（native 子会话另有 durable id）；
- 只有 Team Lead 能 reassign；
- 两步之间有一小段「child 在跑、任务无 owner」的窗口，由纪律文本（紧接着 reassign）与回合守卫（父会话收不了工）共同兜住；
- 外部 AgentPort 子会话没有 DSH Team 工具，所以只能由 Lead 代绑、代完成；
- `complete` 仍要显式调用 `team_task_update`，settlement 不会自动完成任务。

Team task 的完成和 `wait_agent` 观察到的 settlement 是两套状态；任务板更新不会唤醒 child，也不会结束等待。详细生命周期见 [Agent Teams](teams.md)。

## Role 与 dispatch

Role 只提供 persona 文本、channel 与派发默认值（`cwd`、`preset`、`maxDepth`）——**它不钉 provider/model**。「谁回答」由调用点决定：`subagent` 的 `provider` / `model` 参数，缺省时落到组成里的默认路由（`defaultProvider` / `defaultModel` / `defaultReasoningEffort`）。`agentport:` 前缀表示外部子会话。

persona 正文来自 `rolesRoot` 下的 `subagents/<role>/PERSONA.md`，在与路由同一处（`kagari-spawn.config.roles`）用 `source` 指向；`consult` 是唯一内联 `prompt:` 的 role。加载发生在插件 apply 时一次，改 persona 要重载预设。

### persona 的 frontmatter 归谁

`PERSONA.md` 的 frontmatter 里有 `models:` 与 `dsh_models:` 两行，**它们不属于 kagari**：`models:` 是 `nolanho-harness` 里 pi 侧的模型优先级（pi 逐行读，嵌套会读空），`dsh_models:` 是该仓 `scripts/check-skills.py` 的 `persona-models` 检查项。kagari 读 persona 时把 frontmatter 整段剥掉，不读这两个字段——dsh 侧真正的绑定就是组成里的 `provider` / `model`。

代价是两处会漂移：至少 `reviewer` 的 `dsh_models` 写的是 deepseek 系，而 kagari 实际把它路由到 `agentport:codex` / `gpt-6.1-sol`。彻底收敛要动那个仓（删掉 `dsh_models` 与它的检查项，让 dsh 绑定只剩 kagari 一处），不在本仓的改动范围内。

## 观察与收工

- completion notice：宿主 settlement 路径，terminal fact，也是子会话原文的唯一通道；
- **周转守卫**（`kagari-turn-guard`，preset 行）：接宿主 `agent/turn-stopping`——父会话还有直属子代理在跑时，`agent.steer()` 一条通知点名这些 child 并指向 `wait_agent` / `interrupt_agent`，这一轮因此收不了工。**同一 turn 只推一次**，第二次仍然有 running 子代理就放行，避免卡死的子进程把父会话锁住；查询或注入失败一律 fail-open；
- 判定「还在跑」两层：live Agent 的 `status`，以及目录行的 `activity`（AgentPort 外部子会话在轮次之间没有常驻 Agent，只能靠 activity）；
- `watchdog:progress`：长 child 的低频事实通知，最长 10 分钟一次；
- 提醒不会创建 scheduler。

## 外部产品

OMP、Codex、Claude 自己启动的后台任务不是 DSH job，也不会收到 DSH completion notice。需要长时间检查外部状态时，使用显式 scheduled monitor。

## 相关文档

- [Agent Teams](teams.md)
- [Watchdog](watchdog.md)
- [AgentPort README](../../packages/agentport/README.md)
- [架构](../architecture.md)
