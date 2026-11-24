# 索引投影 · 工作记录

只追加，每条以 `YYYY-MM-DD HH:MM` 开头。

## 2026-11-23 19:10 开工

- 分支 `skill-index-projection`，worktree 从 `origin/main@377a71f` 建。
- 先查了 office 那条能不能顺手做，结论是不能（写进 spec 的非目标）：`dsh-skill-office` 只有 `assetRoot` / `pythonEnvironment` 两个配置，四条技能硬编码 `modelInvocable: true`，而 `office/SKILL.md:8` 明写要「Load `office-docx|pptx|xlsx`」——移出目录就得仍可被 `skill` 加载，上游没有 per-skill 开关，只剩「复制上游正文另起 provider」这条会漂移的路。
- 投影按「模型要的」与「机器要的」分开：`whenToUse` 渲染成 `when:` 段（目录刻意不带的路由提示），`provider` / `resourceBase` 进 canonical value，`resourceBase` 只在缺 `path` 时驱动渲染，避免正常路径变长。

## 2026-11-23 19:25 门禁

- `--update` 重生成 tool-surface 基线后先 `oxfmt`，diff 只剩新增字段那 28 行。
- schema 加 `provider` 为必填、`whenToUse` / `resourceBase` 可选，`resourceBase.kind` 用 enum 限定三种。
