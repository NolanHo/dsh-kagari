# Commit 与 Worktree 细则

## 1. Worktree 隔离

非平凡改动默认在隔离 worktree 中开发（除非仓库另有指令或用户要求原地修改）。

**检测是否已在 worktree**：

```bash
GIT_DIR=$(cd "$(git rev-parse --git-dir)" 2>/dev/null && pwd -P)
GIT_COMMON=$(cd "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P)
```

`GIT_DIR != GIT_COMMON` 说明已在 worktree 中（submodule 两者相同，不会误判；新建 worktree 含 submodule 时需 `git submodule update --init --recursive`）。

**创建与初始化**：

```bash
git -C "$TARGET_REPO" worktree add "$WORKSPACE_PATH" -b "$BRANCH" "$BASE_REF"
```

- 起点用稳定具名 ref（分支或 tag），不用裸 SHA（防 detached HEAD）；同一分支不能在两个 worktree 同时 checkout。
- 位置优先级：仓库约定（如 `.agents/worktrees/<slug>`）> `${repo_root}/.worktree/<slug>`。
- 建好后先装/链接依赖并跑一次基线测试，区分既有失败与本轮改动。

**完成与清理**：

- 只清理自己创建的 worktree；**绝不在 worktree 目录内部执行 `git worktree remove`**，须回到主仓根目录执行 `git worktree remove <path>` 并删除已合入分支，必要时 `git worktree prune`。
- 推送建 PR 后在合并前保留 worktree 便于迭代；未确认的工作不得丢弃。

## 2. Commit 规范

- **粒度**：一个 commit 对应一个可独立验证的连贯变更；依赖更新、功能改动、纯重构尽量拆开。
- **格式**：`<type>(<scope>): <summary>`（如 `feat`/`fix`/`refactor`/`docs`/`test`/`chore`），summary 语言与风格服从仓库约定（默认英文），一行说清「改了什么、为什么」。
- **提交前自检**：
  1. `git diff --check`（无尾随空白与冲突标记）；
  2. 跑最窄的相关 formatter / linter / typecheck / 测试；
  3. 用 `git status` + `git diff --staged` 核对变更面，确认无调试残留、无临时文件、无凭证；
  4. 核对 DCO / sign-off / exposure 要求。
- **改写历史边界**：未 push 的本地提交可 `--amend` 或交互式整理；已 push 分支优先追加 commit，任何 force-push（需 `--force-with-lease`）必须先获 owner 授权并记好备份 ref（`git branch backup/<slug> <sha>`）。
