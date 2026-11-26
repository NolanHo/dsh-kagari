# worklog

## 2026-11-26

1. 建 worktree `constitution-persistence`（base `3fa72a4`），读宪法正文、锚点表、字节预算，以及两次前例（`records-policy-home`、`gate-home-in-constitution`）。
2. 初版：`## Persistence and budget` 885 字节，锚点 6 条，上限 20480 → 21504。`node --test …/constitution.test.mjs` 9/9；worktree 内 `pnpm install` 后跑完整序列（peers / lint / fmt / test 345 项 / build / 7 门 repo gates / typecheck）全绿。`surface` 的 sibling harness 检查因 worktree 旁边没有 `deepseek-harness` 而按记录跳过。
3. 首轮双轴评审（`agentport:codex` / `gpt-6.1-sol`，两座互不可见）：请求轴 pass-with-findings（2 should-fix），变更轴 fail（2 blocking、5 should-fix、1 nit）。
4. 按合并结论改稿：写出「失败是允许的」；把停问写成 `Stop … and ask`；岔路口收窄到「无法自行裁定 + 不可逆 + 范围/契约 + 只有 owner 能拍」；给「完成」加证据与宿主边界；删掉会诊阶梯复述；锚点扩到 11 条。正文 21243 字节，余量 261。
5. 记录：spec 增「评审与处置」表；包 README 宪法层增「字节预算移动规则」（包级事实归包 README，`.agents/README.md` 的约定）。
6. 第二轮评审（对 `7f7e82a`）：请求轴 pass-with-findings（2 should-fix：负面反馈越界、免费与排他性丢失），变更轴 fail（1 blocking：11 条短语锚点拦不住削弱，删分支 / 翻转 `no` / 插入 `not` 六个内存变体全绿；2 should-fix：记录里的岔路结构与预算算术失实）。
7. 第二轮改稿：负面反馈只否「量」；预算写 `no charge for tokens or time` 并恢复 `the only objective`；范围/契约分支移出（`## Working with the user` 已拥有）；锚点表提升为模块级 `ANCHORS`、改成 15 条带极性的完整子句，新增 mutation 测试（六个削弱变体必须让锚点失配）。正文 21240 字节，净增 963，余量 264。spec 的「评审与处置」补第二轮行，算术统一到 21240 / 963 / 760 / 264。
8. 更正：第 4 条把岔路口写成「四项交集」，实际（含 `7f7e82a`）一直是 `or` 并列的分支，`irreversible` 只修饰第二支；范围/契约一支在第二轮移出。
9. 第三轮评审（对 `5990718`）：请求轴 pass-with-findings（1 should-fix：停问触发只收不可逆或 owner 专属，比请求的「明确分歧点」窄），变更轴 fail（1 blocking：又六种削弱让锚点全绿——翻转反馈限定词、否定提问动作、改触发次数、边界脱钩、否定升级、给许可加限；1 nit：`collaboration.md` 的常驻成本数字过期）。
10. 第三轮改稿：停问改成 `a clear divergence that evidence and a stated default cannot settle`（可逆也能停，只要证据与已说明的默认都定不下来）；锚点改成带关系与极性的子句（15 条）；mutation 表扩到 11 个变体；测试注释与 spec 写明「字符串断言判不了语义，改错字面仍要靠评审」。正文 21236 字节，净增 959，余量 268。
11. 顺手把 `collaboration.md` 里过期的常驻成本数字标成 2026-11-18 当日的数字，并指向字节预算守卫。
12. 第四轮评审（对 `c6788c6`）：请求轴 pass、无 finding；变更轴 fail，2 条 should-fix——把 `Completion is` 换成 `Saving effort is`、把 `cannot settle` 翻转成 `can settle`，整套测试仍全绿（根因：逐句锚点永远追不上新写法）。
13. 第四轮改稿：锚点带上主语与停问条件整句；mutation 表扩到 14 个变体（加主语替换、极性翻转、条件删除）；新增 `PERSISTENCE_SHA256` 摘要断言，钉住该节正文（空白归一后的 sha256），改正文必须同时改常量。探针：两种削弱现在各让 3 个测试变红。正文仍 21236 字节；README 宪法层补「摘要把正文钉住」一句。
14. 第五轮评审（对 `682665b`）：请求轴 pass、无 finding；变更轴 fail，2 条 should-fix——摘要建在空白归一的投影上，给正文整体加缩进（把政策变成代码块）仍全绿；注释与 spec 把「检测到正文变了」写成「强制过一次人工 diff」，而相邻小节加一句重新解释该节的话确实拦不住。
15. 第五轮改稿：摘要改成对正文原样求 sha256（含缩进与换行），digest 测试加结构探针；注释与 spec 把能力限定为「这一节文字变了会红」，并写明相邻语境归 review gate。探针：渲染层缩进现在让 3 个测试变红；正文仍是 21236 字节（测试侧改动，正文未变）。
16. 第六轮评审（对 `b13f83d`）：请求轴 pass、无 finding；变更轴 fail，2 条 should-fix 都是措辞精度——`blocks()` 会裁掉该节首尾空白，摘要并没覆盖「首尾空白」；「未被讨论的改动会红」也说不通，摘要只能证「字变了」。行为侧三项探针（重排缩进、改一个词、只动相邻小节）与设计一致，未改。
17. 第六轮改稿：测试注释、README、spec 第 6 行与决策段统一改成「裁掉首尾空白后的正文 + 改正文要同时改常量」「只能证明这一节被改过」，不再提「讨论」与「强制人工 diff」。
18. 第七轮评审（对 `8db5547`）：请求轴 pass、无 finding；变更轴 fail，2 条 should-fix + 1 条 nit——结构探针直接对缩进后的字符串求 sha256，没经过 `sectionDigest()`，因此把 helper 改回归一化也仍然全绿；`sectionDigest` 的注释「raw body and all」与 mutation 表的「any edit」、spec 的「摘要保证改动不会悄悄落地」仍是旧承诺；spec 的评审总轮数停在四轮。
19. 第七轮改稿：探针改成把缩进后的正文装回整篇 `text`，再要求 `sectionDigest(mutated, section)` 与原摘要不同，并断言 `bodyOf` 归一后两者相同（把「归一化会漏掉结构」写成断言）；三处注释与 spec 措辞改成「trim 后正文」「对文字的改动」「摘要钉住这一节的字」；评审段改成「前后共七轮，表格汇总到第四轮，其余见 worklog」。
20. 第八轮评审（对 `a51fd15`）：请求轴 pass、无 finding；变更轴 fail，1 条 should-fix——锚点表的注释仍写「规则被删除或反转时会红」，实际只保证「被锚的词消失会红」，反转只要字面还在就未必；`5990718` 的 commit body「删掉任一锚点必红」也不成立（有被其它锚点遮蔽的）。
21. 第八轮改稿：锚点注释改成「删掉规则依赖的短语会红；保留字面却改掉意思不会，那要靠评审；无害改写也会被拒」，mutation 表只声明「记录已被证明能抓住的削弱」。历史 commit body 的过强表述不另改历史；落到 main 的 squash message 与 PR 正文不含该承诺。
