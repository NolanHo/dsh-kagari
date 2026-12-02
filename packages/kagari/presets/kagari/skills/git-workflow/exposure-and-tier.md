# 仓库分级、暴露检查与 `gh` 兼容

## 1. 仓库分级：`process × exposure`

开工前检查 `git remote -v`、`gh repo view --json visibility,isFork,parent,viewerPermission,isInOrganization` 以及仓库根目录/`.github`/`docs` 下的 `CONTRIBUTING.*`、PR/issue 模板、`CODEOWNERS`、`AGENTS.md`/`CLAUDE.md`/`AI_POLICY.md`/`SECURITY.md`。

| 轴           | 档位              | 判定与要求                                                                                                |
| ------------ | ----------------- | --------------------------------------------------------------------------------------------------------- |
| **process**  | `upstream-strict` | 外部维护者仓库，或存在 `CONTRIBUTING`/PR 模板/`CODEOWNERS`/DCO/CLA；严格服从模板、语言、AI 政策与审批流程 |
|              | `owned-standard`  | 己方或己方组织控制且无正式外部契约；要求清晰 commit、可审 PR 与相关测试                                   |
|              | `scratch-light`   | 仅限用户明确声明一次性实验且无 remote/CI/协作者；仍保持测试与凭证卫生                                     |
| **exposure** | `public`          | 公开仓库/公开 registry/含未知外部协作者；禁私有路径、内部基础设施、机密业务数据、凭证与个人邮箱           |
|              | `org`             | 组织内部仓库；允许组织政策内的内部链接/ticket，仍禁个人私有路径、客户敏感数据与凭证                       |
|              | `private`         | 仅本人可见（无协作者/CI/外部 App）；仍严禁提交凭证，并假设未来可能公开                                    |

**Fail-closed 默认值**：`exposure` 未知按 `public`；`process` 未知且有契约或外部 owner 按 `upstream-strict`，否则 `owned-standard`；AI 贡献政策未知且属外部仓库时先确认再开 PR；`signoff`/DCO 无法确认时按最近提交习惯核对。

## 2. 敏感信息暴露检查

检查覆盖：工作区/staged/untracked、待 push commit（subject/body/author/trailer）、PR/issue/comment 正文、fixture/日志/截图、symlink 目标、package 元数据与 lockfile。

常用快速检查：

```bash
# 1. 核对待推提交身份与正文
git log @{u}..HEAD --format='%h%n%an <%ae>%n%cn <%ce>%n%B' 2>/dev/null \
  || git log -n 20 --format='%h%n%an <%ae>%n%cn <%ce>%n%B'

# 2. 检查暂存/工作区常见密钥、绝对宿主路径与可疑元数据
git diff --cached | rg -n -i '(api[_-]?key|secret|token|password|BEGIN [A-Z ]*PRIVATE KEY|/Users/|/home/|/root/|/data/user/)' || true

# 3. 若环境配置了自定义词表（一行一字面量），追加扫描
[ -n "${DSH_EXPOSURE_DENYLIST:-}" ] && [ -f "$DSH_EXPOSURE_DENYLIST" ] \
  && git diff --cached | rg -n -F -f "$DSH_EXPOSURE_DENYLIST" || true
```

- 发现凭证或疑似密钥（或仓库配有 `gitleaks`/`trufflehog` 报错）：立即停止推送并移除。
- 发现待推 commit 的 `author`/`committer` 邮箱不满足仓库 exposure 要求：停下报告分支、提交数、当前与期望身份，交 owner 决定，**绝不私自篡改作者或 force-push**。

## 3. `gh pr edit` 故障切换（Classic Projects 废弃）

当 `gh pr edit` 报 `GraphQL: Projects (classic) is being deprecated ... (repository.pullRequest.projectCards)` 时，这是 CLI 确定性兼容问题，停止重试，改用 REST endpoint：

```bash
gh api repos/<owner>/<repo>/pulls/<number> -X PATCH \
  -f title='new title' \
  -F body=@pr_body.md \
  -f base='main'
```

仅传需要修改的字段；修改后用 `gh pr view <number> --json title,body,baseRefName` 复核。labels / assignees / reviewers 需走对应 REST endpoint。
