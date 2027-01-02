# dsh-kagari

**Kagari（篝火）** 是面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的多代理调度预设、跨 Harness 子代理适配层与实用扩展包集合。

[English](README.en.md)

## 核心特性

- **多代理调度预设（`dsh-kagari`）**：在单个主会话中以 `subagent` / `wait_agent` / `send_message` / `list_agents` / `interrupt_agent` 编排并发子会话，内置 9 个工程角色（`researcher` / `scout` / `tdd-tester` / `implementer` / `reviewer` / `consult` / `code-quality-reviewer` / `roundtable` / `coordinator`）、工具门控、三阶段停滞看门狗、长耗时 job 托管以及 `TurnNavigator` 发送/回复时间显示。
- **跨 Harness 调度（`dsh-agentport`）**：将 Codex、OMP 等外部 Agent 运行时桥接为原生 `ctx.subagents` provider，让主会话按模型与任务复杂度混合调度原生与外部子代理。
- **独立进程执行面（`dsh-shellout`）**：包含 Rust 实现的 `dsh-shellout-runner` / `dsh-runner-sup`，把长耗时或远端主机命令托管到宿主进程之外，支持断线重连与实时流式读取。
- **Harness 设计宪章**：[`docs/HARNESS_DESIGN.md`](docs/HARNESS_DESIGN.md)（五条准入铁律、明确非目标与逐模块裁决）
- **会话与 Web 增强**：窗口化冷历史与索引加速（`dsh-session-optimize`）、会话回顾视图（`dsh-session-recall`）、分层记忆（`dsh-kagari-memory`）、多渠道搜索（`dsh-web-search`）、通知收件箱（`dsh-hub`）、PWA Web Push（`dsh-pwa-push`）与界面整理插件。

## 环境要求

- **Node.js**：`^22.19.0 || >=24.0.0`
- **pnpm**：`11.x`（见根目录 `packageManager`）
- **DeepSeek Harness**：`>=0.2.2-rc.5 <0.2.3`
- **Rust**（可选）：仅构建 `packages/shellout/runner-rs` 时需要

## 快速开始

### 1. 构建工作区

所有 TypeScript 包编译产物输出至各自 `lib/` 目录（不提交入库），链接到 DSH profile 前需先构建：

```sh
pnpm install
pnpm build
```

### 2. 安装到 DSH profile

```sh
# 安装 KAGARI 整合包（已内置 dsh-agentport、默认预设、工作区扩展与常用社区插件）
dsh plugin --profile <profile> add 'link:<repo>/packages/kagari'
```

- `dsh-kagari` 已通过 `packages/kagari/package.json` 的 `dsh.bundle.patch` 打包并按序挂载 `dsh-agentport` 与全部核心、工作区及社区依赖；**不要**再同时运行 `dsh plugin add 'link:<repo>/packages/agentport'`（会重复插入 `- id: agentport` 行）。仅在不安装 `dsh-kagari` 时才单独链接 `packages/agentport`。
- `packages/shellout/host`（`dsh-shellout`）与 `packages/session/optimize`（`dsh-session-optimize`）是按需启用的能力包（不是 `dsh.bundle`），如需使用请装入 profile 并在 `cordis.patch.yml` 中显式启用；详见 [`docs/getting-started.md`](docs/getting-started.md)。
- 推荐安装预装 Python / Node 科学计算与绘图运行时：`node packages/kagari/scripts/setup-runtime.mjs --verify`（`packages/kagari/scripts/setup-runtime.sh` 保留为薄 POSIX 包装脚本）。

### 3. 最小 `cordis.patch.yml` 示例

在目标 profile 的 `cordis.patch.yml` 中将默认预设设为 `kagari`，并按自己的模型网关配置默认路由：

```yaml
- id: agent-preset-registry
  name: "@deepseek-ai/dsh-agent-preset-registry"
  config:
    default: kagari
    selectedDefault: kagari

- id: kagari
  config:
    spawn:
      defaultProvider: deepseek-official
      defaultModel: deepseek-chat
      defaultReasoningEffort: high
```

详细配置与部署指南见 [`docs/getting-started.md`](docs/getting-started.md)。修改包源码后，重启 DSH 前请重新运行 `pnpm build`。

## 包

| 分类           | 目录                                                   | 包                                                                                              |
| :------------- | :----------------------------------------------------- | :---------------------------------------------------------------------------------------------- |
| KAGARI 整合包  | [`packages/kagari`](packages/kagari/README.md)         | `dsh-kagari`                                                                                    |
| 通用质量内核   | `packages/harness/*`                                   | `dsh-observation-pack`, `dsh-handoff`, `dsh-quality-gate`, `dsh-kagari-skills`                  |
| 分层记忆       | [`packages/memory`](packages/memory/README.md)         | `dsh-kagari-memory`                                                                             |
| 外部子代理桥接 | [`packages/agentport`](packages/agentport/README.md)   | `dsh-agentport`                                                                                 |
| 检索后端       | [`packages/web/search`](packages/web/search/README.md) | `dsh-web-search`                                                                                |
| 通知收件箱     | [`packages/hub/host`](packages/hub/host/README.md)     | `dsh-hub`                                                                                       |
| 会话能力       | `packages/session/*`                                   | `dsh-session-optimize`, `dsh-session-snooze`, `dsh-session-recall`, `dsh-session-micro-compact` |
| 工具与遥测     | `packages/tools/*`                                     | `dsh-shell-policy`, `dsh-code-structure`, `dsh-kagari-telemetry`                                |
| Web 界面增强   | `packages/web/*`                                       | `dsh-web-personal`, `dsh-chrome-tidy`, `dsh-pwa-push`                                           |
| 托管执行面     | [`packages/shellout`](packages/shellout/README.md)     | `dsh-shellout`, `dsh-shellout-protocol`                                                         |

每个子包都带有独立的 `README.md`、测试与 `cordis.patch.yml`。其中 `dsh-kagari` 作为整合包默认挂载核心调度与常用 Web 扩展；`dsh-session-optimize`、`dsh-shellout`、`dsh-session-snooze` 等可按需单独启用。

## 文档

- [入门与配置](docs/getting-started.md)
- [整体架构与所有权边界](docs/architecture.md)
- [仓库目录布局](docs/repo-layout.md)
- 核心机制：
  - [执行与 job](docs/mechanisms/execution-and-jobs.md)
  - [Subagent 调度](docs/mechanisms/subagents.md)
  - [Watchdog 监护](docs/mechanisms/watchdog.md)
  - [等待与定时](docs/mechanisms/waiting-and-scheduling.md)
  - [上下文与压缩](docs/mechanisms/context-and-compaction.md)
  - [协作与开发流程](docs/mechanisms/collaboration.md)

## 开发与验证

```sh
pnpm install
pnpm build       # 构建全部 TypeScript 包到 lib/
pnpm test        # 运行全仓单测（kagari 使用 node:test，其余包使用 Vitest）
pnpm typecheck   # 全仓 TypeScript 类型检查
pnpm lint        # oxlint --deny-warnings
pnpm fmt         # oxfmt 格式化
pnpm check:repo  # 8 项仓库门禁（surface / tool-surface / versions / docs / deps / locale / assembly / hygiene）
just check       # 完整门禁流水线
```

贡献流程与工程规范见 [`CONTRIBUTING.md`](CONTRIBUTING.md)、[`AGENTS.md`](AGENTS.md) 与 [`.agents/`](.agents/README.md)；安全漏洞请按 [`SECURITY.md`](SECURITY.md) 私下报告。

## 许可与致谢

本仓库采用 **Apache-2.0** 许可，详见 [`LICENSE`](LICENSE) 与 [`NOTICE`](NOTICE)。

名称 `kagari` 致敬 Key《Rewrite》Moon 线角色「篝」，仅借用意象，与 Key 无关联。
