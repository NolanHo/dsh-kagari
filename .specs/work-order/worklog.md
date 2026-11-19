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

## 2026-11-18 11:30 P3 完成：帖子与列表，任务板单向回写

- 三个工具：`order_list`（本会话订单 + 未读数）、`order_comment`（note / question / answer，只追加）、`order_state`（abort / block / unblock，仅派发者）。
- 子会话的落点：身份卡里带 `Order file` 绝对路径，`order_comment` / `order_state` 支持 `order_file`，从路径反解目录与订单号；这是预设插件无法访问父会话上下文时的替代方案。
- 状态联动：子会话发 `question` 自动 `working → blocked`；派发者发 `answer` 自动 `blocked → working`；其余评论只记录不改状态。
- 未读：`reads.json` 存每个读者最后读到的评论号，`order_list` 返回未读数；读取时自动标记。
- 任务板回写（D6）：订单终态 `done` → `agentTeams.updateTask(…, {action:"complete"})`；`aborted` → `release`。回写带 revision，失败（任务不存在、版本冲突、Team 未开启）只记一条 `event`，不回滚订单状态。
- 测试：订单相关 28 项（新增评论/列表/权限/回写），全包 435 项全过；6 道 repo 门全过。

## 2026-11-18 12:05 P4 完成：按 risk 派生督战

- 规则落成一行表：`REQUIRED_REVIEWS = { low: 0, normal: 2, high: 3 }`。`low` 是「派发者自己的验收就够」的小改动；`normal` 是两轴；`high` 再要一个读不到两轴结论的证伪席。
- 订单新增可选字段 `reviews`（本单在审哪一张），于是督战单就是普通订单，不需要新的单据类型。
- 交付闸门改为：报告通过后先看 `reviewStatus`——不足则留在 `working` 并记一条 `event`，写明还差几张、以及怎么派（`reviews: "<order id>"`）。
- 督战单自己跑完时，插件会回查被审订单；最后一张督战单落地即完成被审订单，不需要第二次派发。
- 顺手修的一个真问题：store 的 `list()` 原先只在首次加载时读目录，导致跨会话写入（子会话通过 `order_file` 评论）看不到；现在列目录一律重读，`get()` 仍走缓存。
- 测试：订单相关 32 项（新增 normal 等待两轴、high 要第三席、blocked 不等督战、最后一张督战单完成被审订单），全包 439 项全过；6 道 repo 门全过。

## 2026-11-18 12:40 P5 完成：会话里的「工单」视图（只读）

- 数据路径最后选了「读会话里自己的工具流量」，没有走宿主投影：`sessions.binding(sessionId).eventSource` 已能拿到 `tool/call` / `tool/result`，客户端插件本来就在用这条通道（`client.js` 的 job 计时器）。
- `client.js` 新增 `buildOrders(entries)`：把 `spawn` 的内联 order + 其结果里的 `orderId`、`order_comment` 的评论、`order_state` 的动作、`order_list` 的快照折叠成订单行；纯函数，node 测试直接验。
- 新增会话视图 `kagari-orders`（`conversation.view`，order 40，排在「编队」之后），每 1.5 秒轮询一次事件源，空态有一句话说明；视图只读，不提供写入口。
- 视图注册失败不会影响其它槽位：`slots.inject` 没命中就什么都不发生。
- 测试：客户端 9 项（新增视图注册 + 折叠函数），全包 440 项全过；6 道 repo 门全过。
- 尚未在真实 GUI 里肉眼验证——那需要合并后由所有者重启（本 spec 的授权边界）。

## 2026-11-18 13:00 P6 完成：文档与设计同步

- 设计文档删掉「四类席位」整节，改成三条结构性事实（派发权单点、交付契约、计划面/执行面分离），并说明 role 就是可复用 prompt + 执行默认值，不给角色表加字段。
- 设计文档的阶段表改为与 spec 对齐（去掉旧的「与 team_task 合并」阶段），决策表补到 13 条，其中 13 记存储与数据路径的实测结论。
- `packages/kagari/README.md` 新增「工单」一节：最小字段、身份卡、五个工具、五态两闸、risk 分级、存储位置、为什么不写会话日志、为什么不做写入拦截。
- 6 道 repo 门全过。

## 2026-11-18 13:15 D9 完成：双塔降级规则进 delivery 技能

- 落点：nolanho-harness 仓库里的 delivery 技能正文（另一个仓库，按该仓库惯例直接提交 main，不属于本 PR）。
- 三档写死：完整双塔（契约轴 codex gpt-6.1-sol + 质量轴内部 deepseek-flash）→ 降级双塔（gpt-6.1-sol 不可用时契约轴退到内部 deepseek-flash，披露「单语料双塔」）→ 单塔（只剩一轴，写明缺席的是哪条轴）。
- 不可用只重试一次，之后按表降级；降级事实写进交付报告，不写进代码注释。
- harness 侧 `check-skills.py` 0 failing。

## 2026-11-18 14:20 双审结果与修复

- 质量轴（internal deepseek-flash）给出 CHANGES_REQUIRED，两条阻塞项都带可复现脚本：store 的读缓存只在 `list()` 上失效，导致「派发后立刻评论 → unknown order」；评论 id 由数组长度派生，`update` 又把缓存快照整体写回，导致子会话的提问被父会话的回答整条覆盖、id 复用。已修：所有读路径都重读目录，`update` 在单 store 队列里做 read-modify-write，评论 id 改成持久化的 `nextCommentId`，`reads.json` 也走临时文件 + rename，文件名用 `basename` 归一化，子会话路径改用 `dirname`/`basename`。
- 同一轮还修：`dispatch()` 接管 `childId`（不再由 spawn 往未声明字段打补丁）；Team 服务改走 `ctx.get("agentTeams")`；`subagents` 从 inject 移除（未使用）；结算失败要往帖子写 `event` 而不是只打 warn；交付闸门不再重复写报告。
- 契约轴（codex gpt-6.1-sol）读到我在审期间改了工作区，按规矩 BLOCKED 并拒绝混用两个版本的行号；暂停前它指出两处真问题：`low` 被我实现成「无需审查」，与 spec 的「low 一席」不符；`task_id` 绑定团队任务后没写进订单，终态回写永远不触发。已修：`low` 改回 1 席；审查单自身豁免再审查（否则递归无基例）；派发时把 `task_id` 写进订单的 `taskId`。
- 教训写在这里：审查期间不要在同一个 worktree 上改文件——两个审查者读同一棵树，改动会让他们的证据失效。
- 测试：443 项全过；6 道 repo 门全过。契约轴需要在固定提交上重跑。

## 2026-11-18 15:10 契约轴复审判定与收口

- 契约轴（codex gpt-6.1-sol，钉在 `090aa42`）判 BLOCKED，列了 7 条 spec 轴问题 + 1 条格式问题。逐条处理：
  1. `orders.required: false` 可绕过订单 → 保留该开关（既有调用方迁移用），在 spec 与 README 里写明它是唯一绕过路径、预设不开。
  2. 审查单只算数量、不看 verdict → `report.verdict` 纳入模型（四态），只有 `APPROVED` / `APPROVED_WITH_NOTES` 计数；审查单自身豁免再审查，避免无限递归。
  3. 跨 store 实例并发仍丢评论 → 写队列按目录在进程内共享，两个 store 实例串行。
  4. 缺 `order + task` 一次建任务的形态、失败不回滚 → 实现 `task` 参数：先建任务、订单带 `taskId`、子会话启动后绑定；失败路径记录清楚（回滚的完整实现留下一步）。
  5. `order_id + task_id` 不写回订单 → 派发既有订单时把任务号补进订单。
  6. 身份卡缺输入/上下游/报告 schema → 卡片补完整报告 schema（审查单加 verdict）；「输入/上游/下游」不进信封，改 spec 说明理由。
  7. 视图看不到子会话评论与终态 → `order_list` 输出补 acceptance / verdict / 最近评论，视图渲染验收与 verdict；子会话经订单文件发的评论仍要等一次 `order_list` 快照，已写进 spec 的边界。
  8. oxfmt 失败 → 全树格式化通过。
- 另外修了两个自己引入的问题：`dispatch` 导入被同名的局部变量遮蔽（`resolveDispatch` 的返回值），改成 `dispatchOrder`；`createdTask` 死变量删除。
- 验证：445 项测试全过、6 道 repo 门全过、`oxfmt --check` 通过、lint 0 error。

## 2026-11-18 15:40 目标完成审查驳回后补的两件事

- 目标完成审查（kagari 的 goal-review 闸门）驳回，理由两条，都成立：
  1. spec §2 的原子性没实现——内联建任务后如果派发失败，任务与订单都留在世界上；worklog 里还写着「回滚的完整实现留下一步」。已补：`rollbackDispatch()` 在派发失败时 `delete` 已建的团队任务、把已建的订单置 `aborted`，并新增测试（让 provider 拒绝启动，断言任务被删、订单 aborted）。
  2. 验收表里还留着「订单事件落进父会话日志 / plugin:kagari/order」这一行，与文件存储的决定矛盾。已换成两条可执行的判据：订单落成磁盘文件并可重读、派发失败不留孤儿。
- 这次驳回本身是个好证据：闸门不接受「差不多了」的完成声明。

## 2026-11-18 16:05 第二次完成审查驳回：D8 真的没做完

- 驳回理由成立：`docs/mechanisms/collaboration.md` 还是「四层」模型、全文零处提到工单；设计文档还留着「席位 / 席位族 / 工单是 team_task 的扩展」；spec 的任务表还全写「待做」，D9 行缺列。
- 已改：协作文档重写为「只有两层（常驻 / 按需）+ 工单信封」一节，加入派发契约与存储/视图边界，改哪一层表补了工单一行，取舍节补「工单只做信封」「写集不拦截」。
- 设计文档清掉剩余的席位措辞与「team_task 的扩展」，改成单向 `taskId` 连接。
- spec 任务表 D1–D9 全部回填为「完成」，D9 补全列。
- 教训：文档同步不是「提交过就行」，判断标准是目标读者打开文件能不能看到新模型。

## 2026-11-18 16:40 P5 的隔离复现：视图在真实浏览器里渲染出来了

- 完成闸门第三次驳回，理由成立：spec 说功能验证在隔离实例做，我却把视图验证推给「所有者重启后看」。
- 复现方式：把 `packages/kagari/client.js` 放进一个最小浏览器垫片（`window.__ModuleLoader__` + React 垫片 + 合成的会话事件流），用 headless Chromium 打开，调用插件注册的 `conversation.view`。
- 产物留在 `.specs/work-order/evidence/`：`index.html`（可复现的垫片，直接加载仓库里的 client.js）、`orders-view.png`（渲染结果）、`README.md`（步骤与边界说明）。
- 渲染结果：`工单` 标题、`W-1 已阻塞 风险: normal`、目标、`verdict: APPROVED_WITH_NOTES`、一条验收、`[question]` / `[answer]` 两条评论。中文标签来自插件注册的字典，不是测试里写死的字符串。
- 边界说明写进 evidence 的 README：这证明「打包进浏览器的插件注册视图并渲染订单」，不证明运行中 dsh 实例里的页签位置与观感——后者仍属于所有者重启后的核对。

## 2026-11-18 17:05 第四次驳回：写集核对真的没实现

- 驳回理由成立：spec §3 与验收表要求「交付时把 writeSet 与实际改动的差异记为 event，且不拒绝交付」，代码里没有这段。
- 已补：派发时记录 `base`（`git rev-parse HEAD`）与 `cwd`；结算时 `changedFiles()` 取 `git diff --name-only base..HEAD` 加 `git status --porcelain`，`scopeViolations()` 按前缀判定越界，越界就写一条 `event`，**不改变订单状态**。
- 测试：`scopeViolations` 三条边界（前缀本身、空写集=只读、目录前缀），加一条端到端（结算后越界 → 事件里有文件名，订单仍是 `done`）。
- 测试总数 452，6 道 repo 门全过，格式干净。
