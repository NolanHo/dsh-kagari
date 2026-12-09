# dsh-kagari-memory

`dsh-kagari` 体系的一键分层记忆包：裁剪 `dsh-mnemon`（去掉冗余的 `documents` 与 8 个云 Provider，仅保留按 `$DSH_HOME/mnemon` 隔离的本地 `runtime` + `mnemon-native` + `skills` 自进化 + `light-context`），并把外部配置的 Kanon 知识文档树（`knowledge/` + `memory/` + `worklog/`）以 `role: "narrative"` 接入其三层视图与回合记忆栏。

## 四层职责

| 层级              | 承载组件                                                | 读写机制                                                                                                           |
| ----------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| L1 工作记忆与画像 | `dsh-mnemon-source-runtime`（`USER.md` + `MEMORY.md`）  | `snapshotRefresh: session-start` 保 KV-Cache，`light-context` 压薄上限                                             |
| L2 跨会话碎记忆   | `dsh-mnemon-source-memory-spaces`（仅 `mnemon-native`） | 空闲复盘 + 一键存入；首轮常驻只读 `mnemon_recall`                                                                  |
| L3 知识文档树     | `kagari-kanon-source`（Kanon `:39090` + 配置的 `cwd`）  | `knowledge/` 优先、`memory/` 二段补充、支持显式查 `worklog/`、排除非文档 `artifacts/`；首轮常驻只读 `kanon_search` |
| L4 技能自进化     | `dsh-mnemon-source-skills`                              | 空闲复盘生成 `SKILL.md` 草案 + 回测对比 + 人工采纳                                                                 |

## 工具面收口

配合 `dsh-kagari` 内置 `kagari-tool-gate`：

- 首轮主对话仅新增 **2 个只读工具**：`mnemon_recall`、`kanon_search`；
- 显式写入工具（`mnemon_view_action`、`mnemon_remember`、`mnemon_runtime_memory`）收进 `tool_search("memory")` 延迟组；
- 其余低频空间管理/冗余具名 `mnemon_*` 工具对主对话屏蔽，但保留在宿主供 Mnemon 后台 `idle-review` 子代理使用。

## 安装与部署配置

先构建 workspace，再通过 DSH profile link 安装：

```sh
pnpm install
pnpm build
dsh plugin --profile <profile> add 'link:<repo>/packages/memory'
```

包内不硬编码任何本机目录或私有模型；在目标 profile 的 `cordis.patch.yml` 中按需覆写 `kagari-memory`（指定 `cwd` 开启本地写入与路径提示）和 `mnemon`（指定廉价后台复盘模型）：

```yaml
- id: kagari-memory
  name: dsh-kagari-memory
  config:
    endpoint: http://127.0.0.1:39090
    cwd: /path/to/docs
    timeoutMs: 8000
    healthTimeoutMs: 1500
    offlineBackoffInitialMs: 15000
    offlineBackoffMaxMs: 300000
    writeEnabled: true
    registerSearchTool: true
```

当 `kanon-server` 未启动或不可达时，回合健康探测自动进入指数退避（默认 `15s → 30s → 60s → 120s → 240s → 300s` 封顶），避免未部署 Kanon 的开源默认安装每回合重复探测；一旦显式查询成功或服务恢复，退避立即归零。
