# dsh-hub-session

把 Session 里需要人注意的事件变成 [`dsh-hub`](../hub/README.md) 条目：回合结束（`completed` / `error` / `blocked` / `max-tokens`）与审批请求。只生产，不存储、不渲染。

## 它做什么

- 监听 `session/event`，按 `map.ts` 的规则把事件映射成 hub 条目，`link.sessionId` 指回原会话。
- 每个 Session 只占一条：`externalId` 是 Session id 且 `upsert: true`，后续事件在原条目上刷新，不堆积。
- 每个事件按策略决定触达方式：`push`（进未读并推送）、`badge`（只进未读）、`none`（不投递）。
- 不持有存储、不注册工具、不提供 client 半；条目的权威状态在 hub。

## 安装

```sh
cd packages/hub/session && pnpm build
dsh plugin --profile web add link:/root/code/dsh-kagari/packages/hub/session
```

需要同一 profile 已装配 `dsh-hub`。装完重启 dsh。

## 配置

写在 profile 的 `cordis.patch.yml` 的 `hub-session` 行下，全部可选：

| 字段        | 默认   | 含义                               |
| ----------- | ------ | ---------------------------------- |
| `completed` | `push` | 正常完成的回合                     |
| `failures`  | `push` | `error` / `blocked` / `max-tokens` |
| `approvals` | `push` | 审批请求                           |

每项取 `push` / `badge` / `none`。

## 边界

- 只消费 Session 事件，从不写 Session。
- 重复事件由 hub 的 `source` + `externalId` 幂等吸收，不会重复占未读。
