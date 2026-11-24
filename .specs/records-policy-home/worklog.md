# worklog — 记录与汇报政策进宪法

## 2026-11-23 起点

主 checkout `377a71f`（bundle 已带 `dev-sop` + `skill-search`）。盘点发现路由表有一行 `| Work records, staged reports, handover | secretary |`，而 harness 的 manifest 里 `secretary` 是 `["codex"]`，`~/.dsh/skills/secretary` 不存在。harness `4eb746a`（11-18）把记录规则整节折进 `rules/dsh/AGENTS.md` 并停掉 dsh 部署，理由是「每会话都适用，但技能只在想起来时加载」；kagari 侧没有跟进，于是留下死路由。

## 改动

1. 宪法 `## Evidence and honesty` 下新增 `### Records and reports`：何时写、写什么（含证据三级的指向）、不写什么、详略判据、落位原则（项目约定 / 回复正文 / 运行时记忆）、反模式。落位的本机路径（`log.md`、记忆库根、vault、报告 crate）不进宪法。
2. 删掉 `## Expression` 里那条 staged report——内容已被新子节覆盖。
3. 路由表删掉 `secretary` 行；`constitution.test.mjs` 期望表同步。
4. 路由校验从「harness 目录里有 `SKILL.md`」改成「manifest 的 `runtimes` 含 `dsh`」。

## 验证

| 命令 / 实验                                                        | 结果                                                                                  |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `pnpm --filter dsh-kagari test`                                    | 318 pass / 0 fail                                                                     |
| `node tools/check-repo.mjs`                                        | 7/7 gates passed                                                                      |
| `pnpm fmt:check` / `pnpm lint`                                     | 通过 / 0 error（21 warnings 为既有）                                                  |
| 宪法字节                                                           | 20,157 B（预算 20,480，余 323 B）；`secretary` 零出现                                 |
| 注入 A：把 `secretary` 行加回路由表（同 harness sibling 的临时树） | 期望表先红                                                                            |
| 注入 B：行加回 + 期望表同步                                        | 部署校验红：`routing table names secretary, which the harness does not deploy to dsh` |
| 清版对照（同 harness sibling）                                     | 9 pass / 0 fail / 0 skip                                                              |

注入都在 `/tmp` 的临时树里做，仓库未留改动。

## 2026-11-23 审查第一轮

- 契约轴：APPROVED_WITH_NOTES。三条 P2：漏了「学到什么」（lessons）；漏了「完整归档报告只在被要求时产出」这条克制；workspace 的记录节与新子节近乎重复（那在另一仓库，列为后续）。
- 质量轴：CHANGES_REQUIRED。两条中、五条低：`runtime's memory` 在本层没有定义；`long or staged` 与「一问一答不写」的边界含糊；「显而易见」和「能否复现」是两套判据；反模式条目与开篇重复；中文注释与英文对落位边界的说法不一致；harness 缺失时测试静默跳过；manifest 形状未断言。
- 修法：When 改成「短任务不写；长任务、阶段汇报、交接写」；What 补 lessons；Not what 把详略统一到「读者能否复现」；Where 改成「workspace 认定的持久知识处」，并补「完整归档报告只在被要求时产出」；反模式换成三条不重复的具体错误；注释把边界限定为「具体路径与机制」；测试显式断言 `skills` 是对象、每个 entry 的 `runtimes` 是数组。跳过分支保留（仓库既有约定：没有 sibling checkout 时跳过该类检查），在 PR 里说明。
- 预算：宪法 20,277 B，余量 203 B——已接近上限，下一轮先腾地方。
