# 仓库布局

状态：已接受；2026-11-17 合并了只有一个子包的 family 目录。

## 目标

保持标准的私有 pnpm workspace。根目录是仓库边界；每个可安装的 bundle 或 capability package 拥有自己的 manifest、源码、资产、测试和 README。

包名、preset id 和 bundle 顺序是公开契约；目录名描述角色，不重复包名。

## 目录树

```text
packages/
  kagari/                    # dsh-kagari bundle；src/、presets/kagari/、tests/
  agentport/                 # dsh-agentport external provider
  memory/                    # dsh-kagari-memory 分层记忆 bundle
  harness/
    observation-pack/        # dsh-observation-pack（延迟无损观察归档 + obs_recall）
    handoff/                 # dsh-handoff（600K/160K 交接压缩引擎）
    quality-gate/            # dsh-quality-gate（dirty-edit / blind-verifier / exit-guard）
    skills/                  # dsh-kagari-skills（可移植工程 SOP 技能包）
  hub/
    host/                    # dsh-hub
  session/
    micro-compact/           # dsh-session-micro-compact
    optimize/                # dsh-session-optimize
    snooze/                  # dsh-session-snooze
    recall/                  # dsh-session-recall
  shellout/
    host/ protocol/                   # dsh-shellout* packages
    docs/ examples/ scripts/           # family 自有材料
  tools/
    code-structure/          # dsh-code-structure
    shell-policy/            # dsh-shell-policy
    telemetry/               # dsh-kagari-telemetry
  web/
    chrome-tidy/ personal/ pwa-push/   # dsh-* web packages
    search/                            # dsh-web-search（providers + ./tool）
```

已移除只剩一个子包的 family：`bundles/`、`subagent/`、`web-search/`。`hub/hub` 改为 `hub/host`，`web-search/search` 改为 `web/search`。

## 包边界

| 目录                  | 包                                                                                | 角色                                                                                                                                       |
| --------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/kagari/`    | `dsh-kagari`                                                                      | preset bundle：`src/`、`presets/kagari/`（含 `kagari` / `kagari-ptc` / `kagari-worker-ptc` / `kagari-worker`）、tests、patch、README、SPEC |
| `packages/harness/*`  | `dsh-observation-pack` / `dsh-handoff` / `dsh-quality-gate` / `dsh-kagari-skills` | 可独立挂载到任意 preset（含官方 `standard`/`ptc` 与 Supermesh Worker）的通用质量内核包                                                     |
| `packages/agentport/` | `dsh-agentport`                                                                   | external provider 实现及其 bundle patch                                                                                                    |
| `packages/memory/`    | `dsh-kagari-memory`                                                               | 分层记忆 bundle：裁剪 `dsh-mnemon` 并提供只读记忆检索工具                                                                                  |
| `packages/hub/host/`  | `dsh-hub`                                                                         | 带内置 Session producer 的收件箱宿主                                                                                                       |
| `packages/session/*`  | `dsh-session-*`                                                                   | session optimize、snooze、recall 与 semantic micro-compact（`toolResultPruner`）                                                           |
| `packages/tools/*`    | `dsh-shell-policy` / `dsh-code-structure` / `dsh-kagari-telemetry`                | 零依赖 POSIX shell 词法与准入策略、AST 代码结构工具、离线会话遥测分析                                                                      |
| `packages/web/*`      | `dsh-*`                                                                           | personal web layer、chrome tidy、PWA push、search（含 `./tool` 多渠道搜索工具）                                                            |
| `packages/shellout/*` | `dsh-shellout*`                                                                   | shell 执行宿主、protocol、Rust controller/supervisor                                                                                       |

`eng` 和 `research` bundle 在 session 迁移到 `standard` 后已移除；生产 profile 不再链接它们。

## 根目录

- `package.json` 只是私有 workspace 元数据。它没有 `main`、`exports`、`files` 或 `dsh.bundle`，不能作为 DSH bundle 解析。
- `pnpm-workspace.yaml` 直接覆盖两个扁平包，以及 `packages/*/*` 下的 family 包。
- 根脚本转发到各包脚本：
  - `test` 运行每个包的 test；
  - `build` 运行每个包的 build；
  - `typecheck` 运行每个包的 typecheck。
- `tools/` 拥有仓库 gate 与离线验证脚本：`check-surface.mjs` 对比 host surface 与 `tools/dsh-surface.json`；`check-tool-surface.mjs` 对比模型可见工具面快照；`check-versions.mjs` 检查 DSH 版本与范围；`check-docs.mjs` 检查链接和包索引；`check-deps.mjs` 检查 runtime import；`check-locale.mjs` 检查双语字典；`check-assembly.mjs` 检查 bundle/preset row 不变量；`check-hygiene.mjs` 检查仓库卫生；`check-pack.mjs` 检查 15 个可发布包的元数据与 `pnpm pack` tarball 完整性（发布流程见 [`docs/releasing.md`](./releasing.md)）。`pnpm run check:repo` 并发运行全部八个仓库 gate，`pnpm run check:pack` 运行打包门禁。此外，`tools/runtime-smoke.mjs`（`pnpm smoke`）在隔离临时目录中启动无密钥真实 DSH 运行时做端到端冒烟（缺少 sibling `deepseek-harness` 时自动跳过并返回 0），`tools/render-prompts.mjs`（`pnpm prompts`）组装 `kagari` 与 `kagari-ptc` 全五层（`L0`/`L1`/`L2`/`sidecar:inspector`/`sidecar:infra`）系统提示词并校验 KV-Cache 与隔离不变量（支持 `--check` 与 `--out <dir>`）。
- 根 `README.md` 是仓库索引；kagari bundle README 在 `packages/kagari/README.md`。
- 所有 TypeScript 包构建到被忽略的 `lib/`；不提交生成物。profile link 只有在 `pnpm build` 后才可用。
- `docs/repo-layout.md` 是这份布局规范。

## 迁移记录

2026-11-17 的扁平化只改目录：

1. `packages/bundles/kagari` → `packages/kagari`
2. `packages/subagent/agentport` → `packages/agentport`
3. `packages/hub/hub` → `packages/hub/host`
4. `packages/web-search/search` → `packages/web/search`
5. 删除空的 `packages/bundles`、`packages/subagent`、`packages/web-search`
6. 删除根目录本地兼容 symlink：`src`、`presets`、`cordis.patch.yml`
7. 包名（`dsh-kagari`、`dsh-agentport`、`dsh-hub`、`dsh-web-search`）、preset id `kagari`、row id 和 bundle 顺序均未变化。
8. 生产 profile 的 `link:` 路径更新到新目录；bundle 顺序仍是 `dsh-agentport` 在 `dsh-kagari` 前。

## 验收

- 干净 checkout 下 `pnpm install --frozen-lockfile` 成功。
- `pnpm run check:repo` 通过：host surface 与快照一致；版本/范围正确；文档和包索引可解析；runtime import 已声明；locale 字典一致；记录过的 bundle/preset 组合未变化。
- `pnpm test` 通过 kagari 的 `node:test` 和 AgentPort 的 Vitest。
- `pnpm build` 构建 AgentPort 和所有 TypeScript capability package；`pnpm typecheck` 对声明它的包通过。
- 每个 profile link 都指向已构建的 `lib/`（`dsh-session-optimize` 作为薄兼容层透传预编译的 `dsh-rust-optimize`）。
- kagari 包能解析 preset 资产，并从 sibling harness checkout 加载角色。
- 生产 profile 从 `packages/kagari` 和 `packages/agentport` 导入，两个 bundle 名仍在 `dsh.profile.bundles`，服务启动无 plugin load error。
- 根目录不再有 `src/`、`presets/`、`tests/`、`cordis.patch.yml` 或 `SPEC.md`。
