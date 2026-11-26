# worklog

## 2026-11-26

1. 建 worktree `constitution-persistence`（base `3fa72a4`），读宪法正文、锚点表、字节预算，以及两次前例（`records-policy-home`、`gate-home-in-constitution`）。
2. 初版：`## Persistence and budget` 885 字节，锚点 6 条，上限 20480 → 21504。`node --test …/constitution.test.mjs` 9/9；worktree 内 `pnpm install` 后跑完整序列（peers / lint / fmt / test 345 项 / build / 7 门 repo gates / typecheck）全绿。`surface` 的 sibling harness 检查因 worktree 旁边没有 `deepseek-harness` 而按记录跳过。
3. 首轮双轴评审（`agentport:codex` / `gpt-6.1-sol`，两座互不可见）：请求轴 pass-with-findings（2 should-fix），变更轴 fail（2 blocking、5 should-fix、1 nit）。
4. 按合并结论改稿：写出「失败是允许的」；把停问写成 `Stop … and ask`；岔路口收窄到「无法自行裁定 + 不可逆 + 范围/契约 + 只有 owner 能拍」；给「完成」加证据与宿主边界；删掉会诊阶梯复述；锚点扩到 11 条。正文 21243 字节，余量 261。
5. 记录：spec 增「评审与处置」表；包 README 宪法层增「字节预算移动规则」（包级事实归包 README，`.agents/README.md` 的约定）。
