# 会话召回：投影、视图与只读召回工具（2026-11-24）

状态：已落地；`packages/session/recall`（包名 `dsh-session-recall`）。本文记录决定与证据，
使用与限制写在包的 README 里，这里不重复。

## 要解决的问题

回顾类任务（「上次那个连接池泄漏怎么修的」）此前只能人工翻会话日志：本机实测单会话原始
JSONL 有 15–300MB，可回看文本（人类消息 + 助手正文 + 交付物）只占 2.4%–9.5%，而工具输出
文本与之同量级。此前没有模型可用的会话历史工具，投影规则又锁在浏览器里，只有人能看、
只覆盖单会话、没有调用记录。

做法：把「什么算可回看内容」做成一份共享投影（`packages/session/recall/src/shared/projection.ts`），
宿主侧加一条只读召回管道与模型工具 `session_recall`（`packages/session/recall/src/host/recall.ts`），
浏览器侧的「分析」标签页改为同一份投影的阅读面。

## 决定

| #   | 决定                                                                        | 理由                                                 |
| --- | --------------------------------------------------------------------------- | ---------------------------------------------------- |
| D1  | 直接写投影召回工具，跳过「先启用上游 session-search 包观察一周」            | 「值不值得」由工具自己的调用记录回答                 |
| D2  | 不设 `cwd` 授权门，检索范围是工具参数                                       | 本机单用户部署；记为债务，见下                       |
| D3  | 先留在本仓库，不上收 DSH 官方、不发布 npm（npm 上 `dsh-recall` 是别人的包） | 验证优先                                             |
| D4  | 保留「分析」标签页，降级为投影的预览面                                      | 不新增界面，人类侧继续有「无工具噪音」的阅读面       |
| D5  | 语料 = `user/message` + `assistant/message` 且 `surface = current`          | 查询期过滤就够，不建第二张索引（现有事件索引是超集） |
| D6  | 人类入口 = 分析标签页内一个关键字输入                                       | 结果 → 定位 → 「看原文」切到对话页签                 |
| D8  | 人类检索只覆盖当前会话已载入部分（owner 2026-11-24 确认）                   | 跨会话界面检索需要宿主 RPC，记为债务                 |

## 两条硬性质

1. **只返回可核验的片段。** 检索返回前对每条候选做一次展开校验，只保留「该轮投影里确实有
   这个 seq」的片段。`type` 过滤挡不住注入上下文（它同样是 `current` 的 `user/message`），
   投影会丢掉它，所以命中必须被展开证伪或证实；被挡掉的计入 `unprojectable` 并让
   `truncated` 为真。
2. **返回的每条都能在展开里找到。** `surface` 必须由 provider 明确报告为 `current`；
   展开用 `assistantPerTurn: 'all'` 保留该轮全部助手记录（视图只留最后一条，那是阅读口径）。

## 验证

- 包内：`pnpm --filter dsh-session-recall test` 74 项通过（另 2 项真实日志套件默认跳过），
  `pnpm --filter dsh-session-recall typecheck` 通过。
- 仓库闸门：`pnpm lint`、`pnpm fmt:check`、`node tools/check-repo.mjs`（7 项）、`pnpm typecheck` 通过；
  `tools/dsh-surface.json` 记录了本包对 `@deepseek-ai/dsh-client-ui-conversation` 的依赖。
- 真实日志：`packages/session/recall/tests/live-pipeline.spec.ts` 在三份真实会话日志上跑完整管道
  （命中 1 条、`truncated=false`、`unprojectable=0`、锚点可展开复现、输出在 8KB 预算内）。
- 端到端（isolated instance，2026-11-24 跑通）：`packages/kagari/tests/e2e/cases7.mjs` 的
  `session-recall` 用例在独立 home/端口上开两个会话，第二个会话让模型调用 `session_recall` 找回第一个
  会话里的种子短语，再打开「分析」标签页。断言读的是持久会话日志里的 `tool/call` / `tool/result`，
  不读模型的自我描述。首轮结果 `1/1 cases passed`，六项全绿：种子短语落盘、工具被调用、结果含短语、
  结果含 `seq` 锚点、分析页签存在、视图渲染成功（`[data-recall-view]`）。
  **这个用例抓到了一个真实缺陷**：展开请求 `before: 160 / after: 60` 超过引擎的
  `readWindowMax`（默认 50 条，`before + after + 1`），`readEvent` 直接抛错，于是每条命中都在
  「核验」阶段被丢弃 —— 工具答「0 hit(s) · 3 match(es) outside the projected transcript」。
  修法：窗口收到 35/14，并在被更小的上限拒绝时重试 10/5；补了回归测试。

## 明确不做

- 不建第二张 FTS 索引（现有事件索引是超集，语料靠查询期谓词 + 投影校验得到）。
- 不改会话持久化格式，不写会话，不写 worklog。
- 不做跨会话的人类界面检索（需要宿主 RPC）。
- 不做向量/语义检索。

## 审查与修正（2026-11-24，双塔）

两席独立审查（`agentport:codex` / `gpt-6.1-sol`，同一模型，按单模型孪生记）在合并后发现了
一组真实缺陷，已全部修正：

1. **片段可能不是投影里的话**：宿主索引会把助手消息里的 tool-call 名称与参数也编入文本，而投影只保留
   正文；核验只查 `seq` 存在，于是可能返回正文里没有的工具参数。现在片段**从投影记录重建**，并要求
   查询命中该记录的可展示文本，否则丢弃。
2. **结构化问答在展开里是空白**：`ask_user_question` 的答复放在 `record.qa`、`text` 为空，展开与客户端
   搜索都只读 `text`。新增共享 `recordText(record)`，三处共用。
3. **读取失败被当成"没有说过"**：核验时所有非取消异常都算"不在投影里"，工具于是回答
   "Nothing … contains those words"。现在区分**投影拒绝**与**读取失败**，后者计入 `failed` 并输出
   "incomplete answer, retry"；只有确实查完且无命中才说没有匹配。
4. **展开可能返回相邻轮**：`locateTurn` 原来有"取锚点之前最近的轮"的回退，工具会对锚点之外的事件
   返回错误的轮。改为**只认精确锚点**，否则 `RECALL_TURN_NOT_FOUND`。
5. **8KB 裁剪可能裁掉锚点记录**：现在先为锚点记录分配预算，再按顺序填其余记录，被省略的用
   `omitted seq …` 明示。
6. **重试掩盖真实错误 / 取消后未静止**：只在窗口上限被拒时重试（10/5），并且 `allSettled` 等全部读取
   结束后才传播取消。
7. **客户端订阅不重绑**：binding 晚到时原来永久 no-op；现在有限轮询重绑（250ms，最长 2 分钟）。
8. **文档漂移**：README 的 160/60 窗口、host 空桩、兼容范围已按实现改写。

e2e 用例同时被改写：两次 `prompt()` 不保证新会话，改为强制并断言**两个不同 session**，并要求命中行
带有**种子会话 id**与 `seq` 锚点；UI 检查改为断言真实记录数且无错误面。

## 债务

- **无授权**：工具按 `scope` 参数可读任意已索引会话。给别人安装之前必须补回 `cwd` 等价授权。
- **跨会话人类检索缺席**：要一条宿主 RPC（typert Remote 或官方 `sessionController.search` 入参扩展）。
- **冷索引**：provider 是 `openAt: first-search`，本机内容索引当前为空，第一次检索要付一次全量冷建
  （每个会话日志一次冷读），冷索引下工具会在 30s 预算内失败。
- **超长轮次**：展开只读锚点前后各 35/14 条原始事件（引擎上限 50），锚点一定在，整轮可能不完整。
- **环境可观测性**：片段被核验阶段丢弃时会打印 `console.warn('[dsh-session-recall] fragment …')`，
  失败的形态（读窗口越界、锚点不在投影里）不再伪装成「没有命中」。

## 相关位置

- 包与使用说明：`packages/session/recall/README.md`
- 投影：`packages/session/recall/src/shared/projection.ts`
- 召回管道与工具：`packages/session/recall/src/host/recall.ts`、`packages/session/recall/src/host/tool.ts`
- 视图与搜索：`packages/session/recall/src/client/RecallView.tsx`
- 端到端用例：`packages/kagari/tests/e2e/cases7.mjs`
- 仓库布局：`docs/repo-layout.md`
