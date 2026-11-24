# Office 按需 · 工作记录

只追加，每条以 `YYYY-MM-DD HH:MM` 开头。

## 2026-11-23 20:20 开工

- 分支 `office-on-demand`，worktree 从 `origin/main@79af551` 建。
- 先确认了两件事，否则整个方案不成立：一是三个 office 工具靠「`skill` 成功加载任一激活名」准入（`tool-office/src/index.ts:144-159`，`activationSkills` 默认含 `office`），二是 registry 的近层赢能让 preset 层遮蔽宿主那四个名字。两者都成立后，方案才从「死路」变成「只需自持 router」。
- 关键取舍：**描述与正文一律现读宿主资产**，本仓库只拥有 `office` 的目录行与 router 正文。前者 115 字符（宿主那条 186），后者必须自写——宿主 router 写「Load `office-docx`」，按需形态下 `skill` 会拒绝该名字。
- 失败即放手：资产目录缺失或 router 资产读不到时返回空列表，不遮蔽，宿主照旧服务四条。

## 2026-11-23 20:45 数字与门禁

- 净省 270（385 → 115），目录 22 行 → 19 行。一开始按「约 95 字符」估算，实测 115，README 与 spec 的数字已按实测改。
- 8 项测试覆盖：目录形态、描述现读（改写资产后跟着变）、router 正文含真实路径、`get` 去 frontmatter 且正文原样、router 缺失不遮蔽、单条缺失只丢一条、未配置即 no-op、描述预算。
- `assembly-expect.json` 加 `office-skills` 行；`just check` 全绿。
