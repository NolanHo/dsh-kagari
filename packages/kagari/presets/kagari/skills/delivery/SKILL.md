---
name: delivery
description: "交付链与多层级协作：载体选型、L0/L1/L2 编排、六字段派发契约、10m 进度巡检、双轴审查形态、spec/波次交付与专家会诊。"
---

# Delivery — 交付链与协作编排

协作原则、载体门禁与双轴审查判据见宪法 `## Collaboration & delegation`，工具参数以工具描述为准。本技能只管落地执行与交付协议。

## 1. 载体选型与层级编排（L0 → L1 → L2）

- **内联**：单一产物、强依赖当前上下文、或拆出信息损失过大 → 主会话直接做。
- **单发 `subagent`**：独立自足，或需独立视角的角色（`tdd-tester` / 审查 / `scout`）→ 派发后继续推进不依赖它的工作。
- **同批舰队**：≥2 件写集互斥、无依赖的工作，或主线 + 并行侦察/审查 → 同 turn 并派多个 `subagent`，靠结算或 `wait_agent` 回收。
- **团队任务板**：共享写风险、有 `blockedBy` 依赖、跨 turn/压缩存活或需 owner 可见 → `team_task_create` → 就绪后 `subagent({ prompt, task_id })` → 验收后显式 `team_task_update(complete)`。单 child 或只读侦察不建任务板。

- **多层级**：`L0 Root` 持有用户意图、独占重资源与最终验收；复杂多流任务可派 `L1 Coordinator`（持有 `subagent` 且在 `maxDepth` 内）在隔离写集内编排 `L2 Worker`；`L2` 直接执行并向上级汇报。
- **三条禁并**：写集重叠、依赖未满足、Root 独占重资源（GPU、端口、共享服务、部署重启、e2e/压测、大构建）。双任务并行时，高上下文损失的自留、自包含的委派，不当传话筒。

## 2. 六字段派发契约

派发 prompt 是唯一上下文边界（角色与技能不自动注入），缺项不派发。多步或跨仓任务落盘 spec，prompt 只给路径。

1. **目标（`GLOBAL GOAL`）**：整体目标与本单元可检验 Done 判据。
2. **输入**：需读的文件路径与前置产物（给路径，不贴大段原文）。
3. **范围（`SCOPE`）**：允许修改的写集与禁触边界。
4. **交付物**：落盘路径与输出格式。
5. **验收（`ACCEPTANCE`）**：只认四类——可 grep、可跑命令与期望值、可对比 diff、可复现行为；拒收「应该没问题」。
6. **约束与交互（`CONSTRAINTS` / `INTERACTION`）**：非目标与禁项；遇歧义、冲突或需越界时停下报 `QUESTION:` / `CONFLICT:`（内部用 `send_message("parent", ...)`，外部 AgentPort 子代理在收盘消息返回），不静默猜。

**回报格式**：变更文件与 commit 哈希；验证命令与实际输出；未验证项与反证；默认决定与改判条件；阻塞与偏差。跨仓只提交本任务文件并分仓报哈希。

## 3. 观测、10m 巡检与复用

- **单通道结算**：子代理正文只走 settlement notice；`wait_agent` 只回状态（10s–10m）；长作业等待用 `job_output({ job_id, match, timeout_ms })`（1s–3m，已结算即返），不轮询。
- **三阶段巡检**：运行中子代理处于 `llm-wait` / `llm-stream` / `tool:<name>`（仅 `llm-stream` 冻结 3m 自动取消）。收到 10m 提醒后调 `list_agents({ agent })` 看增量（`delta.textChars`/`toolCalls`/`recentTools`/`newText`），再决定继续等、`send_message` 纠偏或 `interrupt_agent`。
- **回查与复用**：报告是线索不是证据，须回查文件/diff/命令输出。同 workspace 后续优先 `send_message` 复用已结算子代理；子代理 `QUESTION:` 先自查消化再合并升级。

## 4. 双轴审查与交付形态

- **双轴审查**（判据见宪法 `### Review gate`）：同 turn 并派两个 fresh 会话——契约轴 `reviewer`（对需求/spec）与质量轴 `code-quality-reviewer`（对结构/测试/风险），有条件时跨模型/provider；四态 `APPROVED` / `APPROVED_WITH_NOTES` / `CHANGES_REQUIRED` / `BLOCKED`；修复后派 **fresh** 复审（软上限 3 轮）；降级须如实披露；PR 侧闭环走工作流路由的 `git-workflow`。
- **Spec 与恢复**：按 [spec.md](spec.md) 维护契约层与快照层，恢复前核对状态列与 git diff 一致，单交付物 blocked 时推进其余无依赖项。
- **波次与单 spec**：多子 spec 从干净命名分支按波次建独立 worktree → 同批派 `implementer` 与 fresh `reviewer` → 仅合入通过且未越界节点，合后复验清 worktree，全部合入后做集成验证与全量 diff 审查；单 spec 在隔离 worktree 走基线 → 实现 → 自审 → fresh `reviewer` → 产出 commit。
- **会诊**：疑难根因、二次失败、review 不收敛或重大权衡按 [consult.md](consult.md) 启动专家会诊或广度审议。
