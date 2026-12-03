# dsh-kagari-memory

`dsh-kagari` 体系的一键分层记忆包：裁剪 `dsh-mnemon`（去掉冗余的 `documents` 与 8 个云 Provider，仅保留本地 `runtime` + `mnemon-native` + `skills` 自进化 + `light-context`），并把 Kanon（`/root/docs`：`knowledge/` + `memory/` + `worklog/`）以 `role: "narrative"` 接入其三层视图与回合记忆栏。

## 四层职责

| 层级              | 承载组件                                                | 读写机制                                                                                                           |
| ----------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| L1 工作记忆与画像 | `dsh-mnemon-source-runtime`（`USER.md` + `MEMORY.md`）  | `snapshotRefresh: session-start` 保 KV-Cache，`light-context` 压薄上限                                             |
| L2 跨会话碎记忆   | `dsh-mnemon-source-memory-spaces`（仅 `mnemon-native`） | 空闲复盘 + 一键存入；首轮常驻只读 `mnemon_recall`                                                                  |
| L3 知识文档树     | `kagari-kanon-source`（Kanon `:39090` + `/root/docs`）  | `knowledge/` 优先、`memory/` 二段补充、支持显式查 `worklog/`、排除非文档 `artifacts/`；首轮常驻只读 `kanon_search` |
| L4 技能自进化     | `dsh-mnemon-source-skills`                              | 空闲复盘生成 `SKILL.md` 草案 + 回测对比 + 人工采纳                                                                 |

## 工具面收口

配合 `dsh-kagari` 内置 `kagari-tool-gate`：

- 首轮主对话仅新增 **2 个只读工具**：`mnemon_recall`、`kanon_search`；
- 显式写入工具（`mnemon_view_action`、`mnemon_remember`、`mnemon_runtime_memory`）收进 `tool_search("memory")` 延迟组；
- 其余低频空间管理/冗余具名 `mnemon_*` 工具对主对话屏蔽，但保留在宿主供 Mnemon 后台 `idle-review` 子代理使用。

## 安装

先构建 workspace，再通过 DSH profile link 安装：

```sh
pnpm install
pnpm build
dsh plugin --profile <profile> add 'link:<repo>/packages/memory'
```

在 profile 覆写便宜后台复盘模型或 Kanon 地址时，只需覆写 `mnemon` / `kagari-memory` 行配置即可。
