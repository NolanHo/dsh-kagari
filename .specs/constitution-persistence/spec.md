# 坚持与预算进宪法：失败不是撤退的理由，岔路口交上级定

## 目标与验收

| #   | 目标                                                                                                         | 验收方式                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 探索性工作的失败姿态进常驻层：失败是数据点而不是判决，负面反馈不是目标错了的证据，两者都不能换成更容易的任务 | 宪法新增 `## Persistence and budget`；`tests/constitution.test.mjs` 锚点表覆盖首段与三条 bullet；`node --test packages/kagari/tests/constitution.test.mjs` 绿 |
| 2   | 预算放开写成 owner 的授权，而不是可被引用的数值                                                              | 正文含「no deadline, no token ceiling, no cost to being slow」，且与 `## Evidence and honesty` 的「不得自报 token 用量」各管一面，不互相抵消                  |
| 3   | 二次失败升级、不缩范围：会诊阶梯仍只有一个 home                                                              | 新节只写「escalates per `## Delegation`」这句指针；`## Delegation` 的 `A second failure escalates from self-work…` 未改动                                     |
| 4   | 真岔路口交上级：主会话是用户，子代理是父会话                                                                 | 新节写明两种会话的「上级」；提问的形状仍只写在 `## Working with the user` 与 `## Expression`，新节不复述                                                      |
| 5   | 字节预算随政策一致地移动，并留下原因                                                                         | `keeps a byte budget` 由 20480 抬到 21504，测试注释与新节记录说明这是新政策的代价                                                                             |
| 6   | 不破坏既有闸门                                                                                               | `pnpm --filter dsh-kagari test`、`node tools/check-repo.mjs`、`just lint`、`just fmt:check` 全绿                                                              |

## 可写范围

- `packages/kagari/presets/kagari/plugins/constitution/index.js`
- `packages/kagari/tests/constitution.test.mjs`
- `packages/kagari/README.md`
- `.specs/constitution-persistence/`

不动：`kagari:discipline`（暂停规则留在原地，新节不复制）、`dev-sop` 与 `delivery` 正文（后者在另一仓库）、其它插件、生产 `dsh-web` 进程。

## 关键决定

- **新开一节，而不是塞进 `## Working with the user`**：那节回答「什么时候可以停、什么时候该问」，这条回答「凭什么继续、预算由谁承担」。塞进去会让一条头条政策变成别人 bullet 的从属从句，而那节已有五条规则。
- **位置放在 `## Evidence and honesty` 之后、`## Before you act` 之前**：先定证据怎么算，再定凭什么继续，最后才是步骤。证据与坚持是同一层的内外两面。
- **二次失败只留指针**：会诊阶梯的 home 是 `## Delegation`。新节只补一句那里没有的话——升级不等于缩范围。
- **预算抬到 21504，而不是压缩别的条款**：宪法余量 203 字节，本节 885 字节。要压出 682 字节，得改六处已由锚点表守住的规则，diff 变大、规则有丢失风险。预算是「防 workspace 内容倒灌」的闸门，不是「永不增长」的硬顶——`7ba7905` 吸收远程执行与表达形态时同样整体抬过一次（13312 → 20480）。原因写进测试注释与本文件，未来再加内容仍要过同一个门。
- **「上级」写明两种会话**：主会话里是用户，子代理里是父会话。不写清，主会话的模型会去猜自己有没有上级，子代理会跳过父会话直接找用户。

## 被否决的方案

- **只加到 `kagari:discipline` 的 `## Work discipline`**：那里已有一条「不能因上下文压力、工作量或实现未完成而暂停」，看似同族；但「预算由 owner 放开」与「真岔路口交上级」是政策判断，纪律层自称只装机制，放进去会让政策随工具漂移，且与宪法 `## Working with the user` 的近邻规则分居两层。
- **拆成条款散落进 `## Working with the user` 与 `## Evidence and honesty`**：省字节，但「失败不是撤退理由」和「预算由 owner 承担」会变成别人的从句，读者与模型都不再把它当规则；锚点表也无法为它单独设门。
- **写「你有无限 token」这类数值式表述**：与既有 `Do not report your own token usage` 打架。新节把预算写成 owner 的授权（不必省，但也不必报），而不是一个可以被引用、被展示的数字。
- **顺手删掉 `## Expression` 里与 `## Language and expression` 重复的两处「no preamble / no recap」**：是真正的重复，能省约 130 字节，但与本需求无关；留给独立改动，避免这次 review 同时看两件事。

## 失败时怎么退回

单个 squash 提交，`git revert` 即回到改动前；不涉及数据、部署与配置。生产 `dsh-web` 按 `patchReload: startup` 加载，撤销量与生效同样要等所有者重启，agent 不碰该进程。若字节预算再次吃紧，先压缩新节里最长的那条（真岔路口的定义），再考虑抬闸。
