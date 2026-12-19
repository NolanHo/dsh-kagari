# 发布流程（npm）

本文档说明 `dsh-kagari` 工作区向 npm 发布公开包的范围、门禁与自动化流程。

## 发布范围

工作区共 18 个 manifest（1 个根工作区 + 17 个子包）：

- **15 个公开可发布包**（均声明 `publishConfig.access = "public"`、`publishConfig.provenance = true`、规范 `repository`、随包 `LICENSE` 与完整 `exports`）：
  - 预设整合包：`dsh-kagari`
  - 外部子代理桥接：`dsh-agentport`
  - 记忆与收件箱：`dsh-kagari-memory`、`dsh-hub`
  - 会话能力：`dsh-session-micro-compact`、`dsh-session-recall`、`dsh-session-snooze`
  - 托管执行面：`dsh-shellout`、`dsh-shellout-protocol`
  - 工具库与插件：`dsh-code-structure`、`dsh-shell-policy`
  - Web 与搜索插件：`dsh-chrome-tidy`、`dsh-web-personal`、`dsh-pwa-push`、`dsh-web-search`
- **3 个私有包**（保持 `"private": true`，`pnpm -r publish` 自动跳过）：
  - `dsh-kagari-workspace`（根工作区）
  - `dsh-session-optimize`（薄兼容层，透传 `dsh-rust-optimize`）
  - `dsh-kagari-telemetry`（离线会话遥测脚本）

## 发布前本地验证

在创建 release tag 或触发工作流之前，运行完整校验：

```sh
pnpm install --frozen-lockfile
pnpm fmt:check
pnpm peers check
pnpm build
pnpm test
pnpm typecheck
pnpm lint
pnpm check:repo
pnpm check:pack
```

其中 `tools/check-pack.mjs` 会对全部 15 个可发布包执行真实 `pnpm pack` 并检查每个 tarball：

1. 元数据完整（`description`、`license`、`repository.url`、`repository.directory`、`publishConfig`、`files`、`exports`、`engines.node`、`keywords`），且不依赖任何私有工作区包；
2. 打包后 manifest 中无残留 `workspace:` 协议依赖；
3. `exports`、`main`、`types` 与 `dsh.bundle.patch` 指向的每个目标均存在于 tarball 中；
4. `LICENSE` 文件随包打入；
5. 未泄漏 `tests/`、`*.test.*`、`*.spec.*` 或 `.env` 文件。

## OIDC Trusted Publishing 与工作流

发布由 [release.yml](../.github/workflows/release.yml) 驱动，采用最小权限与 npm OIDC Trusted Publishing：顶层仅授予 `contents: read`，仅在进入 `npm-release` 环境的 `publish` 作业授予 `id-token: write`（配合 `publishConfig.provenance: true`），无需长期静态 npm token。

首次发布前需在 npmjs.org 与 GitHub 完成一次配置：

1. 在 GitHub 仓库 Settings → Environments 中创建 `npm-release` 环境（建议开启维护者审批保护）。
2. 在 npmjs.org 为各公开包绑定 Trusted Publisher：Repository 为 `NolanHo/dsh-kagari`，Workflow 为 `release.yml`，Environment 为 `npm-release`。

### 演练（dry-run）

在 GitHub Actions 中手动触发 **release** 工作流，保持默认 `mode: dry-run`（以及合法的非 semver dist-tag `tag`，默认 `latest`）。工作流会先跑完 `verify` 作业（构建、测试、类型检查、lint、`tools/check-repo.mjs`、`tools/check-pack.mjs`），再在只读权限的 `dry-run` 作业执行 `pnpm -r publish --dry-run`（不触碰 `npm-release` 环境与 OIDC token）。

### 正式发布

1. 按语义化版本更新待发布包的 `package.json` 版本号并合并至 `main`；推送 `v*` 标签前需确保 `packages/kagari/package.json` 的 `version` 与标签版本号（去掉前缀 `v`）严格一致，否则工作流会直接拒绝发布。
2. 推送 `v*` 标签（例如 `v0.1.0` 或预发布 `v0.1.0-rc.1`），或在 GitHub Actions 手动以 `mode: publish` 触发 **release** 工作流：
   - 推送正式标签（如 `v0.1.0`）自动使用 `latest` dist-tag；
   - 推送预发布标签（含 `-`，如 `v0.1.0-rc.1`）自动使用 `next` dist-tag；
   - 手动触发时输入的 `tag` 会校验为合法 npm dist-tag 标识符（拒绝前导 `-` 与裸 semver 字符串）；
   - `publish` 作业通过 `npm-release` 环境与 OIDC 签发 provenance 并发布所有尚未发布的版本。
