# 子代理层换回原生，等待与收工借自 dsh-better-subagent

状态：待批准（2026-11-19）。基线 `08136fa`（`drop-skill-filter` 分支 tip）。
设计对照记录：[dsh-better-subagent 的 wait/guard 分析](../../.agents/designs/20261119-adopt-better-subagent-wait.md)（阶段 0 产出）。

## 判断与动机

kagari 自建的子代理工具层是 2,433 行（`spawn` 1,050 + `control` 382 + `read` 1,001），对应宿主原生 1,322 行。它换来的独家能力只有三条：

1. `subagent_read`：按需取子会话收尾原文；
2. 工单信封 + 两道闸门；
3. 派发时绑定 Team task。

其中 1 与宿主「结算 notice」这条唯一内容通道冲突（两份内容、两套去重规则），2 与 3 在真实使用中没有出现迹象。同时 `omdsh-dev/dsh-better-dsh` 的 `packages/dsh-better-subagent` 用两个机制覆盖了同一块问题，且更统一：

- **`wait_subagent`**：只回状态行，内容交给 notice；
- **`child-exit-guard`**：接宿主 `agent/turn-stopping`，父会话还有 running 的直属子代理时用 `agent.steer()` 阻止收工。

本 spec 的目标是把它俩抽进来（Apache-2.0，保留署名），同时把 kagari 自建的委派面收缩回宿主原生。

## 目标

1. `wait_agent` 取代 `subagent_read`：**只回状态**，内容一律走结算 notice。
2. 回合守卫：父会话带着在途直属子代理时不能收工；默认关闭。
3. 取消工单信封与派发时 Team 绑定。
4. 工具面换回宿主：`subagent` + `send_message` / `list_agents` / `interrupt_agent`。
5. 保留 wake（所有者要求），但把它的触发面写清并加可执行验证。

## 非目标

- 不引入上游的 CLI adapter（Codex/Claude 走 AgentPort）、`client.js` / `panel.js` 设置页、`/better-subagent/api/*`、`dsh-better-ptc` 依赖。
- 不改宿主仓库 `/root/dsh-web/app`。
- 不删除 AgentPort。
- 不改 `maxDepth` 语义（宿主 1 / 组成 3 / 宪法「一层」三者对齐是独立决定，仍开着）。

## 分阶段

每个阶段独立可合并，前阶段不依赖后阶段。

### 阶段 0：署名与许可

把上游两个模块的算法搬进本仓，属 Apache-2.0 的二次分发义务：

- 新增 `.agents/designs/20261119-adopt-better-subagent-wait.md`，记录来源仓库、commit、文件、许可，以及我们改了哪些地方（超时下限、去掉 CLI/UI/ptc）。
- 仓库根 `NOTICE` 增一节，格式照现有 `packages/agentport` 那段。
- 搬进来的每个文件头部注明 `Derived from omdsh-dev/dsh-better-dsh packages/dsh-better-subagent/src/... (Apache-2.0)`。

验收：`node tools/check-docs.mjs` 通过；`NOTICE` 里 grep 得到上游仓库名与文件清单。

### 阶段 1：`wait_agent` 取代 `subagent_read`

新增 `packages/kagari/presets/kagari/plugins/agent-wait/index.js`，删除 `plugins/read/`。

| 项 | 契约 |
| --- | --- |
| 参数 | `agent_id: string \| string[]`（必填，非空，去重保序；接受 `list_agents` 的名字或 durable id）、`timeout_ms?: integer` |
| 超时 | 默认 300,000；**下限 300,000，上限 3,600,000**；低于下限自动抬到下限。与上游差异：他们把下限设成 15 分钟，这里 5 分钟 |
| 范围 | 只接受调用者的**直属**子代理；未知引用一次性全部报错 |
| 并发 | 所有目标并发等待；任一**就绪**即返回，并把当时所有就绪目标一起返回 |
| 返回 | `{ timedOut: boolean, results: [{ id, ref, state, stopReason? }] }`，**不含任何子会话文本** |
| 状态词表 | `done`（附 stopReason）/ `timed_out` / `aborted` / `not_started`（30s 启动宽限）/ `ended_earlier`（结算早于本次等待，notice 已交付）/ `unconfirmed`（durable 状态读不到） |

正确性（照上游的教训，不照抄其 hosting）：

- `subagent/end` 的 `runId` 必须与最近一次 `subagent/start` 的 `runId` 配对；不配对 → `not_started`/`ended_earlier`，绝不当成本轮完成。
- 折叠子会话日志判定「还有没有排队输入」：比较最后一条带 inserted 的 `agent/inbox/spliced` 与最后一条 `turn/end`；有排队输入 → 继续等。日志用 `ctx.sessionPersistence.open(id, "read")` 读（`plugins/read` 已经在用同一条 API，含 `inheritedEventCount`），不引入 `sessionQuery`，因此可留在 preset 内。
- 读不到日志 → `unconfirmed`，不谎报成功。

验收：

- 单测覆盖六种状态、数组去重保序、只有直属子代理可等、超时下限抬高、`unconfirmed` 分支。
- `node --test packages/kagari/tests/*.test.mjs` 全绿；`tools/tool-surface-expect.json` 里 `subagent_read` 被 `wait_agent` 取代（`--update` 后 diff 只应出现这两个工具的增删）。
- 提示源（`constitution` / `discipline` / 组成文件注释）里 `subagent_read` 全部改为 `wait_agent`，删除 peek / stall 的描述，更新等待上限数字。

回退：本阶段单提交，`git revert` 即恢复 `subagent_read`。

### 阶段 2：回合守卫（默认关）

新增 `packages/kagari/presets/kagari/plugins/turn-guard/index.js`：

- 监听宿主 `agent/turn-stopping`（宿主定义为串行监听器，阻塞结果经 `steer()` 强制再走一步）。
- 收集该 Agent 的**直属**子代理（`lib/subagents.js` 的 `directChildren`），筛选「仍在运行」：native 用 `ctx.agents.get(id)?.status === "running"`；**external（AgentPort）用 `lib/activity.js` 的 activity 判定**，因为外部子会话在轮与轮之间可能没有 live Agent 或状态常驻。
- 非空 → `agent.steer()` 一条 user-role 通知，点名每个 child 并指示用 `wait_agent` 等待或 `send_message` 纠正。
- 设置 `turnGuard.enabled`，**默认 false**；失败一律 fail-open（查询或注入抛错就放行）。
- 与 `watchdog:subagent` 的关系：守卫开启后，那条 60 秒提醒停用；守卫关闭时保留现状。

验收：

- 单测：有 running 直属子代理 → 注入一条 notice 且不抛；无 → 不注入；注入抛错 → 放行并记 warn；`enabled: false` → 不注入。
- AgentPort 子会话的行为**必须在隔离实例实测**后再决定默认值（见「未验证」）。

回退：默认关闭，删行即回原状。

### 阶段 3：取消工单与 Team 绑定

- 删除 `packages/kagari/presets/kagari/plugins/orders/` 与 `packages/kagari/client.js` 里的工单视图分支。
- `subagent` 工具去掉 `order` / `order_id` / `task` / `task_id` 参数（阶段 4 会整体删除该插件，这里先删参数以免提示词继续教它）。
- 提示源删除工单段（`constitution` 派发段、`discipline` 的 `subagent({ task_id })` 段）。
- `.agents/designs/20261118-work-order-contract.md` 与 `.specs/work-order/` 保留为历史记录，状态加一行「已撤销」。

验收：`node --test packages/kagari/tests/*.test.mjs` 全绿（删除对应测试）；`tools/tool-surface-expect.json` 少三个 `order_*` 工具；`node tools/check-repo.mjs` 通过。

回退：本阶段单提交。

### 阶段 4：工具面换回原生

- 组成里挂 `@deepseek-ai/dsh-tool-subagent`（`toolName: subagent`，`modelSelection: true`）与 `@deepseek-ai/dsh-tool-subagent-control`，删 `kagari-spawn` 与 `kagari-control` 两行。
- 删除 `plugins/spawn/`、`plugins/control/`。
- **role 降级为提示层路由**：role（persona + 首选 model alias + effort）改写进 `discipline` 的角色表；派发时用原生工具的 `provider` / `model` / `reasoning_effort` 参数。AgentPort 作为 provider 名（`agentport:codex` 等）。角色正文仍从 `nolanho-harness` 读，但不再经 `spawn` 渲染——改为在提示词里给出路径。
- 这一阶段会让上一轮的工具改名工作大部分作废：名字回到宿主原生，我们只是不再注册自己的。

验收：

- `tools/tool-surface-expect.json` 里的工具集合变成宿主原生四个 + 我们的 `wait_agent` + `wait_for` + `runner` / `admission` / `web_search` 等非委派工具。
- 一次 native 派发、一次 AgentPort 派发、一次 `wait_agent`、一次 `send_message` 的端到端冒烟（隔离实例）。
- 提示词里不再出现 `spawn` / `list` / `interrupt` 作为工具名（`check-tool-surface` 的禁用词检查继续守住）。

回退：这一阶段影响面最大，单独分支、单独 PR；回退即恢复 `kagari-spawn` / `kagari-control` 两行组成。

### 阶段 5：wake 的定位与验证

先纠正一处事实：**宿主与 kagari 都没有「释放空闲会话」的代码**。在 `packages/agent`、`packages/session`、`apps/web` 与 kagari 全仓都搜不到 evict / idle-ttl / reap / dispose-idle 的实现；`kagari:constitution` 里「调度器物化与释放会话」是设计立场，不是已实现的行为。

但另有一条相关的宿主限制：**已归档会话拒绝唤醒投递**（宿主 session controller 的 archived-session gate），所以 wake 对归档父会话是无效动作。

因此 wake 的触发面只有：

1. 结算已被**本进程**观测（`subagent/end` 触发、账本有记录），但父会话当时未物化；
2. 父有 live Agent 时不触发；进程重启时本地子会话随之消失、外部子会话的结算也不会被新进程观测 → **wake 救不了重启**；
3. 父会话已归档时，投递被宿主拒绝。

据此本阶段的动作：

- 保留 wake 与 wake-supervisor，但把上面的触发面写进 `docs/mechanisms/subagents.md`，删掉「父会话未物化是常态」的暗示。
- 加一条可执行验证：构造「账本里有未收割结算 + 父无 live Agent」的状态，断言 supervisor 恢复会话并投递一次（已有测试若覆盖则引用，不覆盖则补）。
- 若实测证明它从不触发，则按「已知限制」记录，不删代码也不假装它是常态保护。

## 被否决的方案

- **上游 npm 包 + `pnpm patch` 改超时**：仍依赖对方，且 patch 脆。
- **整包 fork 成 workspace 包**：多背 128 KB 前端、CLI adapter 与 `dsh-better-ptc` 依赖，而我们只要两个模块。
- **保留 `subagent_read` 的原文通道**：与 notice 形成两份内容、两套去重；`unconfirmed` 这类诚实态也无处安放。
- **保留工单与 Team 绑定**：所有者判断没有使用迹象，维护成本高于收益。
- **用 wake 补投代替守卫**：补投是事后重发，守卫是事前不让收工；前者对 subagent 是错配。

## 可写范围

```
.agents/designs/20261119-adopt-better-subagent-wait.md   （阶段 0 新增）
NOTICE
packages/kagari/presets/kagari/plugins/agent-wait/**      （阶段 1 新增）
packages/kagari/presets/kagari/plugins/read/**            （阶段 1 删除）
packages/kagari/presets/kagari/plugins/turn-guard/**      （阶段 2 新增）
packages/kagari/presets/kagari/plugins/{orders,spawn,control}/**  （阶段 3-4 删除）
packages/kagari/presets/kagari/plugins/{constitution,discipline}/index.js
packages/kagari/presets/kagari/agent.cordis.yml
packages/kagari/client.js
packages/kagari/tests/**
packages/kagari/README.md
docs/mechanisms/**
tools/tool-surface-expect.json
```

## 未验证（必须在阶段 2 之前完成）

- **AgentPort 子会话在 `turn-stopping` 时刻的可见性**：`ctx.agents.get(id)` 是否存在、`status` 是否为 `running`。若外部子会话在轮间仍报 `running`，守卫会把父会话永久锁在 turn 里；若报 `inactive`，则漏拦。两者都必须在隔离实例上各跑一次（native 一个、AgentPort 一个）才能定默认值。
- **`sessionPersistence` 折叠对 AgentPort 子会话是否可读**：读不到时 `wait_agent` 必须落到 `unconfirmed`，该分支要在真实外部子会话上验证一次。

## 失败怎么退回

分阶段单提交；阶段 2、3、4 各自可独立 `git revert`。阶段 4 风险最高，独立 PR，回退方式是恢复组成里的两行并还原两个插件目录。
