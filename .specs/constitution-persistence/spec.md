# 坚持与预算进宪法：失败不是撤退的理由，岔路口交上级定

## 目标与验收

| #   | 目标                                                      | 验收方式                                                                                                                                                                                     |
| --- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 失败本身被写成允许的状态，而不只是「不许撤退」            | 宪法 `## Persistence and budget` 首段含 `Failure is expected and permitted`，锚点表覆盖该句                                                                                                  |
| 2   | 失败与负面反馈都不是换任务的理由，二次失败也不缩范围      | 首段 `Neither justifies trading the task for an easier one` 与 bullet `never buys a smaller scope` 被锚点守住；会诊阶梯仍只在 `## Delegation`，新节不复述                                    |
| 3   | 预算放开写成 owner 的授权，同时写明它不越过证据与宿主上限 | bullet 含 `no deadline, no token ceiling, no cost to being slow` 与 `bounded by …`（证据节 + 宿主上限），两条都被锚点守住；与 `Do not report your own token usage` 各管一面                  |
| 4   | 真岔路口是显式的「停下并问上级」，且不与提问成本规则打架  | bullet 写出动作：`Stop at a fork the work cannot settle on its own … and ask the superior to decide`；主会话=用户、子代理=父会话；末句 `Asking is cheaper than a silent wrong turn` 交代关系 |
| 5   | 字节预算随政策移动并留原因                                | `keeps a byte budget` 由 20480 抬到 21504；正文 21243 字节、余量 261；测试注释写原因，包 README 宪法层写「移动规则」                                                                         |
| 6   | 不破坏既有闸门                                            | `pnpm peers check`、`pnpm lint`、`pnpm fmt:check`、`pnpm test`、`pnpm build`、`node tools/check-repo.mjs`（7 门）、`pnpm typecheck` 全绿                                                     |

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
- **「失败是允许的」单独写出来**：只写「不许撤退」的初版被首轮评审判为语义软化——请求里的「失败是正常的、可允许的」被吃掉了，只剩禁令。首段改成陈述许可，后面才接禁令。
- **停问写成动作**：`goes … for the decision` 只能靠推断，评审要求显式 `Stop … and ask`；再补一句与 `## Working with the user` 提问成本规则的比较，避免两条规则打架。
- **岔路口要收窄**：「两个都讲得通的选项」把日常权衡也算进去，会变成频繁停摆；改成「work cannot settle on its own」＋「irreversible」＋「scope / contract」＋「call only the owner can make」四重限定。
- **「完成是目标」加边界**：`Completion is the objective, bounded by ## Evidence and honesty and the host's limits`。没有这句，旧稿的「唯一目标」会与证据规则冲突（未验证也算完成），也会让「无限预算」被读成无视宿主上限与共享资源规则。
- **二次失败只留指针**：会诊阶梯的 home 是 `## Delegation`，新节只补一句那里没有的话——升级不等于缩范围。
- **预算抬到 21504，而不是压缩别的条款**：宪法余量 203 字节，本节 980 字节。要压出 682 字节，得改六处已由锚点表守住的规则，diff 变大、规则有丢失风险。这个上限此前只动过一次：`5c4a619` 建立时为 13312，`7ba7905` 吸收远程执行与表达形态时抬到 20480；本次是第二次移动。原因写进测试注释与本文件。
- **预算的移动规则进包 README**：`.agents/README.md` 写明 package-local 事实留在包 README，`.agents/adrs/` 只收难以回滚的架构决定；因此不强塞一个 ADR，而是在 README 宪法层写「只在新增可移植政策时移动，且要写明原因」。

## 被否决的方案

- **只加到 `kagari:discipline` 的 `## Work discipline`**：那里已有一条「不能因上下文压力、工作量或实现未完成而暂停」，看似同族；但「预算由 owner 放开」与「真岔路口交上级」是政策判断，纪律层自称只装机制，放进去会让政策随工具漂移，且与宪法 `## Working with the user` 的近邻规则分居两层。
- **拆成条款散落进 `## Working with the user` 与 `## Evidence and honesty`**：省字节，但「失败不是撤退理由」和「预算由 owner 承担」会变成别人的从句，读者与模型都不再把它当规则；锚点表也无法为它单独设门。
- **写「你有无限 token」这类数值式表述**：与既有 `Do not report your own token usage` 打架。新节把预算写成 owner 的授权（不必省，但也不必报），而不是一个可以被引用、被展示的数字。
- **只用「不许撤退」而不写「失败是允许的」**：首轮评审认为请求的第二句被吃掉，许可变成禁令。否决。
- **用 `goes … for the decision` 间接表达停问**：首轮评审认为触发条件不够机械，与提问成本规则的关系也得靠猜。否决。
- **顺手删掉 `## Expression` 里与 `## Language and expression` 重复的两处「no preamble / no recap」**：是真正的重复，能省约 130 字节，但与本需求无关；留给独立改动，避免这次 review 同时看两件事。

## 评审与处置

两轴独立评审（`agentport:codex` / `gpt-6.1-sol`，`reviewer` + `consult` 各一座，互不可见）。首轮结论：请求轴 pass-with-findings（2 条 should-fix），变更轴 fail（2 blocking、5 should-fix、1 nit）。按合并规则取更严的一档，blocking 与 should-fix 逐条处置：

| 来源                           | 结论                                                | 处置                                                                                                                |
| ------------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 变更轴 blocking①               | 「无限预算」可读成无视宿主上限与共享资源规则        | bullet 加 `bounded by … the host's limits`                                                                          |
| 变更轴 blocking② / 请求轴 fix② | 岔路口边界不可靠，且没有显式的停止动作              | 收窄定义，改写成 `Stop … and ask`，补「问一次比静默走错便宜」                                                       |
| 请求轴 fix①                    | 缺「失败是允许的」这一许可语义                      | 首段加 `Failure is expected and permitted`                                                                          |
| 变更轴 fix③                    | 与既有 home 重复（预算、完成、阶梯描述）            | 删掉二次失败 bullet 里的阶梯复述；预算与证据改用指针，不复述                                                        |
| 变更轴 fix④                    | 「完成是唯一目标」可能压过证据要求                  | 同上边界句                                                                                                          |
| 变更轴 fix⑤                    | 锚点可被弱化改写绕过                                | 锚点从 6 条扩到 11 条，覆盖许可、边界、停止、比较四类语义                                                           |
| 变更轴 fix⑥                    | 记录里的预算算术与前例表述不准                      | 本节改为「13312 → 20480 是第一次移动，本次第二次」，并写出 21243 → 21504                                            |
| 变更轴 fix⑧                    | 长期决定只记在 `.specs/`，应按仓库约定进 `.agents/` | 不采纳：`.agents/README.md` 写明 package-local 事实留在包 README，ADR 只收难以回滚的架构决定；预算移动规则落 README |
| 变更轴 nit⑦                    | README 与 `collaboration.md` 重复层清单             | 既有重复（两处表格本改动前就在），本次只在两处同步加「坚持与预算」；合并表格属独立改动                              |

## 失败时怎么退回

单个 squash 提交，`git revert` 即回到改动前；不涉及数据、部署与配置。生产 `dsh-web` 按 `patchReload: startup` 加载，撤销与生效同样要等所有者重启，agent 不碰该进程。若字节预算再次吃紧，先压缩新节里最长的那条（停问 bullet 的四重限定），再考虑抬闸。
