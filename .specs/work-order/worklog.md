# 工单系统 · 工作记录

只追加。每条以 `YYYY-MM-DD HH:MM` 开头，一条一个决策 / 事实 / 洞察 / 产物。

## 2026-11-18 21:40 开工：worktree 与 spec 就位

- 分支 `work-order`，从 `main@2cc5bd8` 建独立 worktree（位于仓库根目录下的 agents worktrees 区，目录名即分支名）。
- spec 原本是 main 工作区里的未跟踪文件，复制进 worktree 后作为本分支第一个提交的内容；PR 里能看到契约本身。
- 硬约束来自所有者：独立 worktree、整期一个 PR、不自行合并、不推 main、不重启生产；合并与重启由所有者执行。

## 2026-11-18 10:20 spike 结论：预设插件写不了 `plugin:` 记录，订单改为自有存储

- 事实一：`appendPluginRecord` 在宿主的 `@deepseek-ai/dsh-session`（宿主 session 包 index.ts 第 498 行，内部走 `#appendRecord`，记录带 `ignorable: true`）。
- 事实二：kagari 仓库解析不到它——仓库根 `node_modules/@deepseek-ai` 只有 `cordis` 与 `dsh-attachment`，预设插件也没有声明宿主依赖。
- 事实三：宿主注释明确写「Only production source under `packages/experimental/` may call this function」，且 `verify-plugin-record-callers` 会拦其它调用方。
- 结论：原设计「订单是父会话日志里的 `plugin:kagari/order` 事件」不可行。改为 kagari 自有存储：`$DSH_HOME/kagari/orders/<sessionId>/<orderId>.json`，一单一个文件、原子写、按会话隔离。
- 代价与后续：Web 视图读不到文件，P5 前需在「读会话里的订单工具调用」与「一次小规模宿主改动」之间用 spike 选一条；P1–P4 不受影响。
- 已同步改 spec 的 §1，并新增这一段「spike 结论」的说明。

## 2026-11-18 10:32 D1 完成：订单模型与存储

- `packages/kagari/presets/kagari/plugins/orders/lib/order.js`：校验（goal / acceptance 每条带可执行 verify / writeSet 可为空表示只读 / risk 必填）、五态状态机（open / working / blocked / done / aborted）、只追加评论、报告校验（complete 必须有 verification）、身份卡渲染、一行摘要。
- `packages/kagari/presets/kagari/plugins/orders/lib/store.js`：一单一文件、temp + rename 原子写、按 session 隔离、内存缓存、损坏文件跳过不致命。
- 测试 `packages/kagari/tests/orders.test.mjs` 14 项全过。

## 2026-11-18 10:40 D2 完成：spawn 接受订单、拒裸派发、注入身份卡

- 新参数 `order`（内联）与 `order_id`（已有），二者互斥；`prompt` 从必填转为条件必填（无 prompt 时用订单 goal）。
- 派发前校验订单；无订单且 `orders.required !== false` 时报错并给出最小模板。
- 身份卡作为第一个 text block 放在子会话 prompt 之前，内容含订单号、revision、角色与模型、目标、逐条验收、可写前缀、taskId、上报口、未读、报告 schema。
- 子会话创建成功后订单才转 `working`——派发失败订单仍是 `open`，调用方可以改完再派。
- 测试策略：既有 415 项行为测试与业务无关，故在 `packages/kagari/tests/spawn.test.mjs` 与 `packages/kagari/tests/scheduler.e2e.test.mjs` 的 harness 里显式 `orders: { required: false }`；闸门本身新增 6 项测试（裸派发被拒、内联建单 + 身份卡、按 id 派发、未知/已派发订单被拒、非法订单在创建子会话前被拒、order 与 order_id 互斥）。
- `packages/kagari` 测试 421 项全过；`node tools/check-repo.mjs` 6 道门全过（先在 worktree 跑 `pnpm install` 与 `pnpm build`，否则 docs 门会因缺 `lib/` 报错）。

## 2026-11-18 11:05 P2 完成：交付闸门

- 新增 `packages/kagari/presets/kagari/plugins/orders/lib/gate.js`：从子会话收尾文本里提取报告（先扫 fenced block，再扫文本里最后一个带 `status` 的平衡 JSON 对象），校验后落库并推进状态。
- 新增 `packages/kagari/presets/kagari/plugins/orders/index.js`：订阅 `subagent/end`，用 `parentSessionId` + `id` 找到对应订单（订单在派发成功时记录了 `childId`），把收尾文本交给闸门。
- 判定：无报告 → 留在 `working` 并记一条 `event`；报告不合法 → 同样留 `working` 并记录原因；`complete` 且有 verification → `done`；`blocked` → 记录报告但不结束订单，等指挥决定。
- 这一层的取向是「不拦孩子，只决定订单能不能自称完成」——孩子已经跑完了，改变的是记账。
- 已在预设里注册 `kagari-orders` 行（在 `kagari-read` 之前），并同步 `tools/assembly-expect.json` 的行顺序。
- 测试：订单相关 22 项（新增 8 项交付闸门与插件接线），全包 429 项全过；6 道 repo 门全过。
