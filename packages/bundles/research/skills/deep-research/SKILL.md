---
name: deep-research
description: "深度调研的多 Agent 编排工作流（DSH 版）：把调研目标拆成可并行、边界不重叠的子目标，用 workflow / subagent 派真实独立子代理并行采集（web_search 等），聚合为成品报告文件 + 关键结论摘要。用于：系统性网页/资料调研、竞品/行业分析、批量链接/数据集分片检索、长文写作与证据整合；用户提及 深度调研/Deep Research/Wide Research/多 Agent 并行调研 时使用。不依赖 codex exec（那是 codex/claude/xbot/goose 用的共享版）。"
---

# Deep Research（DSH 版）

用 dsh 自身的多 Agent 能力重写的深度调研流程；共享版 `deep-research`（基于 `codex exec`）不适用于 dsh。

## 流程

1. **拆题**：把目标拆成可并行、边界不重叠的子目标——按来源分片 / 按角度分片 / 按章节分片。每个子目标给出：任务、产出文件路径、结果结构。
2. **并行采集**：
   - 子目标 ≥3 且需要结构化结果：用 `workflow` 工具，每个子目标一个 `agent(prompt, { label })`，阶段并行，产出写文件；
   - 子目标 2 个或轻量：用 `subagent`（`run_in_background: true` 并行派活，`job_output` 收集）。
   - 采集工具：`web_search`（网页/论文/中文内容）；URL 直达内容按需 `read` 或 bash curl（受文件策略约束）。
3. **聚合**：子代理各自把结构化产出写入 `research/<slug>.md`；主代理只读子代理返回的摘要与文件路径聚合，不把全文搬进上下文。
4. **成稿**：主代理精修出 `report.md`，返回「成品报告文件路径 + 关键结论/建议摘要」。

## 规则

- 派活 prompt 精简：只含子目标 + 产出格式 + 文件路径；子代理自读自写。
- 证据可追溯：每个结论标注来源 URL。
- 主代理上下文保护（硬规则）：不复制全文；聚合基于摘要与文件路径。
- 单目标多轮迭代（边采集边修正方向）：用 `ralph`（fresh-agent 循环）而不是一次性 workflow。
- 不得嵌套本 skill：子代理是采集者，不是调研编排者。

## 产物

- `research/<slug>.md`：各子目标结构化产出。
- `report.md`：最终成品报告。
- 向用户返回：报告文件路径 + 关键结论/建议摘要。
