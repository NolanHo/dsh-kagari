# 记录与汇报政策进宪法，撤掉 secretary 的死路由

## 目标与验收

| #   | 目标                                                                      | 验收方式                                                                                                                                                  |
| --- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 可移植的记录/汇报政策随宪法走：何时写、写什么、不写什么、详略判据、反模式 | 宪法 `## Evidence and honesty` 下新增 `### Records and reports`；`tests/constitution.test.mjs` 锚点表覆盖四节；`constitutionText()` 里 `secretary` 零出现 |
| 2   | 落位（本机路径、记忆库、报告 crate）留在 workspace 指令层，不写进宪法     | 宪法正文不含 `kanon` / `~/` / 绝对路径 / CJK；`stays portable` 测试通过                                                                                   |
| 3   | 路由表不再指向 dsh 不部署的技能                                           | 路由表删掉 `secretary` 行；`constitution.test.mjs` 的期望表同步                                                                                           |
| 4   | 路由校验改成看部署事实，而不是磁盘上有没有目录                            | 测试读 sibling harness 的 `config/runtimes.json`，要求每个被路由的技能 `runtimes` 含 `dsh`（bundle 内的除外）；拿 `secretary` 做反例验证会红              |
| 5   | 不破坏既有闸门                                                            | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs`、`just check`、`pnpm fmt:check`、`pnpm lint` 全绿                                            |

## 可写范围

- `packages/kagari/presets/kagari/plugins/constitution/index.js`
- `packages/kagari/tests/constitution.test.mjs`
- `packages/kagari/README.md`
- `docs/mechanisms/collaboration.md`
- `.specs/records-policy-home/`

不动：`nolanho-harness` 任何文件、其他插件、`delivery`/`git-workflow` 正文、生产进程。

## 关键决定

- **放 `## Evidence and honesty` 的子节**：记录的核心契约是证据诚实（已验证 / 已执行未验证 / 未执行），放在同一段里，「evidence graded above」才指得上。顶层新开一节会多一个锚点键，而位置离证据更远。
- **删掉 `## Expression` 里那条 staged report**：它的内容已被新子节覆盖，留着就是同一规则两个 home。
- **不随包 secretary 技能**：内容会与 `~/.dsh/AGENTS.md` 的记录节重复，违反一个事实一个 home；政策进宪法、落位留 workspace 才是这条线的一贯做法。
- **测试改查 manifest**：目录存在不等于部署；`secretary` 在 harness 里一直在、`runtimes` 是 `["codex"]`，旧的目录式校验永远绿。

## 被否决的方案

- **只删路由行、不加宪法子节**：最轻，但下载 kagari 的人就没有记录规则了（宪法只剩证据分级与「阶段汇报要写记录」的碎片）。否决。
- **把 secretary 正文原样搬进 `presets/kagari/skills/`**：与 workspace 指令层重复，而且技能要按需加载——正是它当年被折叠的原因。否决。
- **恢复 secretary 的 dsh 部署**：重新引入对有兄弟仓库的依赖，且与常驻文件重复。否决。

## 失败时怎么退回

单个 squash 提交，`git revert` 即回到改动前；不涉及数据、部署与配置。若宪法字节预算吃紧（当前余量约 0.3 KB），`keeps a byte budget` 测试会先红，届时应压缩措辞而不是放宽预算。
