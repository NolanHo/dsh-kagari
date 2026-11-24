# worklog — 角色树随包

## 2026-11-23 起点

主 checkout `79af551`。角色是 DSH 对 `nolanho-harness` 唯一「缺了会话起不来」的依赖：`rolesRoot: ../../../../../nolanho-harness`，`loadRoles` 在 `kagari-spawn` apply 时读 8 份外部文件，读不到就整份 preset 挂不上。体积小（`subagents/` 27 KiB，运行时只读 PERSONA 约 14 KiB），所有者确认 kagari 会维护好分叉。

## 改动

1. `presets/kagari/roles/<role>/PERSONA.md` × 8（7 个 subagent persona + roundtable 的 collective-intel 正文），正文取自 harness `94df84c` 的同名文件剥掉 frontmatter；sha256 与来源写进 `roles/README.md`。
2. `agent.cordis.yml`：`rolesRoot: roles`，8 个 `source` 改成目录名；`consult` 内联不动；顶部注释改成「技能与角色正文都是内容，本组合不读兄弟 checkout」。
3. 测试：shipped registry 测试去掉 skip 与 `findSibling`，加载时清 `KAGARI_ROLES_ROOT`；新增「bundle 自带每个角色源」测试（目录集合、非空、渲染文本 == 文件、正文不含兄弟仓库名）。
4. e2e：`setup-isolated.sh` 的 roles 根改成包内 `presets/kagari/roles`，不再设 `KAGARI_ROLES_ROOT`；`tests/e2e/README.md` 同步。
5. 文档：README（邻居表、数据流图、新增「角色正文」节、依赖方向、许可）、SPEC R5 验收、NOTICE、`docs/mechanisms/subagents.md` 的 frontmatter 段。
6. `tools/docs-allow.json`：三份 persona 里的「技能相对路径」（`plan/spec.md`、`git-workflow/pr.md`、`orchestration/spec.md`、`.agents/skills/feishu-doc-sync/SKILL.md`）加入允许表，理由是它们指向别的 skill 内部而非本仓路径。

## 验证

| 判据                      | 命令 / 实验                                                                                     | 结果                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| A1 无兄弟 checkout 可加载 | 临时树（无 `nolanho-harness`，只 symlink `node_modules`）跑 `node --test tests/preset.test.mjs` | 13 pass / 0 fail / **0 skip**，两条角色测试均通过                                               |
| A2 包内不再引用兄弟仓库   | `rg -n 'nolanho-harness' packages/kagari`                                                       | 仅剩 README/SPEC/roles-README/测试断言（说明与守卫）；`agent.cordis.yml` 与 8 份 PERSONA 0 命中 |
| A3 正文与来源一致         | 逐角色比较 `loadRoles` 渲染的 prompt 与 harness 文件 body                                       | 8/8 identical                                                                                   |
| A4 角色面行为不变         | `roles.size === 9`、channel/描述断言、两条 `KAGARI_ROLES_ROOT` 优先级测试                       | 全过                                                                                            |
| A5 闸门                   | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs`、`pnpm fmt:check`、`pnpm lint`     | 320 pass / 7 gates / 干净 / 0 error                                                             |
| A6 e2e 不再需要 harness   | `setup-isolated.sh` 的 roles 根与 `die` 文案                                                    | 指向包内目录                                                                                    |

`just check` 见末尾。
