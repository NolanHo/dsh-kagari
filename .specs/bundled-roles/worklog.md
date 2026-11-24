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

## 2026-11-23 审查第一轮（两席都被中止，但各留下一条真问题）

两席在返回前被平台停止，没有正式结论；它们各自独立发现的线索经我复核后成立，且是同一个根因：

**`oxfmt` 重写了 persona 正文。** 我把 `PERSONA.md` 交给 `pnpm fmt` 之后又提交，格式化器给列表插了空行、把 roundtable 的表格重新对齐——8 份里有 6 份（researcher / scout / tdd-tester / implementer / lark / roundtable）与来源不再逐字一致，而 README 里的 sha256 是格式化之前算的。A3 的「正文与来源一致」当时只在**渲染结果**上成立（`roles.js` 会 `trim()`），文件字节已经漂了。

修法：

1. `.oxfmtrc.json` 的 `ignorePatterns` 加 `**/presets/kagari/roles/**/PERSONA.md`——提示词正文不是仓库文档。
2. 按来源重新生成 8 份文件（body trim + 一个结尾换行），README 表的 sha256/字节数原本就是按这个口径算的，复核后一致。
3. 复核：`pnpm fmt` 之后再 `git status`，persona 不再变化；`fmt:check` 通过（扫描文件数 437 → 429，正是被排除的 8 份）；渲染结果与源正文 8/8 相同；无兄弟 checkout 的 `preset.test.mjs` 13 pass / 0 skip。
4. spec 的 A3 改写成「渲染结果」，并加一条决定：正文必须躲开格式化器。

## 2026-11-23 审查第二轮（fresh 席）

质量轴（fresh）：CHANGES_REQUIRED，三条（两条 P2、一条 P3），已全部修：

1. `shippedRoles()` 的 `try/finally` 只包住 `loadRoles`，`loadPreset()` 抛错时不会恢复 `KAGARI_ROLES_ROOT` → 整个加载流程进同一个 `try/finally`。
2. e2e README 还在描述旧故障（「package 搬走就缺角色」），而正文随包后 root 跟着 preset 走 → 改成按实际链接的 package 解释；`setup-isolated.sh` 打印与检查的路径改成 `DSH_E2E_KAGARI`（profile 实际链接的那个），否则准备的是源仓库却报告成 fixture。
3. sibling-name 扫描只覆盖 persona，没覆盖组合文件 → `agent.cordis.yml` 也纳入同一断言。
4. P3（允许表条目日后语义变化可能被跳过）：接受，不改——条目按文件与 token 精确匹配，删除/改写时由改动人负责。

修完复核：320 pass / 0 skip、`fmt:check` 干净、7/7 repo gates。提交 `699fec6`。

契约轴（fresh）这一席仍在跑；等它返回后合并结论再开 PR 收口。
