# Collective Intel（群体智能）

难题不一个人扛：用独立模型/视角并行分析。两个模式：**专家会诊**（强模型，无 persona）与**广度审议**（多 persona 去相关）。

## 选模式

| 模式                             | 用在哪                                                          | 编成                                                          | 产出                    |
| -------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------- |
| 专家会诊 `deep-consult.md`       | 疑难/复杂/根因不明、重复失败、review 不收敛、需要强模型第二意见 | codex/claude code 优先 + 1-2 个跨 provider 强模型；无 persona | `consultation.md`       |
| 广度审议 `broad-deliberation.md` | 盲区、头脑风暴、多方案难抉择、立场辩论、要多视角                | researcher + 2-4 persona；跨 provider/corpus；投票/证伪/裁决  | `DeliberationRecord.md` |

- 问「哪个答案对/怎么修」→ 专家会诊。
- 问「还有哪些可能/选哪条路/谁的利益」→ 广度审议。
- 会诊实质分歧 → 升级广度；广度收敛出技术方案 → 可回会诊核验。

## 触发

| 情形                                                  | 动作                                                    |
| ----------------------------------------------------- | ------------------------------------------------------- |
| 一次能过 / 第一次处理                                 | 主 agent 直接做；第一次失败先自己修                     |
| 同一问题第 2 次失败/反复                              | 专家会诊                                                |
| 预判复杂（跨子系统/根因不明/高 stakes/不可逆）        | 排查同时并行开会诊                                      |
| 分析/调研类任务（要结论/决策/方案，而非解释明确概念） | 专家会诊；涉及多方案/盲区 -> 广度                       |
| 简单概念解释/单源查证/一次问答                        | 直接回答或 `search-sop`/`deep-research`；不启动群体智能 |
| 多方案 trade-off 不明                                 | 会诊；涉及价值/立场/盲区 -> 广度                        |
| 要盲区/多样性/辩论                                    | 广度                                                    |
| 主 agent 卡住且用户不可问                             | 会诊，必要时升级广度                                    |

**并行，不串行等结果**：主线程继续排查，模型回来即合并推进。省 token 不是拒绝群体智能的理由；用模型推动事情。

## 与 dev-sop 的分工

本 skill 出**判断**，`dev-sop` 出**变更的证据**。判据是**对象**，不是有没有 diff：

- 审一个**变更**（写得对不对、满足不满足 spec）→ `dev-sop` 步骤 3 的双塔 review gate，那不是本 skill。
- 判一个**问题**（该不该做、选哪条路、根因在哪）→ 本 skill，模式按「选模式」节判。

双塔的轮次上限与到限后的处置在 `git-workflow/pr.md` 的复审循环。那里把卡住的**取舍判断**（两条标准冲突、两个方案选哪个）送来本 skill；**变更本身**停在 gate 上等判断结果。反过来，本 skill 的结论要落成变更时，按 `orchestration/spec.md` 走。

系统性调研或要成报告时走 `deep-research`；本 skill 只在需要多视角**判断**时用。

## 搜索（每次触发必做）

- 用最快的廉价档（默认 `deepseek-flash`）跑多角度搜索；强模型只做综合与核验。
- 关键主张至少 2 个独立来源，或 1 个一手源 + 独立佐证；冲突并列标注。
- 搜索面：官方文档/源码/issue/论文/博客/论坛 + kanon 私有事实（核时间戳）。
- 产出 `research-report.md`，含 claim 台账 `**字段：主张/检查/发现/判定（[verified]/[inferred]/[unknown]）**`；搜不到标 [unknown]。
- 没有 `research-report.md` 不得进入结论阶段；搜索不可用时记缺口，不假装搜过。

## 共同纪律

- **真实独立 subagent**：每个视角/专家独立进程、独立上下文；单 context 多角色不产生多样性。
- **不嵌套**：群体智能子代理不再开群体智能；卡住返回「无法决定」，由主 agent 升级。
- **上下文保护**：派活给路径，不复制内容；子代理自写产出；主 agent 只读摘要。载体不能写文件时，原样落盘返回文本。
- **crate**：激活必建 `/root/docs/crates/collective-intel/<YYYYMMDD>-<topic>/`；先读 `/root/docs/crates/collective-intel/AGENTS.md`；落盘后补 `index.md`。
- **证据优先**：方案引用 claim 台账；无来源标「无证据」——严重负面信号，不是否决权。
- **硬门**：用户批准前不做变更性执行；只读核查允许；不可逆操作仍须授权。
- **对外只陈述结论**：PR/commit/issue/文档不写「群体智能/会诊/投票」等过程。

## 派发约束（prompt 软约束）

- prompt 明确要求：强模型、跨 provider/corpus、独立结论；每席显式指定模型。
- 载体用运行时现有能力（子代理、CLI、产品工具均可），不绑定具体工具名或别名。
- 同一模型不占多数席位；运行时给不了多样性时记录限制，不假装。

## 执行入口

- 专家会诊 → `deep-consult.md`
- 广度审议 → `broad-deliberation.md` + `personas.md`

## 产出

- `DeliberationRecord.md`（两种模式都写，主 agent 单写）：`**字段：mode（deep|broad）/参与者（专家或 persona）/方案或结论/投票（仅 broad）/最终决策或建议/被放弃方案及理由/未决项 unresolved[]/outcome/成本/分歧度**`
- 其余产物：`research-report.md`、`expert-<name>.md` 或 `persona-<role>.md`、`consultation.md`（deep）、`falsify-ledger.md` / `adjudication.md`（broad）、`log.md`。
- 结论为「需实现 X」：可在同 crate 起 spec（按 `orchestration/spec.md`）；要拆多个 Spec 时读 `spec-decomposition.md`。

## 维护

- **失败回流**：outcome 明确后，把翻案/失败案例提炼为 reference-free 检查条目，追加到 `personas.md`；这是唯一自我修改路径，走仓库变更流程。
