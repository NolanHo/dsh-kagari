# dsh-hub

DSH 的**人的收件箱**：把需要人处理的事——Session 注意力事件、自有数据面板、外部 IM/告警——收进一份由 host 拥有的持久列表。client 半是面板，host 半是唯一的权威存储与 HTTP 面。

## 它做什么

- `ctx.storageDomain` 存条目、幂等回执与序列号：重启不丢，所有浏览器共享同一份未读状态。
- `ctx.webServer` 挂载 API，前缀默认 `/plugins/dsh-hub/api`。
- `ctx.provide('hub')` 让同进程生产者直接投递，不必走 HTTP。
- client 半注册到右侧面板，只负责展示与导航；侧栏行带未读角标，
  `notify: 'push'` 的条目另在 shell overlay 里弹一条短提示（8 秒自动消失）。
- **跑完不立刻提醒**：一轮结束后先等 `settleSeconds`（默认 10 秒）。期间开了新回合 →
  这条完成提醒作废（新回合结束时重新计时）；只是注入了消息/编辑了收件箱而没有开新回合 →
  重新计时而不是丢弃（模型可能根本不会被唤醒，丢了就再也不会提醒）。该会话自己拥有的
  后台任务还在 `running`/`stopping` → 再等一个窗口；**别人或无主的任务不会压住它**。
- 审批请求与失败（`error` / `blocked` / `max-tokens`）不等：它们是已经摆在桌上的问题或
  中断，立即投递。
- **主视图持有时自动已读**：会话被主视图持有（打开着）时，它的未读条目会被自动标为
  已读，也不会为它弹提示——包括一直开着、期间又跑完一轮的会话。判据只是 shell 的
  retain（主视图持有），不是滚动位置、窗口焦点或停留时长：所以**短暂打开一眼也会把它
  标为已读**，而没有 `sessionId` 的条目（GitHub 线程等）不受影响。
- 它**不写 Session**、不处置审批或提问；条目状态与时间戳由 host 生成。

## API

| 方法   | 路径      | 用途                                                         |
| ------ | --------- | ------------------------------------------------------------ |
| `GET`  | `/health` | 存活检查                                                     |
| `POST` | `/ingest` | 适配器投递一条；`source` + `externalId` 幂等                 |
| `GET`  | `/items`  | 按状态 / kind / 数量读列表；`includeArchived=1` 连归档一起给 |
| `POST` | `/mark`   | 标记已读或归档                                               |
| `GET`  | `/stream` | SSE 变更流，先给 snapshot 帧；同样认 `includeArchived=1`     |

`/ingest` 用 Bearer token 鉴权；投递体的字段与错误码见 `src/shared.ts`。
`notify` 决定一条条目怎么找到人：`push` 角标 + overlay 提示，`badge` 只进角标，
`none` 只留在列表里。

## 安装

```sh
cd packages/hub/host && pnpm build
dsh plugin --profile web add link:/root/code/dsh-kagari/packages/hub/host
```

Session 事件生产者已内置为 `dsh-hub/session`，由本包的 `cordis.patch.yml`
一起挂载，不再单独安装包。GitHub 线程生产者仍单独装配：

- `dsh-hub/session`：Session 事件 → 收件箱
- [`dsh-hub-github`](../github/README.md)：GitHub 线程 → 收件箱

装完重启 dsh。

## 配置

写在 profile 的 `cordis.patch.yml` 的 `hub` 行下，全部可选：

| 字段                   | 默认             | 含义                                     |
| ---------------------- | ---------------- | ---------------------------------------- |
| `token`                | `$DSH_HUB_TOKEN` | 适配器在 `/ingest` 上出示的 Bearer token |
| `retention.maxPerKind` | `500`            | 每个 kind 保留的条目数；`0` 关闭上限     |
| `retention.maxAgeDays` | `30`             | 非未读条目的保留天数；`0` 关闭清理       |

保留策略在启动时跑一次，之后每小时再跑一次（进程长驻也不会只靠重启清理）；
每个 kind 的条目被剪掉时会连它的幂等回执一起删，孤儿回执也一并扫掉。

Session 生产者（`dsh-hub/session` 那一行）另有一项设置：

| 字段            | 默认 | 含义                                                     |
| --------------- | ---- | -------------------------------------------------------- |
| `settleSeconds` | `10` | 一轮结束后要静多久才投递；`0` 表示立即投递（回到旧行为） |

## 边界

- 条目归属于 host，不被任何单个浏览器持有；换设备仍看到同一份未读。
- 只从 Session 投影读注意力事件，不写回 Session。
- 未读/已读/归档是 hub 自己的状态，不改变 Session 或工作区。
- 未读条目不参与过期清理（`maxAgeDays` 只管非未读）；未读只受 `maxPerKind` 约束。
