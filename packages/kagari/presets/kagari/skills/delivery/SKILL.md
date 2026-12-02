---
name: delivery
description: "交付链：载体落法（内联 / 单发 subagent / 舰队 / 团队任务板）、派发契约（六字段与验收）、观测回收、双轴审查形态、spec 与波次交付、群体智能会诊。"
---

# Delivery — 交付链

载体选型原则见宪法 `### Carriers`，审查门禁判据见宪法 `### Review gate`。本技能只定义执行形态与交付协议。

## 1. 载体与并行判据

- **内联**：单一产物、强依赖当前上下文、或经你塑形即失去独立性 → 主会话直接做。
- **单发 `subagent`**：独立自足、单会话可完整承载 → 一次 `subagent`，继续做不依赖它的事。
- **舰队**：≥2 件互不依赖的工作，或「主线 + 并行侦察/审查」→ 同批派多个 `subagent`，统一 `wait_agent` / 结算回收。
- **团队任务板**：多单元共享写风险、有 `blockedBy` 依赖、跨 turn/压缩存活、需 owner 可见 → `team_task_create` → 就绪后 `subagent({ prompt, task_id })` → 收割后显式 `team_task_update(complete)`。

三条硬禁止并行条件：**写集重叠**（同文件/目录）、**依赖未满足**、**主线程独占重资源**（GPU、端口、共享服务、部署、e2e、大构建）。单 child 或只读侦察不建任务板。

## 2. 派发契约

派发 prompt 是唯一上下文边界，缺项不派发。单块工作内联；跨仓库/多步工作写进 spec 文件并在 prompt 中只给路径。

**六字段**：

1. **目标（`GLOBAL GOAL`）**：整体目标与本单元可检验 Done 判据。
2. **输入**：需读的文件路径与前置产物（给路径，不粘贴大段内容）。
3. **范围（`SCOPE`）**：允许修改的写集与禁止触碰边界。
4. **交付物**：落盘文件路径与输出格式。
5. **验收（`ACCEPTANCE`）**：只认四类——可 grep 命中/未命中、可跑命令与期望值、可对比 diff、可复现行为；拒收「正常/应该没问题」。
6. **约束与交互（`CONSTRAINTS` / `INTERACTION`）**：非目标、兼容性与禁止事项；遇歧义、与全局目标冲突或需越出写集时停下报 `QUESTION:` / `CONFLICT:`（内部子代理用 `send_message("parent", ...)`，外部 AgentPort 子代理直接在本轮输出返回），不静默猜。

**执行者回报格式**（写入 brief 以便回查）：变更文件与提交哈希；验证命令与实际输出；未验证项与反证（无则写「无」）；替上级拍板的默认决定与改判条件；阻塞与偏差。跨仓库时只提交本任务文件并分别报各仓提交哈希。

## 3. 观测、回收与双轴审查

- **单通道结算与三阶段观测**：子代理原文只走 settlement notice；`wait_agent` 只回状态（10s–10m）；`job_output` 兼具增量读与 `wait`/`match`（1s–3m，已结算未匹配即返）；子代理 10m 提醒后用 `list_agents({ agent })` 看进展再定是否 `interrupt_agent`（仅 `llm-stream` 冻结 3m 自动取消）。
- **报告是线索不是证据**：子代理结论须回查文件、diff 或验收命令后才算数，引用原文不转述。
- **回收与复用**：同 workspace 后续任务优先 `send_message` 复用已结算子代理；仅真卡死/不可用时 `interrupt_agent` 并记入交付报告。子代理的 `QUESTION:` 先自查消化，剩余合并升级 owner。
- **双轴审查形态**（适用线与合并规则见宪法 `### Review gate`）：同批派两个独立 fresh 会话——契约轴（`reviewer` 核对 spec/验收）与质量轴（`code-quality-reviewer` 核对结构/测试/退化风险）；四态判定 `APPROVED` / `APPROVED_WITH_NOTES` / `CHANGES_REQUIRED` / `BLOCKED`；修复后派 **fresh** 审查者复审，软上限 3 轮；无法双模型或双轴时按宪法如实披露降级。

## 4. Spec、波次与会诊

- **Spec 编写与恢复**：按 [spec.md](spec.md) 维护契约层与上下文快照层；每步先读状态再推进，单个交付物 blocked 时推进其余无依赖项（maximal progress）。
- **波次执行**（≥2 个子 spec）：主工作区干净且在命名分支 → 每波从 HEAD 建独立分支与 worktree → 同批派发 `implementer`（输出 `{status, commit, verification, summary, blocker?}`）与 fresh `reviewer` → 仅合并 `APPROVED` / `APPROVED_WITH_NOTES` 且未越界的节点，合后复验并清理 worktree，再开下一波 → 全部合入后跑集成验证 + 全量 diff 审查。
- **单 spec 实现**：在隔离 worktree 内按基线验证 → TDD/实现 → 自审 diff → 派一个 fresh `reviewer` 内部审查（不自审、不复用旧审查者）→ 产出最终 commit（合入归调用方）。
- **群体智能会诊**：疑难根因、二次失败、review 不收敛或重大权衡时，按 [consult.md](consult.md) 启动专家会诊或广度审议。
