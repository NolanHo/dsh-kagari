# worklog — 双轴 gate 判据回宪法 / dev-sop 与 harness 分开

## 2026-11-22 起点

所有者原话要点（不逐字引）：`nolanho-harness` 以后不会再把 `dev-sop` 接回 dsh，所以两份互相覆盖的风险不必管；但 DSH 自带一份是预期；要**彻底分开**；双轴 gate 的判据搬回宪法。

改前的依赖盘点（已在主 checkout 336bd8b 上核实）：

- 全仓 `dev-sop` 命中 9 文件 39 行；常驻 prompt 里 3 处（宪法 2、纪律 1），工具描述与 plan overlay 0 处。
- 唯一 fail-closed 的边是两个测试文件：`skills.test.mjs`（4 个测试）与 `constitution.test.mjs`（路由表断言 + 一条按 sibling harness 校验技能存在的测试）。
- `~/.dsh/skills/dev-sop` 已不存在，线上 dsh 从 bundle（rank 600）取；`packages/kagari` 无 `lib/` 构建，`presets/kagari/skills/` 即部署产物。
- 依赖的另一半在文档：`docs/mechanisms/collaboration.md` 两处把 `dev-sop` 记成 `nolanho-harness` 的正文；`packages/kagari/README.md` 与 `NOTICE` 也这么写。

## 2026-11-22 改动

1. 宪法新增 `### Review gate`：适用线、两个轴与各自语料、独立性、合并、降级披露、时机。`## Delegation` 不再把判据指给 `dev-sop`。
2. 纪律 `## Complex review` 只留「同一 turn 派发」这条机制，指针改指宪法与 `subagent` 描述。
3. `dev-sop` §2 与 §4 改成指针；§4 删掉四条判据与「验收审查」行。
4. 测试：宪法锚点补 5 条判据；新增「判据只在宪法」与「路由可从 bundle 解析」两条；`skills.test.mjs` 新增可移植性（不得出现 owner 仓库名与宿主绝对路径）与「技能引用的 `### 小节` 必须存在」两条。
5. 文档：`collaboration.md`、`packages/kagari/README.md`、`NOTICE` 把 `dev-sop` 的来源改成本仓库随包。

## 验证（命令 + 结果）

| 命令                                             | 结果                                                            |
| ------------------------------------------------ | --------------------------------------------------------------- |
| `pnpm --filter dsh-kagari test`                  | 295 tests / 0 fail / 0 skip                                     |
| `node tools/check-repo.mjs`（`pnpm build` 之后） | 7/7 gates passed；worktree 内 surface 的 harness 比对按设计跳过 |
| `pnpm fmt:check`                                 | All matched files use the correct format                        |
| `pnpm lint`                                      | 0 errors（21 warnings 为既有）                                  |
| `just check`                                     | 见末尾                                                          |
| 常驻 prompt 实测                                 | 宪法 19,367 B（预算 20,480）；`dev-sop` 在常驻层仅剩路由表 1 行 |
| 技能正文实测                                     | `dev-sop` body 7,462 B（8,192 预算内）                          |

## 待办

- 双轴 fresh 审查（contract / quality），合并 blocking 与 should-fix，再提交、推送、开 PR。

## 隔离验证（dev-sop 不再依赖 sibling 仓库）

在没有 `nolanho-harness`、没有 `.dsh` 的临时树里跑带包本身：

```
$ cp -r <worktree>/packages/kagari /tmp/kagari-isolated-*/packages/
$ cd /tmp/kagari-isolated-*/packages/kagari && node --test tests/skills.test.mjs tests/constitution.test.mjs
ℹ tests 18  ℹ pass 17  ℹ fail 0  ℹ skipped 1
```

跳过的那 1 条是「其余路由技能由 sibling harness 提供」，它的前置条件缺失时按设计跳过；`dev-sop` 由 bundle 解析的断言无条件通过。`yaml` 通过临时树顶层的 `node_modules` 提供，未改动任何仓库文件。

## 2026-11-22 审查第一轮

质量轴（fresh 会话，AgentPort）报 CHANGES_REQUIRED，三条 SHOULD-FIX，已全部修：

1. `packages/kagari/README.md` 许可段仍把全部技能正文归给 `nolanho-harness` → 改为「随包之外的技能正文」并写明 `presets/kagari/skills/` 在本仓库维护。
2. `docs/mechanisms/collaboration.md` 双塔节的 bullet 仍在复述判据（作者不自审、降级三档、互不可见）→ 改成指针；同时把 `subagent` 描述里的合并规则换成「按 gate 合并」，触发条件从「complex or high-stakes」改成「gate 适用时」。
3. `skills.test.mjs` 的 `### 小节` 指针检查大小写敏感 → 归一化为小写比较。

契约轴第一席在返回前被中止（未给结论），其未完成的部分换成第二席（`review-contract-2`）对 `main...HEAD` 重跑。第一席中止前留下的线索（README 许可段 + 另外两处把技能正文归给 harness）已按上面的第 1 条处理，其余 grep 复查只剩 delivery/角色相关表述，属正确的来源说明。

修完后：295 测试全过、7/7 repo gates、lint 0 error、fmt:check 通过。提交 `aa0f5e7`，分支已推送，PR #69。

## 2026-11-22 审查第二轮

- 契约轴第一席（`review-contract`）返回前被中止，未给结论。
- 契约轴第二席（`review-contract-2`）对 `main...HEAD`：**BLOCKED** —— 一条 BLOCKING：宪法锚点没锚住适用线，把「more than one file」改成「one file」测试仍绿。其注入证据：适用线退化、`strictest verdict`→`weakest` 会红、随包正文塞 owner 仓库名会红。
- 修法：`constitution.test.mjs` 补三条锚点（上界「touches more than one file」、触发「changes a test or a contract」、下界「below all three the author reviews alone」），提交 `3329ffb`。自查注入：改「one file」后测试失败（`section "Collaboration" lost its rule: /touches more than one file/i`），清版 17 过 1 跳过。
- 契约轴第三席（`review-contract-3`，fresh）复核：**APPROVED**（anchor fix）＋**APPROVED**（branch），四条注入全部命中预期断言。
- 质量轴第一席：CHANGES_REQUIRED，三条 SHOULD-FIX 已修（见上一节）；质量轴第二席（fresh）复核中。
