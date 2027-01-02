---
name: git-workflow
description: "Git 提交、worktree 隔离、PR 审查与敏感信息暴露检查入口（含 repo 分级、双轴 review 细则与 gh pr edit 故障切换）。"
---

# Git Workflow

Git 表面与 PR 协作闭环入口。审查门禁适用线与合并规则见宪法 `## Evidence and honesty` 与 `## Delegation`。

## 按需加载

| 场景                                                                | 文件                                         |
| ------------------------------------------------------------------- | -------------------------------------------- |
| 建 worktree、写 commit、提交前自检与分支收尾                        | [commit-worktree.md](commit-worktree.md)     |
| 发起/响应 PR 审查、双轴审查细则与严重度/判定                        | [pr-review.md](pr-review.md)                 |
| 目标仓库定级（process × exposure）、敏感信息扫描、`gh pr edit` 替代 | [exposure-and-tier.md](exposure-and-tier.md) |

GitHub 表面读操作优先 `gh --json`；若 `gh pr edit` 报 Classic Projects GraphQL 错误，按 `exposure-and-tier.md` 切换 `gh api PATCH`。

## 六条红线

1. **先定级再动手**：commit / push / PR / issue / release 前确认仓库 `process` 与 `exposure`；未知按 fail-closed（`exposure=public`）。fork/多 remote 时 process 按 PR 目标、exposure 取最严格者。
2. **仓库契约优先**：语言、PR 模板、标题格式、DCO/CLA、AI 声明以仓库规范为准；不得用自建模板覆盖 upstream 模板；若仓库明确禁止 AI 贡献则立即停止。
3. **敏感信息零提交**：任何仓库（含 private）严禁提交密钥/凭证；`public` / `org` 严禁泄露内部域名/IP、私有路径、客户数据或内部工具过程；推送前执行暴露检查。
4. **严禁伪造提交身份**：禁止 `-c user.name`/`user.email`、`--author`、`--reset-author` 或自造 `Co-authored-by`/`Signed-off-by`；身份不合规时停下报告，由 owner 决定。改写已 push 历史须先获显式授权，主分支永不 force-push。
5. **证据先行**：测试不过不得 merge；一个 PR/commit 对应一个连贯变更；审查实际 diff 而非文字摘要；对外 PR/commit 正文不写内部 agent 编排过程。
6. **在已有 PR 上继续迭代**：相关修复直接追加到当前 PR，只有完全无关的变更才另开新 PR。
