# 工单：派发的契约

状态：提案（2026-11-18），等所有者审阅后再动代码。

## 为什么要有这个东西

两个观察。

**一、协作规则几乎全是散文。** brief「应该」带六个字段，变更「应该」过两个审查者，写集「应该」不重叠——但没有任何东西会拒绝一份一条都不带的派发。规则只在模型重新读到它的时候有效。`goal-review` 是反例，它证明另一种做法可行：暂停或完成一个 goal 之前强制 fork 一个 reviewer 出裁决，模型绕不过去。

**二、派发的两边没有共同的组织图。** 派发者知道自己要什么，但不知道子会话处在什么位置；子会话只知道 prompt，不知道自己产出给谁消费、自己处在谁的下游、写集在哪里结束。缺了这张共同的图，协作就退化成礼貌。

本文定义一个双方共持的实体：它在派发**之前**就存在，字段可逐条判定。

## 实体

一张**工单**由三个面组成：

| 面 | 回答什么 | 例子 |
| --- | --- | --- |
| 席位 | 谁来做 | 角色 `implementer`、模型别名、cwd 或 worktree |
| 契约 | 做到什么算完 | 验收项，每项都带验证方式 |
| 位置 | 处在组织的哪里 | 上游输入、下游审查者、阻塞依赖 |

于是「组织」不需要另造概念：**组织 = 席位集合 + 工单 DAG + 审计边**。派发者发一张工单，子会话把工单当作自己身份的一部分领走，审查者在工单上签字。

## 字段

必填程度按工单种类区分：`single`（一个子会话、一个产物）可以省 `reviewers`；`chain`（多单元、跨轮）不可以。

| 字段 | 类型 | 必填 | 谁写 | 谁读 | 闸门 |
| --- | --- | --- | --- | --- | --- |
| `orderId` | string | 总是 | 调度器 | 双方 | — |
| `revision` | integer | 总是 | 调度器 | 双方 | 每次更新都做 CAS |
| `parent` | orderId 或 sessionId | 总是 | 派发者 | 子会话 | 必须存在 |
| `seat` | `{role, model?, cwd?, skills?}` | 总是 | 派发者 | 子会话、调度器 | 角色可解析、模型别名可解析 |
| `goal` | string | 总是 | 派发者 | 子会话、审查者 | 非空、一句话 |
| `acceptance` | `{claim, verify{kind, spec}}[]` | 总是 | 派发者 | 子会话、审查者 | 非空；每项都要有可执行的 `verify` |
| `inputs` | `{orderId 或 path}[]` | 有上游时 | 派发者 | 子会话 | 可解析；不允许内联内容 |
| `deliverable` | `{path, format}` | 总是 | 派发者 | 子会话、调度器 | 必须落在写集内 |
| `writeSet` | string[]（路径前缀） | 总是 | 派发者 | 子会话、调度器 | 非空，或显式声明只读 |
| `forbidden` | string[] | 建议填 | 派发者 | 子会话 | — |
| `interaction` | `{ask, report}` | 总是 | 派发者 | 子会话 | 必须点名报告 schema |
| `reviewers` | `{axis, role, required}[]` | `chain` 必填 | 派发者 | 调度器 | 角色可解析；要求双轴时至少两条不同轴 |
| `blockedBy` | orderId[] | 有依赖时 | 派发者 | 调度器 | 每个上游都 `accepted` 才能派发 |
| `report` | 见下 | 子会话产出 | 子会话 | 派发者、审查者 | 必须匹配 schema |
| `state` | 枚举 | 总是 | 调度器 | 双方 | 只能按状态机转移 |
| `outcome` | `{acceptedBy, closedAt, notes}` | 关闭时 | 调度器 | 双方 | 只写一次 |

子会话唯一负责写的是 `report`：

```json
{
  "status": "complete | blocked",
  "commit": "<提交哈希或产物 id>",
  "verification": ["<一行一条：命令 + 实际结果>"],
  "open": ["<没能验证的项，以及原因>"],
  "decisions": ["<替派发者做过的决定，以及反转条件>"]
}
```

`verification` 不是可选项：只有 `status: "blocked"` 时才允许为空。

## 状态机

```
draft ──G1──▶ ready ──G2──▶ assigned ──▶ running ⇄ blocked
                                            │
                                        G3  ▼
                                        delivered ──▶ reviewing ──G4──▶ accepted
                                            ▲                        │
                                            └── changes_required ◀───┘
accepted ──G5──▶ closed
running ──回收──▶ cancelled        （载体死亡，判断记录在工单上）
```

| 转移 | 谁能触发 | 闸门 |
| --- | --- | --- |
| `draft → ready` | 派发者 | **G1 完整性**：goal、带可执行 verify 的 acceptance、落在写集内的 deliverable、点名了报告的 interaction；`chain` 还必须有 reviewers |
| `ready → assigned` | 派发者经 `spawn({order_id})` | **G2 可派性**：席位可解析、`blockedBy` 全部 `accepted`、写集不与处于 `running` 的工单重叠 |
| `assigned → running` | 子会话 | — |
| `running → blocked` 及回程 | 子会话报 `QUESTION:` / `CONFLICT:`，派发者应答 | 应答内容记录在工单上 |
| `running → delivered` | 子会话结算 | **G3 报告**：schema 匹配；除非 blocked，`verification` 不得为空 |
| `delivered → reviewing` | 调度器 | 要求的审查席位空闲 |
| `reviewing → accepted` 或 `changes_required` | 审查者 | **G4 双塔**：每条要求的轴都有裁决，且裁决会话既不是作者、也不是另一条轴的同一会话 |
| `accepted → closed` | 派发者 | **G5 关闭**：无未决项、报告已挂、outcome 已写 |
| `running → cancelled` | 派发者经 `interrupt` | 回收判断已记录 |

终态只有 `closed` 与 `cancelled`。被取消的工单保留报告与判断，让后来的人能看出它为什么停下。

## 什么仍然留在散文里

验收项写得够不够**有意义**、目标怎么拆成工单、什么时候升级成会诊、某条 finding 算不算阻塞——这些是判断。工单让它们**可见**（字段存在，必须有人填），但不自动化。沿用现有闸门的判据：**可判定的装闸门，判断留散文**。

## 与现有实现的映射

| 现在的东西 | 变成 |
| --- | --- |
| `team_task` 的 subject / description / blockedBy / write_scopes / owner / revision | 工单的 goal / acceptance+inputs / blockedBy / writeSet / seat / revision |
| `spawn` prompt 里的六字段 brief | 工单字段本身；`spawn({order_id})` 把席位绑到已有工单 |
| `goal-review` 的 fork reviewer | G4 的形态：代码能读的裁决 |
| `worklog-guard` 的编辑拦截 | 写集约束的形态 |
| 现在的 `list`（只有会话） | 工单及其状态——这同时补上 issue #35 里外部子会话不可见的那块 |

宿主面不需要新增东西：`team_task` 已经持久化了 subject、blockers、scopes、revision，工单是它的扩展，而不是第二张表。

## 身份卡

子会话启动时，调度器把工单渲染进它的 prompt。这是设计的另一半——让子会话知道自己属于一个组织：席位、契约、上下游。

```
工单 W-20261118-3f2a（revision 2）
席位：implementer（deepseek-flash），cwd <worktree>
目标：<一句话>
验收：
  1. <claim> —— 验证方式：<命令 / 对比 / 复现>
输入：W-20261118-1c07 的报告；<路径>
可写：<前缀>。禁止触碰：<清单>。
上游：W-…-1c07 已完成。下游：契约轴 reviewer。
卡住时：向 <parent> 报 QUESTION: / CONFLICT: 后停止。
报告：{"status","commit","verification","open","decisions"}
```

## 需要你拍板的六件事

1. **强制范围**：所有 `spawn` 都带工单（我推荐：是，并设 `single` 轻量档，只要求 goal / acceptance / writeSet / interaction），还是只有多单元任务才带？
2. **写集越界**：在文件编辑的缝上硬拒（像 `worklog-guard`），还是记录成偏离、交给审查者权衡？
3. **双塔分级**：`chain` 一律两轴，还是加一个 `risk` 字段决定轴数？
4. **存储**：以团队 journal 为真源、`worklog.md` 做投影，还是以文件为真源、journal 当缓存？
5. **工单能否被改**：`ready` 之后是否只有派发者能改，子会话只能提变更请求、由派发者批准？
6. **与 goal 的关系**：一个会话一个 goal、goal 下多张工单——确认；以及工单能否活得比 goal 久。

## 分阶段与验收

| 阶段 | 做什么 | 验收判据 |
| --- | --- | --- |
| P0 | 本文档 | 所有者认可字段表与闸门 |
| P1 | 数据模型 + 身份卡渲染，不装闸门 | 子会话能收到身份卡；`list` 能显示工单状态；现有派发不受影响 |
| P2 | G1 + G3 | 缺验收的派发在子会话创建前被拒；没有验证记录的结算不算 `delivered` |
| P3 | G2 | 上游未完成或写集冲突的派发被拒，并点名冲突的工单 |
| P4 | G4 + G5 | `accepted` 必须有来自不同非作者会话的必需裁决；`closed` 必须写 outcome |
| P5 | 把 `team_task` 合并进工单表 | 只剩一张表；旧任务字段作为工单字段存活；兼容测试通过 |

## 边界

- **不新增提示词层**。工单是数据；宪法管政策，`delivery` 技能管「怎么填这张单」。
- **P1–P4 不改宿主面**：字段都在预设自己的 schema 里。
- **报告 schema 只约束结算**，不约束子会话的工作笔记。
- **现有 `team_task` 调用方在 P5 之前保持可用**；控制台继续渲染投影给它的东西。
