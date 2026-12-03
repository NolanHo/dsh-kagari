# dsh-kagari

kagari 调度 preset、AgentPort 和个人 DSH 扩展包的私有 pnpm workspace。根目录只是仓库元数据；所有可安装的 bundle 和 capability package 都位于 `packages/` 下。

## 包

| Family            | 目录                                                 | 包                                                                 |
| ----------------- | ---------------------------------------------------- | ------------------------------------------------------------------ |
| KAGARI bundle     | [`packages/kagari`](packages/kagari/README.md)       | `dsh-kagari`                                                       |
| Layered memory    | [`packages/memory`](packages/memory/README.md)       | `dsh-kagari-memory`                                                |
| Subagent provider | [`packages/agentport`](packages/agentport/README.md) | `dsh-agentport`                                                    |
| Search backends   | `packages/web/search`                                | `dsh-web-search`                                                   |
| Inbox             | `packages/hub/*`                                     | `dsh-hub`, `dsh-hub-github`                                        |
| Session           | `packages/session/*`                                 | `dsh-session-optimize`, `dsh-session-snooze`, `dsh-session-recall` |
| Web UI            | `packages/web/*`                                     | `dsh-web-personal`, `dsh-chrome-tidy`, `dsh-pwa-push`              |
| Shellout runner   | `packages/shellout/*`                                | `dsh-shellout`, `dsh-shellout-protocol`                            |

每个包都有自己的 README、license、测试和 `cordis.patch.yml`。2026-11-17 的整合把 hub session producer 并入 hub 包、把三个 search provider 合并为 `dsh-web-search`、把 personal web layer 合并为 `dsh-web-personal`；旧包名不再安装。

## Architecture

首次安装与配置见 [`docs/getting-started.md`](docs/getting-started.md)。仓库地图和 ownership 边界见 [`docs/architecture.md`](docs/architecture.md)。机制文档：

- [执行与 job](docs/mechanisms/execution-and-jobs.md)
- [Subagent](docs/mechanisms/subagents.md)
- [Watchdog](docs/mechanisms/watchdog.md)
- [等待与定时](docs/mechanisms/waiting-and-scheduling.md)
- [上下文与压缩](docs/mechanisms/context-and-compaction.md)
- [协作与开发流程](docs/mechanisms/collaboration.md)

## 构建产物

TypeScript 包构建到 `lib/`，**不提交**。把包 link 进 DSH profile 前先构建 workspace：

```sh
pnpm install
pnpm build
```

`main`/`exports` 和 `dsh.client` 需要 `lib/`；link 未构建的 checkout 会加载失败。修改包源码后、重启 DSH 前也要重新构建。

## 命令

```sh
pnpm install
pnpm test       # 每个包的 test
pnpm build      # 每个包的 build
pnpm typecheck  # 每个包的 typecheck
pnpm lint       # oxlint
pnpm fmt        # oxfmt
pnpm check:repo # host surface、版本、文档、import、locale、assembly
just check      # frozen install + peers + lint + fmt:check + test + build + repo gates + typecheck
```

`pnpm test` 会 fan out 到每个包的 test：kagari 使用 `node:test`，TypeScript 包使用 Vitest。

## 安装到 profile

```sh
pnpm install
pnpm build

# external role 需要 AgentPort；只用 internal role 可以跳过
dsh plugin --profile <profile> add 'link:<repo>/packages/agentport'
dsh plugin --profile <profile> add 'link:<repo>/packages/kagari'

# 扩展包示例
dsh plugin --profile <profile> add 'link:<repo>/packages/web/search'
```

Profile link 指向本 workspace；修改包源码后，重启前先重新构建。

`eng` 和 `research` preset 在 2026-11-15 session 迁移到 `standard` 后退役；不再需要 link 这两个 bundle。

布局决策与验收标准见 [`docs/repo-layout.md`](docs/repo-layout.md)。仓库工作规则见 [`AGENTS.md`](AGENTS.md)；决策与规范在 [`.agents/`](.agents/README.md)。
