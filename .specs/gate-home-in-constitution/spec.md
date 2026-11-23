# 双轴审查判据回到宪法，dev-sop 与 `nolanho-harness` 彻底分开

## 目标与验收

| #   | 目标                                                                                           | 验收方式                                                                                                                                                 |
| --- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 双轴审查的**判据**（适用线、两个轴与语料、合并规则、降级披露、时机）写进 `kagari:constitution` | `node --test packages/kagari/tests/constitution.test.mjs` 的锚点表覆盖这五条；`constitutionText()` 里能读到，字节预算 ≤ 20480                            |
| 2   | 判据只有一个 home：`kagari:discipline` 与 `dev-sop` 不再复述，只留调度机制、载体与指针         | discipline 的 `## Complex review` 只写「同一 turn 派发」＋指向宪法与 `subagent` 描述；`dev-sop` §4 只留独立性表格与指针                                  |
| 3   | 指针可机器校验：技能里引用的宪法小节必须真实存在                                               | `tests/skills.test.mjs` 校验随包技能里反引用的 `### <小节>` 在 `constitutionText()` 里存在                                                               |
| 4   | dev-sop 不再经由 `nolanho-harness` 解析                                                        | `tests/constitution.test.mjs` 从 bundle 断言 `dev-sop` 可解析；路由表校验改为 bundle ∪ sibling 两处查找；随包正文不得出现该仓库名                        |
| 5   | 文档不再把 dev-sop 记成另一仓库的正文                                                          | `docs/mechanisms/collaboration.md`、`packages/kagari/README.md`、`NOTICE` 改后无「dev-sop 在 `nolanho-harness`」的表述；`node tools/check-docs.mjs` 通过 |
| 6   | 不破坏既有闸门                                                                                 | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs`、`just lint`、`just fmt:check` 全绿                                                         |

## 可写范围

- `packages/kagari/presets/kagari/plugins/constitution/index.js`
- `packages/kagari/presets/kagari/plugins/discipline/index.js`
- `packages/kagari/presets/kagari/skills/dev-sop/SKILL.md`
- `packages/kagari/tests/constitution.test.mjs`
- `packages/kagari/tests/skills.test.mjs`
- `docs/mechanisms/collaboration.md`
- `packages/kagari/README.md`
- `NOTICE`
- `.specs/gate-home-in-constitution/`

不动：调度工具实现（`plugins/job-*`、`plugins/spawn/`）、`delivery` 与 `git-workflow` 的正文（在另一仓库）、`nolanho-harness` 任何文件、生产 `dsh-web` 进程。

## 关键决定

- **判据进宪法，形态留在技能**：宪法是常驻层，任何 kagari 会话都持有；「要不要过、怎么算过」属于政策，必须常驻。「哪两个角色、怎么调、模型怎么配」属于载体，留在 `subagent` 描述与 `delivery`。
- **dev-sop 保留领域细则**：它继续管问题分类、三档路由、领域包与执行纪律；审查只留「按路由进入」这一个动作，判据外指。
- **降级披露仍在宪法**：跑不齐两轴要写「单塔 / 单模型双塔 / 非独立自检」，这条是「不得冒称通过」的政策，不是载体细节。

## 被否决的方案

- **把判据放进 `kagari:discipline`**：纪律是机制层，换工具时它就该换；判据是可移植政策，放进去会让政策随工具漂移。否决。
- **判据继续留在 `dev-sop`，只在宪法里加指针**：那正是今天的状态，技能没部署时判据就消失，且下载者拿到的宪法指向一个不存在的正文。否决。
- **删掉 `dev-sop` 的审查一节**：会丢掉「按路由决定是否进入审查」这一条与 `dev-sop` 路由的接口，路由表就没法判断。否决。
- **把 `nolanho-harness` 的 `dev-sop` 一起改**：所有者已明确不会再把那份接回 dsh，另一仓库的正文与本仓库无关。否决。

## 失败时怎么退回

单个 commit（squash 后一个提交），`git revert <sha>` 即回到改动前；不涉及数据、部署与配置。若 `just check` 在 worktree 内因 sibling 仓库缺失而跳过路由校验，记录跳过项而不放宽断言。
