# Watchdog 统一架构：job / subagent / monitor policies

> 状态：2026-11-19 撤销。subagent watchdog 与 progress heartbeat 已删除（回合守卫接替前者，结算 notice 接替后者）；本文只作历史记录，路径不再有效。

Status: core/job/subagent/progress implemented（2026-11-17）；monitor adapter pending

## 决策

统一一个 `kagari-watchdog` 核心，内置三种 policy：

| policy     | 观察对象                               | 默认是否自动创建             |
| ---------- | -------------------------------------- | ---------------------------- |
| `job`      | `ctx.jobs` 后台任务                    | 是，每个 job                 |
| `subagent` | direct child session / parent turn-end | turn-end 自动；progress 可选 |
| `monitor`  | 显式长观察任务                         | 否，显式配置                 |

`job` 和 `subagent` 的最长通知间隔硬上限是 **10 分钟**；超过 10 分钟的观察必须使用
`monitor` policy。`monitor` 不受这个上限约束。

当前实现已收敛到一个 preset row：`kagari-watchdog` 挂载 job、subagent、progress policy；monitor 仍是显式 scheduler adapter 的后续实现。

统一名字：`kagari-watchdog`。

统一模型可见入口：`watchdog` 工具；`job_watchdog` 作为 `policy: "job"` 的快捷形式最终移除。

## 目标

- 一个 tick，一个 notice 交付器，一套 wake budget，一套去重/claim/read 规则。
- policy 只描述“观察什么、何时 arm、何时 due、notice 写什么”。
- job、subagent、monitor 的默认策略可以不同，但生命周期和交付语义一致。
- 不把 scheduler 塞进 watchdog 核心；monitor policy 可以适配 scheduler，但必须显式。

## 非目标

- 不把 job 和 subagent 的业务判定做成同一套阈值。
- 不用一个 policy 自动创建另一个 policy。
- 不默认给每个 subagent 创建 scheduler。
- 不把外部 runtime 的后台任务伪装成 DSH job。

## 核心契约

每个 policy 实现：

```ts
interface WatchdogPolicy {
  readonly kind: "job" | "subagent" | "monitor";
  readonly key: string; // stable policy key
  readonly target: SessionId; // delivery target
  readonly wakeBudget: number;

  arm(): void;
  disarm(): void;
  onEvent(event: WatchdogEvent): void;
  due(now: number): WatchdogNotice | null;
}
```

通用 `WatchdogNotice`：

```ts
interface WatchdogNotice {
  readonly policyKey: string;
  readonly target: SessionId;
  readonly summary: string;
  readonly text: string;
  readonly wake: boolean;
}
```

核心负责：

- 单个 `tickMs` 定时器；
- target idle -> `followup`，busy -> `inject`（不默认 `steer`）；
- `wakeBudget` 计数和降级；
- pending notice 去重、`agent/inbox/claimed` 清理；
- session/agent 不存在时丢弃并记录；
- policy 的持久化/冷启动重建接口。

policy 不直接调用 `followup`/`inject`，只返回 notice。

## Policy 1：job

沿用现有 `job watchdog`：

- 每个 owned job 自动注册；
- `quietMs: 90s`、`durationMs: 10m`、`attentionFloorMs: 10m`；
- `expect.duration` / `expect.quiet` 和 attention floor 一律 cap 在 10m；
- output/keywords/min chars 可选；
- completion 仍由 host `tool-jobs` 负责，policy 只发 stalled/overdue/attention；
- `job_output` 读会重置 activity/attention；
- job settle/removed -> disarm；
- `watchdog({ policy:"job", job_id, ...})` 配置覆盖。

现有 `job_watchdog` 的所有测试迁移到 `job` policy 的测试。

## Policy 2：subagent

包含两个模式，但共用一个 subagent policy：

### `mode: "turn-end"`（默认）

- parent `agent/status` 从 running -> idle；
- 直接 children 中还有 `phase === "running"`；
- 60s grace；
- 同一 parent idle epoch 最多一条聚合 notice；
- notice 要求调用 `subagent_read({ subagent_ids })` 阻塞等待；
- read 后抑制；child settle 后抑制；parent 再次 running 取消；
- 不使用 scheduler。

### `mode: "progress"`

- 长任务进展心跳；
- 由 `kagari-heartbeat` 的 最长 10m 逻辑迁入；
- 只在需要低频进展时启用；
- 与 turn-end 模式共享 target、wake budget、notice 去重。

`subagent` policy key 建议为 `subagent:<parentId>`，turn-end 与 progress 作为同一 policy 的
两个计时/触发面，避免对同一 child 重复发两类 notice。

## Policy 3：monitor

显式长观察策略：

- 不由 job/subagent 自动创建；
- 模型或用户明确要求“每隔 N 分钟检查”时才创建；
- 60s 是最小间隔，5m/10m 是常见间隔；`monitor` 是唯一允许超过 10m 间隔的 policy；
- 实现可以是：
  - 适配 host `schedule` 服务，创建 recurring schedule，目标为 monitor session；
  - policy 只保存 schedule id、job/child/外部目标的引用和停止条件；
- schedule 的 prompt 必须包含终态/目标消失时的删除动作；
- watchdog core 不自己持有 monitor 的周期 timer；周期由 scheduler 负责；
- scheduler 仍不是 job/subagent 的默认机制。

## 统一 notice 交付

所有 policy 共用：

1. target agent 不存在 -> 丢弃；
2. target idle -> `followup`；
3. target running -> `inject`（若 policy 明确需要 steer 才允许）；
4. pending notice 未 claim 前不重复；
5. `wakeBudget` 用完 -> inject；
6. policy `disarm` 时撤销 pending notice。

这样 job、subagent、monitor 的“提醒会不会吵、会不会无限唤醒、会不会重复”只有一套答案。

## 配置形态

```yaml
- id: kagari-watchdog
  name: ./plugins/watchdog/index.js
  config:
    tickMs: 15000
    wakeBudget: 5
    job:
      quietMs: 90000
      durationMs: 600000
      attentionFloorMs: 600000
    subagent:
      turnEndGraceMs: 60000
      turnEndMaxReminders: 1
      progress:
        enabled: true
        firstIntervalMs: 600000
        intervalMs: 600000
        quietMs: 600000
    monitor:
      enabled: true
```

## 当前实现

- core：`packages/kagari/presets/kagari/plugins/watchdog/index.js`
- job policy：`packages/kagari/presets/kagari/plugins/job-watchdog/index.js`，模型入口 `watchdog`
- subagent policy：watchdog 的 subagent 策略（已删除）
- progress policy：progress heartbeat 插件（已删除）
- preset 只保留 `kagari-watchdog` 一行；单独 job-watchdog/heartbeat 行已删除
- monitor policy 尚未实装；它仍由显式 scheduler 承担

## 迁移顺序

1. 把 `kagari-job-watchdog` 的核心 timer/交付抽成 `watchdog` 核心 + `job` policy；
   行为、阈值、测试保持不变。
2. 把当前 job 工具 `job_watchdog` 改成 `watchdog({ policy: "job", ... })`；
   更新 discipline、测试、assembly 期望。
3. 把 subagent turn-end 设计实装为 `subagent` policy 的 turn-end 模式。
4. 把 `kagari-heartbeat` 的 最长 10m progress 迁入 `subagent` policy 的 progress 模式；
   或先保留 heartbeat 作为过渡，明确它是一个独立 watchdog policy。
5. 增加 `monitor` policy 的 scheduler 适配层；不自动创建。
6. 删除 `kagari-job-watchdog` / `kagari-subagent-watchdog` 旧行，不留别名。

## 验收

- 一个 tick 下，job 的 90s stalled 与 subagent 的 60s turn-end 互不干扰。
- 同一 target 的 notice 不重复；pending/claim/read 去重生效。
- wake budget 对所有 policy 一致生效。
- job policy 行为与现有 `job watchdog` 测试完全一致。
- subagent turn-end：parent idle + 60s + running child -> 一条聚合 notice，要求阻塞 read。
- subagent progress：最长 10m 间隔，不与 turn-end 叠加。
- monitor：只有显式创建才产生 scheduler；终态后 schedule 被删除。
- target 释放/不存在：通知丢弃并记录，不无限重试。
- 旧名 `job_notify` / `job_watchdog` / `kagari-notify` 不再出现。
