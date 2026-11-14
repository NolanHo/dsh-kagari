---
name: knowledge-loop
description: Execute the Deep Research Loop — assimilate new material (links, topics, articles, upgrade requests) into the lumigyph knowledge graph via an iterative search→analyze→write→gap-detect cycle. Use when new information must enter the knowledge base (courses/), when a legacy-format course must be upgraded to MDX, or when running the batch upgrade queue. Contract source: design/deep-research-loop-spec.md.
---

# Knowledge Loop Skill

执行知识图谱 Deep Research Loop：把新材料沉降进 `courses/` 知识图谱。契约源是 `design/deep-research-loop-spec.md`（状态 schema、收敛门、授权边界以 spec 为准）；本 skill 是执行细则。与 `learning-page` skill 的分工：learning-page 管"怎么写好一个页面"，本 skill 管"新信息如何进入图谱"（learning-page 的叙事标准在这里被引用）。

## 不变量（违反即失败）

1. **state 是唯一真相源**：`pipeline/state/<topic>.json` 缺失或不可解析 = 该 topic 视为未开始。**禁止从会话记忆重建 state**、禁止用记忆补 seen/gaps 条目。
2. **禁止绕过质量门**：收敛判据由 `scripts/check-converge.mjs` 机器判定，agent 不得自填状态冒充收敛。
3. **禁止走捷径**：`scripts/convert-dsl-to-mdx.mjs` 不是升级路径；升级必须真实跑过搜索（`searchRounds > 0`）。
4. **每步完成即落盘**：见 checkpoint 节，任何中断从最后落盘点续作。
5. **不为旧格式追加内容**：命中 bundled jsx / json 块页面的材料 → backlog + 升级候选标记，不写旧格式正文。

## 触发入口

- `loop ingest <url|topic|path> [--into <course-id>] [--intent update|deepread|new]`
- `loop upgrade <course-id>`（指定升级）或批量升级队列模式
- 自然语言意图解析到以上语法。

**同步/异步**：`update` 模式同步收敛；`new-node`/`upgrade` 异步（多轮），结束时向用户返回回执（处置 N 份材料、更新 M 节、K 个 gap 待续、stage 状态）。**去重命中**：fingerprint 在 `_global-seen.json` 已存在 → 不重跑，返回命中记录（首次并入位置 + 时间），用户带新意图可强制重处理。

注意：`loop ingest` / `loop upgrade` 是**意图语法**（agent 在对话中解析并执行的触发约定），不是独立 CLI 命令——没有命令入口实现锁/pendingInputs/原子写，这些由执行 agent 按本 skill 协议临场执行。

## 第一步：锁与续作

1. 检查 `pipeline/state/.active`：该 topic 已有循环在跑 → 材料追加到 `pendingInputs[]`，结束（不并发执行）。
2. 获取锁：`mkdir pipeline/state/<topic>.lock`（原子）；失败 = 有锁 → 同上。成功后在 `.active` 注册 `{topic, pid, startedAt}`。
3. 读 `pipeline/state/<topic>.json`：存在 → 校验 schemaVersion；`loopPhase` 非 idle → 从最后 checkpoint 续作（`gaps[].status=open` 为续作集）；缺失/损坏（.bak 也坏）→ 新建。
4. 清理：循环结束（正常或 stalled）→ 释放锁（rmdir + 从 .active 移除）。

## 第二步：图谱定位（关联判定）

命令化检索（禁止凭记忆）：`rg -n -F '<标题/关键词>' courses/*/course.json courses/*/chapters/*.mdx`，命中清单写入 state 的 `probe`。无 probe 输出不得判 `update`/`upgrade`。

判定表（按序）：

| 条件 | 模式 |
|---|---|
| 命中 MDX 节点（title 或 tags 重合） | `update` |
| 命中旧格式节点（bundled jsx / json 块） | `upgrade` |
| 无相关节点 | `new-node` |
| 仅关键词命中（title/tags 不重合）或证据不足 | `backlog` | 路由结果，**不建 state 文件**：只记 `pipeline/backlog.md` + `_global-seen.json`（status=backlog），`backlogIncrement` 按归一化主题字符串命中累加，达 2 升级为 `new-node` 候选 |

**fingerprint**：有 URL → `sha256(canonical_url)`（小写 scheme+host、去尾斜杠、query 仅留 id/doi/arxiv）；无 URL → `sha256(归一化标题 + 首段正文)`。写入 `_global-seen.json`（`processedByTopics[]` 记录各 topic 处置）。

**多 topic 命中**：匹配最强者为主 topic 完整处理；其余仅建 `crossLinks kind: "shared-source"` 指向主 topic，不重复写。

## 第三步：循环体

每步完成后 checkpoint 落盘（见下），再进入下一步。

1. **搜索/收集**：通道按主题性质（arxiv / web / zhihu / docs；用会话内搜索工具）。手动材料并入工作集后补搜。每个新 fingerprint 入全局 seen 并落盘。来源记录：`canonicalUrl`/`retrievedAt`/`contentHash`/`sourceType`/`versionOrCommit`。
2. **分析**：材料在图谱中的位置（进展/竞争/先例/tangent）。对 update 模式做**增量语义分类**：
   - `add`（新事实不改变已有主张）→ 追加
   - `refine`（缩小适用范围/补条件）→ 追加或在原段落就地补条件
   - `qualify`（加边界/例外/不确定性）→ 追加或就地标注
   - `contradict`（反驳已有内容）→ **不得自动覆盖**：创建 conflict 记录，正文保留双方条件与证据，状态 `accepted-contextual`；核心主线冲突阻止发布
   - `supersede`（同内容新版本）→ 允许就地改写受影响段落，旧版本 git 可溯，记 `supersededBy`
   - `deprecate`（不再推荐）→ 标记 + 就地改写
   - 仅 `add` 且不触及已有推理链 → 可走纯追加路径；其余分类 → 就地改写是允许的（"不动正文"是默认行为不是硬约束），改写留痕（`<SectionMeta updated="..." sources="[...]"/>`）
3. **写作**：按模式（update 增量 / new-node 新建 / upgrade 重写），遵循 learning-page 叙事标准（problem → prior work → new idea → impact → tangents，无跳跃；tangent 收集不切掉）。new-node 写集：`course.json` + `index.html` + `entry.jsx` + `chapters/overview.mdx` 全套 + shell build。upgrade 写集：同上 + 先确认 `searchRounds > 0`；`.mdx.draft` 暂存，收敛后原子切换。
4. **缺口检测（结构化）**：跑 `scripts/check-section-provenance.mjs`——每个 `##` 节首段须有 `sources[]` 脚注引用，或该节关联 `crossLinks kind=prereq` 边；不满足 → 自动生成 `gaps[]` open 条目。floor 白名单（calculus/linear-algebra/probability/discrete-math/data-structures/algorithms/OS/compilers/networks/ML-basics）内概念不强制 prereq；白名单外概念首现无边 → 标 gap。prereq 边指向 stub 必须落盘 `courses/<stub-id>/STUB.md`（`pending: true`）并进 backlog。**closed-gap 复检**：新材料与已关闭 gap 解决依据相关 → 转 `reopened` 复检（矛盾→reopened+相关章节标记；扩展→closed+note；确认→不变）。
5. **循环**：有 open gap → 针对 gap 补搜（每 gap ≤ 3 次搜索）；gap 无法关闭 → `accepted`（理由必须命中 `insufficient-evidence`/`out-of-scope`/`floor-prereq`/`pending-upstream-node` 之一）。

## Checkpoint 落盘（强约束）

以下时机必须先写 state 再继续：循环入口（mode/probe）；每个新 fingerprint；每个 gap 状态转换；每次文件写入之后；stalled/中断退出。写盘：`.tmp` + rename（原子）；写前复制 `.bak`。`loopPhase` 记录当前阶段（idle/locating/searching/analyzing/writing/gap-detecting/converging/stalled），续作从 phase 对应步骤开始。

## 收敛门

跑 `scripts/check-converge.mjs`，PASS 才算收敛（不 PASS 时不得 commit）：

- `gaps[]` 无 open；closed 带 `resolvedBy`（实际 commit/章节/边）；accepted ≤ 2 且理由命中预定义集
- git diff 非空且触及 `chapters/*.mdx` 或 `course.json`
- `check-crosslinks.mjs`：目标存在；`related`/`seealso` 双向，`prereq` 单向允许
- new/upgrade 页 `?overflow` 四门全 0；update 跑增量门（crossLinks + course.json 合法 + 新章节局部检查）

**预算**：maxRounds=5；每轮至少新增一个 fingerprint 或关闭/accept 一个 gap；耗尽或连续两轮无进度 → `stalled` + 不 commit + 未决 gap 转人工。

**发布门**：`new-node`/`upgrade` 收敛后 `stage: "awaiting-publish"`，**禁止 commit**，等人工翻 `"published"`；`update` 可自动 commit。

## 收尾

1. 全量门过的模式跑 `?overflow` 四门（浏览器验证）；update 增量门
2. git commit（仅收敛 PASS 且 stage 允许）
3. 用户回执：处置 N 份材料、更新 M 节、K 个 gap 待续、stage 状态、去重命中记录
4. 释放锁；`.active` 移除
5. 若 `pendingInputs[]` 非空 → 提示下轮处理

## 验证清单（收尾前逐项过）

- [ ] `check-converge.mjs` PASS
- [ ] `check-crosslinks.mjs` PASS
- [ ] `check-section-provenance.mjs` 无新增 open gap（或均已处置）
- [ ] state JSON 合法（schemaVersion 校验）、已原子落盘
- [ ] 无旧格式正文写入（upgrade 除外，且 upgrade 走 draft 原子切换）
- [ ] `_global-seen.json` 已更新
- [ ] 锁已释放、`.active` 干净
- [ ] 回执已返回用户

## 参考

- 契约：`design/deep-research-loop-spec.md`
- 页面叙事标准：`learning-page` skill（无跳跃、tangent、prereq 边、floor）
- 存量清单：`pipeline/upgrade-queue.md`（批量升级队列）
