# 坚持与预算进宪法：失败不是撤退的理由，岔路口交上级定

## 目标与验收

| #   | 目标                                                                                          | 验收方式                                                                                                                                                                                |
| --- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 失败本身被写成允许的状态，而不只是「不许撤退」                                                | 首段含 `Failure is expected and permitted`，锚点覆盖该句                                                                                                                                |
| 2   | 失败的「量」不是撤退理由，负面反馈的「内容」仍按证据读                                        | 首段含 `the volume of negative feedback is not by itself a verdict on the goal` 与 `Neither justifies trading the task for an easier one`，两条都有锚点                                 |
| 3   | 预算写成 owner 的授权：无 deadline、无 token 上限、token 与时间不计费，且不越过证据与宿主上限 | bullet 含 `no deadline, no token ceiling, no charge for tokens or time` 与 `Completion is the only objective, bounded by …`，两条关系与边界内容各有锚点                                 |
| 4   | 二次失败升级但不缩范围                                                                        | `escalates per ## Delegation` + `never buys a smaller scope` 两条锚点；会诊阶梯仍只在 `## Delegation`                                                                                   |
| 5   | 清楚的分歧就停下来问上级，而不是只有不可逆的大决定                                            | `Stop at a clear divergence that evidence and a stated default cannot settle … and ask the superior to decide: the user, or the session that spawned a child`；总条件与两个分支各有锚点 |
| 6   | 锚点抓住已知的削弱写法，摘要钉住正文本身                                                      | 15 条锚点带关系与极性；mutation 表 14 个已知削弱逐个让至少一条锚点失配；`PERSISTENCE_SHA256` 让该节任何未被讨论的改动直接变红                                                           |
| 7   | 字节预算随政策移动并留原因                                                                    | 上限 20480 → 21504；正文 21236 字节（相对 main 净增 959，超出旧上限 756，余量 268）；测试注释与包 README 写清移动规则                                                                   |
| 8   | 不破坏既有闸门                                                                                | `pnpm peers check`、`pnpm lint`、`pnpm fmt:check`、`pnpm test`、`pnpm build`、`node tools/check-repo.mjs`（7 门）、`pnpm typecheck` 全绿                                                |

## 可写范围

- `packages/kagari/presets/kagari/plugins/constitution/index.js`
- `packages/kagari/tests/constitution.test.mjs`
- `packages/kagari/README.md`
- `docs/mechanisms/collaboration.md`
- `.specs/constitution-persistence/`

不动：`kagari:discipline`（暂停规则留在原地，新节不复制）、`dev-sop` 与 `delivery` 正文（后者在另一仓库）、其它插件、生产 `dsh-web` 进程。

## 关键决定

- **新开一节，而不是塞进 `## Working with the user`**：那节回答「什么时候可以停、什么时候该问」，这条回答「凭什么继续、预算由谁承担」。塞进去会让一条头条政策变成别人 bullet 的从属从句，而那节已有五条规则。
- **位置放在 `## Evidence and honesty` 之后、`## Before you act` 之前**：先定证据怎么算，再定凭什么继续，最后才是步骤。证据与坚持是同一层的内外两面。
- **「失败是允许的」单独写出来**：只写「不许撤退」的版本被首轮评审判为语义软化——许可变成了禁令。
- **负面反馈只否「量」，不否「内容」**：初稿写 `negative feedback is not evidence that the goal was wrong`，等于否认反馈的证据价值，与同文件的「证据优先」冲突；改成「量本身不构成对目标的判决」，反馈内容仍要按证据读。
- **预算写清「不计费」**：只写 `no token ceiling` 只表达不限量，不表达免费；写成 `no charge for tokens or time` 才覆盖 owner 那句「免费 token、无 deadline 压力」。
- **「完成是唯一目标」保留排他性，同时加边界**：`Completion is the only objective, bounded by ## Evidence and honesty and the host's limits`。去掉边界，它会压过证据规则；去掉 `only`，模型又会拿想象出来的费用或效率跟完成目标权衡。
- **停问写成动作**：`goes … for the decision` 只能靠推断，改成 `Stop … and ask`，并补一句「问一次比静默走错便宜」，说明它与 `## Working with the user` 的提问成本规则的关系。
- **停问的触发是「清楚的分歧」，不是「不可逆」**：早期稿把门槛放在 `irreversible`，第三轮评审指出它比请求里的「明确分歧点」窄——两个都讲得通的可逆方向，只要证据定不下来，也该交上级。改成 `a clear divergence that evidence and a stated default cannot settle`：证据定不下来、也没有已说明的默认可循，才停；有最小可逆默认时按 `## Working with the user` 走。范围/契约变化仍不在列——那条规则已经拥有它。
- **锚点解释改动动了哪条规则，摘要保证改动不会悄悄落地**：锚点表提升为模块级 `ANCHORS`，锚点从「片段」改成带关系与极性的子句（`Neither justifies trading …`、`and ask the superior to decide`、`completion is the only objective, bounded by …`），已知削弱写进 mutation 表（14 个变体：禁令软化、预算反转、停问降级与极性翻转与删除、分支坍缩、上级丢失、反馈限定词翻转、提问动作否定、触发次数、升级否定、边界脱钩、许可加限、主语替换）。每个变体都必须让至少一条锚点失配。
- **摘要钉住正文本身，但只钉这一节**：字符串锚点永远可以被绕——第四轮评审把 `Completion is` 换成 `Saving effort is`、把 `cannot settle` 翻转成 `can settle`，锚点全绿。所以该节正文另有 `PERSISTENCE_SHA256`（正文原样的 sha256，含缩进与换行；第五轮评审的缩进探针证明归一化版本会漏掉结构变化）：改这节必须同时改常量，没经过人的改动会先变红。它能证明的就是这件事——文字变了、要有人看；证明不了改得对，也管不了相邻小节写一句话重新解释它，那些是 review gate 的事。其它小节暂不纳入，属独立改动。
- **预算抬到 21504，而不是压缩别的条款**：本改动之前正文 20277 字节、余量 203，本节净增 959，压不出来。要压就得改六处左右已由锚点表守住的规则，我也没有做出可复核的候选 diff——这是「没有做」，不是「做不了」；把它写成备选而不是结论。这个上限此前只动过一次：`5c4a619` 建立时为 13312，`7ba7905` 吸收远程执行与表达形态时抬到 20480，本次是第二次移动。
- **预算的移动规则进包 README**：`.agents/README.md` 写明 package-local 事实留在包 README，`.agents/adrs/` 只收难以回滚的架构决定；因此不强塞 ADR，而是在 README 宪法层写「只在新增可移植政策时移动，且要写明原因」。

## 被否决的方案

- **只加到 `kagari:discipline` 的 `## Work discipline`**：那里已有一条「不能因上下文压力、工作量或实现未完成而暂停」，看似同族；但「预算由 owner 放开」与「真岔路口交上级」是政策判断，纪律层自称只装机制，放进去会让政策随工具漂移，且与宪法 `## Working with the user` 的近邻规则分居两层。
- **拆成条款散落进 `## Working with the user` 与 `## Evidence and honesty`**：省字节，但「失败不是撤退理由」和「预算由 owner 承担」会变成别人的从句，读者与模型都不再把它当规则；锚点表也无法为它单独设门。
- **写「你有无限 token」这类数值式表述**：与既有 `Do not report your own token usage` 打架。新节把预算写成 owner 的授权（不必省，但也不必报），而不是一个可以被引用、被展示的数字。
- **用「负面反馈不是证据」表达不撤退**：否认反馈的证据价值，与证据优先冲突。否决。
- **把范围/契约变化留在岔路分支里**：与 `## Working with the user` 的合同面授权重复。否决。
- **只靠短语锚点，不加 mutation 测试**：两轮评审用内存变体证明「11 条短语锚点」拦不住削弱（删分支、翻转 `no`、插入 `not` 都全绿）。否决。
- **以「不可逆」作为停问门槛**：比请求的「明确分歧点」窄，可逆但证据定不下来的分歧会就地拍板。否决。
- **顺手删掉 `## Expression` 里与 `## Language and expression` 重复的两处「no preamble / no recap」**：是真正的重复，能省约 130 字节，但与本需求无关；留给独立改动，避免这次 review 同时看两件事。

## 评审与处置

两轴独立评审（`agentport:codex` / `gpt-6.1-sol`，`reviewer` + `consult` 各一座，互不可见），共四轮：对 `f7d2d75`、`7f7e82a`、`5990718`、`c6788c6`。按合并规则取更严的一档，blocking 与 should-fix 逐条处置：

| 轮次 | 来源                       | 结论                                                                                                   | 处置                                                                                                          |
| ---- | -------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| 1    | 变更轴 blocking①           | 「无限预算」可读成无视宿主上限与共享资源规则                                                           | bullet 加 `bounded by … the host's limits`                                                                    |
| 1    | 变更轴 blocking② / 请求轴② | 岔路口边界不可靠，且没有显式停止动作                                                                   | 收窄定义，改写成 `Stop … and ask`，补「问一次比静默走错便宜」                                                 |
| 1    | 请求轴①                    | 缺「失败是允许的」这一许可语义                                                                         | 首段加 `Failure is expected and permitted`                                                                    |
| 1    | 变更轴 fix③                | 与既有 home 重复（预算、完成、阶梯描述）                                                               | 删掉二次失败 bullet 里的阶梯复述；预算与证据改用指针                                                          |
| 1    | 变更轴 fix④                | 「完成是唯一目标」可能压过证据要求                                                                     | 加证据与宿主边界                                                                                              |
| 1    | 变更轴 fix⑤                | 锚点可被弱化改写绕过                                                                                   | 锚点扩表；真正补齐在第二轮                                                                                    |
| 1    | 变更轴 fix⑥                | 记录里的预算算术与前例表述不准                                                                         | 记录改为「13312 → 20480 首次移动，本次第二次」，并写最终数                                                    |
| 1    | 变更轴 fix⑧                | 长期决定只记在 `.specs/`，应按仓库约定进 `.agents/`                                                    | 不采纳：`.agents/README.md` 规定 package-local 事实留包 README，ADR 只收难以回滚的架构决定；移动规则落 README |
| 1    | 变更轴 nit⑦                | README 与 `collaboration.md` 重复层清单                                                                | 既有重复（本改动前就在），本次只在两处同步加词；合并表格属独立改动                                            |
| 2    | 变更轴 blocking            | 11 条短语锚点拦不住削弱（删分支、翻转 `no`、插入 `not` 全绿）                                          | 锚点改成带极性的完整子句（15 条），新增 mutation 测试守「削弱必红」                                           |
| 2    | 请求轴 fix①                | 「负面反馈不是证据」越界，与证据优先冲突                                                               | 改成「量本身不构成对目标的判决」                                                                              |
| 2    | 请求轴 fix②                | (d) 软化：免费与排他性丢失                                                                             | `no charge for tokens or time` + 恢复 `the only objective`                                                    |
| 2    | 变更轴 fix②                | 记录把 `or` 并列写成四项交集                                                                           | 记录改为「总条件 + 两个并列分支」                                                                             |
| 2    | 变更轴 fix③                | 记录仍用初版算术（682）                                                                                | 统一为 21240 / 净增 963 / 超出旧上限 760 / 余量 264                                                           |
| 3    | 请求轴 fix                 | 停问触发比请求的「明确分歧点」窄（只收不可逆或 owner 专属）                                            | 改成「证据与已说明的默认都定不下来」的清楚分歧；可逆但定不下来的也停                                          |
| 3    | 变更轴 blocking            | 又找到六种让锚点全绿的削弱（翻转反馈限定词、否定提问动作、改触发次数、边界脱钩、否定升级、给许可加限） | 锚点带上关系与极性（15 条），mutation 表扩到 11 个变体，并写明字符串断言的限度                                |
| 3    | 变更轴 nit                 | `collaboration.md` 的常驻成本数字是旧的（12 → 17.6 KB）                                                | 标成当日数字，并指向字节预算守卫                                                                              |
| 4    | 变更轴 should-fix①         | `Completion is` 不在锚点内，换成 `Saving effort is` 全绿                                               | 锚点带主语；mutation 加主语替换                                                                               |
| 4    | 变更轴 should-fix②         | 停问条件的极性与整句删除都不在锚点内，`cannot settle` → `can settle` 全绿                              | 锚点带条件整句；mutation 加极性翻转与条件删除                                                                 |
| 4    | 变更轴（同轮根因）         | 逐句锚点永远追不上新的削弱写法                                                                         | 加 `PERSISTENCE_SHA256` 摘要断言，把这个小节的正文变成需要人工过 diff 的契约                                  |

## 失败时怎么退回

单个 squash 提交，`git revert` 即回到改动前；不涉及数据、部署与配置。生产 `dsh-web` 按 `patchReload: startup` 加载，撤销与生效同样要等所有者重启，agent 不碰该进程。若字节预算再次吃紧，先压缩停问那段，再考虑抬闸。
