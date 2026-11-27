# Subagent

Subagent 是 durable 的委派平面：child 是一个 Session 加一个 Agent，而不是一次短生命周期进程的返回值。

## 一次派发的完整交互

```text
parent                              child（Session + Agent，durable）
  │
  ├─ subagent({...}) ─────────────────> 激活：native spawn/fork，或 AgentPort 外部进程
  │     └─ 返回 { childId, name, backend, provider, model, ... }
  │        （返回值必须是 lossless JSON：缺席的字段要省略，不能写 undefined）
  │
  ├─ catalog 追加一行 ────────────────> parent 的 subagent/catalog 事件（id · label · mode）
  │
  │                                  ┌─ 干活：turn / step / tool call
  │                                  └─ 结束：completed / errored / aborted / evicted
  │
  ├─ <──────────── settlement notice ── 唯一通道，带 child 的收尾原文，只到一次
  │     └─ parent 忙：inject 到下一步；parent 空闲：followup 开新一轮
  │
  ├─ wait_agent([id...]) ────────────> 只回状态，不回原文；已在跑就等到下个终态
  ├─ send_message(id, text) ─────────> 追加输入；child in-turn 则下一步消费
  ├─ interrupt_agent(id) ────────────> manager 级信号（外部 child 也收得到）
  └─ list_agents / list_agents(descendants) ──> 名册：状态、名字、label、最近活动
```

三个面读的是同一份直属子会话清单，也必须给同一个答案：

```text
                    childStatus(ctx, child)        ← lib/subagents.js，唯一判定
                              │
        ┌─────────────────────┼─────────────────────┐
        │                     │                     │
   turn-guard           list_agents            wait_agent
  （回合收不了工）      （名册状态列）        （要不要继续等）
```

判定规则：**有常驻 Agent 时以它为准**（catalog 的 `activity` 只说明 Session 存在，不说明这一轮开着）；外部 child 轮次之间没有常驻 Agent，才回退到 catalog 的 `activity`；native 行没有常驻 Agent 就是 inactive。三面各有一套规则的时期，出现过「守卫说有 1 个在跑、名册里一个都没有」。

回合守卫只覆盖 subagent，不覆盖 job：job 的对应物是 watchdog 的 `uncollected` / `stalled` 提醒，因为 job 的结算由宿主 completion notice 负责，不依赖 parent 停在 turn 里。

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

绑定是**一次调用**：`subagent({ prompt, task_id })`。工具在建子会话之前校验任务（必须是 ready 且无 owner），建完立刻 `reassign` 给新子会话，并在结果里带回 `taskId` 与 `taskRevision`。

```text
subagent({ prompt, task_id }) ──> 校验 ready/unowned ──> 建 child ──> reassign ──> { childId, taskId, taskRevision }
```

- 阻塞或已被占用的任务**直接拒绝**，不会先起一个无主的 child；
- 绑定失败（例如 revision 被别人改过）不丢 child：结果里给 `childId` + `taskBindError`，Lead 用当前 revision 重试一次即可；
- 完成也只要一次调用：`team_task_update({ action: "complete", expected_revision: taskRevision })`——revision 来自 spawn 结果（或压缩后用一次 `team_task_list` 重新取）；
- 外部 AgentPort 子会话没有 DSH Team 工具，绑定与完成都由 Lead 代做；
- Team task 的完成与 `wait_agent` 观察到的 settlement 仍是两套状态；任务板更新不会唤醒 child，也不会结束等待。详细生命周期见 [Agent Teams](teams.md)。

## 外部子会话的 GUI 入口

AgentPort 子会话在父会话的 catalog 里是 `mode: "external"`，宿主列表对它禁用点击（`aria-disabled`、`tabIndex=-1`）。但它的 Session 是**真实落盘**的——bridge 把每一轮都追加进去（`turn/start`、`user/message`、`assistant/attempt`、tool call），所以历史可读。

`packages/kagari/client.js` 因而补了一个入口：捕获阶段的点击装饰器，当被点的禁用行 `aria-label` 命中某个 `mode: "external"` 的 catalog 行时，直接 `uiWorkspace.openSession(childId)` 打开那个子会话。不存在的行、非子会话的行一律放行给宿主，行为不变。

代价与边界：打开看到的是 bridge 写入的 DSH 事件流，不是外部产品（omp / codex）自己的终端渲染。

## Role 与 dispatch

Role 只提供 persona 文本、channel 与派发默认值（`cwd`、`preset`、`maxDepth`）——**它不钉 provider/model**。「谁回答」由调用点决定：`subagent` 的 `provider` / `model` 参数，缺省时落到组成里的默认路由（`defaultProvider` / `defaultModel` / `defaultReasoningEffort`）。`agentport:` 前缀表示外部子会话。

两边不能混着点菜：`deepseek-flash` 是宿主侧的原生模型 id，AgentPort 后面是别人家的产品（codex / omp），没有这个模型。

- **不写 `provider` 时由模型决定路由**：原生模型 id 直接落原生路由（`provider` 留空 = 宿主自己的默认），即使默认配置或角色把家族指到 AgentPort 也不跟。写法就是只传 `model`。
- **显式写了外部 `provider` 又配原生模型**是自相矛盾，`subagent` 在起子会话之前直接拒掉（`deepseek-flash is a native model and cannot run on agentport:…`）——不在外部那边等报错，也不静默换成别的模型跑，否则回来的结果和调用方以为的不是一回事。

persona 正文来自 `rolesRoot` 下的 `<role>/PERSONA.md`——随包在 `presets/kagari/roles/`，在与路由同一处（`kagari-spawn.config.roles`）用 `source` 指向；`consult` 是唯一内联 `prompt:` 的 role。加载发生在插件 apply 时一次，改 persona 要重载预设。

### persona 的 frontmatter 归谁

随包正文**不带 frontmatter**：搬进来时已经剥掉，`roles.js` 运行时本来也会剥。所以 `models:`（pi 侧优先级）与 `dsh_models:`（`nolanho-harness` 的 `persona-models` 检查项）这两个字段在本仓库不再存在，dsh 侧唯一的绑定就是组成里的 `provider` / `model`。这两行仍留在 harness 的源文件里，只服务 pi / codex；它们与 kagari 的路由不一致也不再是漂移，因为 kagari 不读它们。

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
