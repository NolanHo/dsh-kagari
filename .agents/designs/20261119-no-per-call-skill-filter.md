# 子会话没有 per-call 的 skill / tool 收敛

状态：已实施；2026-11-19。起因是核对 `spawn({ skills })` 是否真的生效。

## 事实

宿主的子会话启动请求没有「按次收敛技能或工具」这个字段。`SubagentStartRequest`
的字段是 `cwd` / `agentPreset` / `label` / `prompt` / `parent` / `signal` /
`agentOptions` / `outputSchema` / `maxDepth`（见宿主 subagent 服务的类型定义），
其中没有 `skillFilter`，也没有 `toolFilter`。

- 全宿主仓 `grep -rn skillFilter` → **0 命中**：没有任何读取方。
- `toolFilter` 只出现在另一条路：子会话的 **composition**（`child-agent.ts:163` 声明、
  `:218` 施加 `childCtx.tools.restrict(...)`，`descriptor.ts` 还会持久化），而 composition
  来自 preset 恢复规则，不是启动请求。
- AgentPort 的 `skills?: string[]` 是它自己的**静态** harness 配置（`packages/agentport/src/config.ts`），
  不是 per-call。

因此 kagari 侧的两个开关都是假的：

1. `spawn({ skills })`：拼成 `skillFilter` 后又经 `packages/kagari/presets/kagari/plugins/lib/subagents.js` 的
   `CAPABILITY_KEYS` 过滤——provider 没声明该能力就直接丢弃，所以连请求都没到宿主。
2. role 的 `skillFilter`：同样只往那条路走；随包的 `lark` 角色声明了 27 条 `allow`，
   实际拿到的是全集。

## 决定

两个开关一起删除，不留「静默接受但不起作用」的形态：

- `subagent` 工具不再有 `skills` 参数；描述改成「只有 `images` 是 per-call，且只对外部子会话；
  子会话的工具与技能面来自 preset，不能在这里收敛」。
- role 不再接受 `skillFilter`；配置里出现该字段时**装载即报错**，给出原因，避免旧配置以为
  自己还在收敛。
- `packages/kagari/presets/kagari/plugins/lib/subagents.js` 的 `CAPABILITY_KEYS` 去掉 `skillFilter` 一项。

## 如果将来要真正的收敛

两条路，都要先动宿主：

1. **启动请求加字段**：`SubagentStartRequest` 增可选 `toolFilter` / `skillFilter`，
   在 `child-agent.ts` 里与 composition 的 filter 合并后一起施加。改动小，且能同时成全
   「只读 scout 是机械保证的」。
2. **每个 role 一个 child preset**：用 `agentPreset` 选一个声明了 `toolFilter` 的组成。
   重，但不需要改宿主，代价是 role 与 preset 两份配置要同步。

在宿主支持其中任一之前，role 的能力边界只能靠 prompt——这也是 `constitution` / `discipline`
里那些「你是只读的」句子的真实强度。
