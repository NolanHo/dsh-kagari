# Shellout control/data plane split

状态：已实现（2026-11-23）；runner 已部署，dsh-web 主机更新待所有者授权重启

## 背景

2026-11-23 的生产事故：7 个 kagari 会话停在 `step/end` 或 `turn/start`，没有下一次
`step/start`。dsh-web 的 HTTP、session/list、模型网关均正常，但所有 `agent/pre-step`
都卡住。现场事实：

- `dsh-web` 到 runner 的 Unix socket 积压约 39 KB 请求；
- runner 正在处理一个 `supRead`，`ssh ... sup read ... 180000`；
- 同一个控制连接上，`supList`、`supClaim`、`supKill` 只能排在长轮询之后；
- `kagari-shell-adopt` 在每个 `agent/pre-step` 都调用 `listRuns()`；
- runner 的 `handle_stream` 对每个请求 `dispatch().await` 后再读下一帧，即单连接串行；
- 每次 `supRead`/`supList` 都通过 `SupService::invoke` 启动新的 `ssh` 进程。

这不是单个超时参数的问题。控制请求和长轮询共享一个串行通道，任何长时间运行的任务都能
阻塞整个执行面；同时每个 step 都把 adoption 查询放进模型请求路径，放大了故障。

## 目标

建立以下不变量：

1. **控制面不被长轮询阻塞。** `supList`、`supStart`、`supClaim`、`supKill` 的最坏延迟
   由自身 deadline 决定，而不是由正在等待输出的 `supRead` 决定。
2. **agent 的 `pre-step` 不依赖 shellout 可用性。** adoption 是后台/一次性工作，不能
   阻止模型 step；shellout 不可用时降级为空 adoption，并在下一次机会重试。
3. **runner 单连接可以并发处理请求。** 一个长时间 `supRead` 不阻塞同连接上的其他请求。
4. **长轮询只存在于数据面。** 客户端通过订阅式 `watchRun` 消费输出；控制调用和输出
   消费使用不同连接。
5. **控制调用都有 deadline。** 挂起的请求返回结构化错误；不允许无限 pending。
6. **stdout/stderr 并行读取。** 同一 poll window 不串行叠加两个等待。
7. **SSH 复用。** 同一目标的多次 `sup` 调用复用 OpenSSH control master，避免每次读都
   重新握手。
8. **可观测。** host service 暴露控制面/数据面的计数、在途请求和超时；日志不打印输出
   内容或凭据。

## 非目标

- 不引入远端常驻 daemon 或新协议版本；继续使用 protocol `2.0` 的 length-prefixed JSON。
- 不改变 `shell` 工具参数、渲染文本、job id、run id、supervisor 文件布局。
- 不改变 `sup` 的五个 verb 或 job 目录格式。
- 不做多 host 调度、rsync、pty 新语义。
- 不在本 spec 内修改上游 DSH。

## 架构

```text
dsh-web / kagari
  shell tool / shell-adopt
        │
        ├── control client ── runner control socket ── supList/supStart/claim/kill
        │                                              (短 RPC，deadline 1-2s)
        │
        └── watch client ──── runner data socket ───── supRead 长轮询
                                                       (订阅式 host API)
                                                        │
                                                        └── ssh (ControlMaster 复用)
                                                              └── sup read
```

### 连接角色

`ShelloutHosts` 持有三条到同一 runner 的连接：

| 连接          | 使用者 | 允许的方法                                                           | 失败行为                        |
| ------------- | ------ | -------------------------------------------------------------------- | ------------------------------- |
| `supClient`   | 控制面 | `supRun`、`supStart`、`supList`、`supClaim`、`supWrite`、`supResize` | deadline 后 reject；重连        |
| `watchClient` | 数据面 | `supRead`                                                            | 单个 watcher 重试，不关闭控制面 |
| `killClient`  | 取消   | `supKill`                                                            | 已有行为，失败时返回 `false`    |

所有连接都发 `hello`；runner 按连接接受多个并发 request。`watchClient` 缺失或断开时，
`readRun` 返回数据面错误；绝不回退到 `supClient`，因此控制面调用永不在 `watchClient` 上发送。

### Host 订阅 API

新增 `ShelloutHosts.watchRun(request, options)`：

```ts
interface WatchRunRequest {
  readonly runId: string;
  readonly streams?: readonly ("stdout" | "stderr")[]; // 默认两条
  readonly offsets?: Partial<Record<"stdout" | "stderr", number>>;
  readonly maxWaitMs?: number;  // 单次数据面等待上限，默认 15s，最大 30s
}

interface RunWatchEvent {
  readonly stream: "stdout" | "stderr";
  readonly nextOffset: number;
  readonly dataBase64: string;
  readonly settled: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
}

watchRun(request, options?): AsyncIterable<RunWatchEvent>
```

- 内部使用 `watchClient` 发 `supRead`；
- stdout/stderr 在同一轮用 `Promise.all` 并行读取；
- 每次事件独立推进 offset；结算事件对两条流各出现一次（若都请求）；
- 调用方 abort 时停止发送；底层请求不会被控制面感知；
- 这是 host 层订阅抽象，wire 仍是 `supRead`；这样协议兼容，同时把长轮询限制在数据面。

### Runner 并发

`handle_stream` 在 `hello` 之后：

- 使用 `JoinSet` 并发处理请求；
- `Arc<Mutex<W>>` 串行化写回帧，避免交错；
- 并发上限 64，超过上限的请求等待 permit；permit 在 task 内持有；
- 连接 EOF 时 abort 所有未完成 task；
- `hello` 始终顺序处理；后续请求使用快照的 `boot_id`/`max_frame_bytes`。

这保证同一条连接上的 `supRead` 不会阻塞 `supList`、`supKill`、`supStart`。

### Adoption

`kagari-shell-adopt` 满足：

- 每个 agent 在第一次 `pre-step` 至多启动一次 adoption；
- `listRuns` 带 `ADOPTION_DEADLINE_MS = 500` 的 deadline；
- 超时/失败不阻塞 step；后台标记失败，下一次 `pre-step` 按 30s backoff 重试；
- 成功后标记 done，不再调用；
- 已 adoption 的 run 继续按现有 job 机制流式读取；
- 测试覆盖：一次调用、超时继续 step、失败重试、第二次 step 不再 list。

### 控制 deadline

`ShelloutClient.request` 增加可选 `deadlineMs`：

- 到点从 pending 删除并 reject `ShelloutRpcError("internal", "request ... timed out")`；
- 不关闭连接（请求可能仍在 runner 内执行）；
- `listRuns`、`claimRun` 使用 `CONTROL_DEADLINE_MS = 2_000`；
- `startOn` 使用 `START_DEADLINE_MS = 30_000`，覆盖首次 helper 安装；
- `runOn` 是阻塞执行，不适用该短 deadline，保留调用者自己的生命周期；
- `killRun`、`writeRun`、`resizeRun` 使用 2s；`readRun` 的 deadline = `maxMs + 30s`。

### SSH 复用

在 runner 的 `ssh_command` 中，当调用方未显式提供 `ControlMaster` 时追加：

```text
-o ControlMaster=auto
-o ControlPersist=60s
-o ControlPath=/tmp/dsh-shellout-%C
```

- `%C` 是 OpenSSH 的连接哈希，按目标区分；
- 不覆盖调用方 `host.ssh` 里的显式控制选项；
- 失败/不支持时 ssh 自身报错，不改变 sup 语义；
- 文档说明 control socket 在 `/tmp`，权限由 ssh 创建。

### 指标

`ShelloutHosts` 维护：

```ts
interface ShelloutHostStats {
  readonly controlRequests: number;
  readonly controlTimeouts: number;
  readonly watchRequests: number;
  readonly watchFailures: number;
  readonly watches: number;
}
```

通过 `hosts.stats()` 暴露（内部/诊断用；不新增模型工具）。日志只记录计数和错误类别，
不记录命令、输出、host secret。

## 任务分解

| #   | 交付                   | 文件                                                                  | 验收                                                                  |
| --- | ---------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| S1  | spec/worklog           | `.specs/shellout-control-data-plane/*`                                | 本文件、worklog 更新                                                  |
| S2  | protocol/host deadline | `packages/shellout/host/src/core/client.ts`、`dsh/host-service.ts`    | 单测：deadline reject、不误删 later replies、old behavior             |
| S3  | watch API              | `packages/shellout/host/src/dsh/host-service.ts`、`tool.ts`           | 单测：并行流、offset、abort、缺失数据面错误；shell job 使用 watch     |
| S4  | runner concurrency     | `packages/shellout/runner-rs/src/server.rs`                           | Rust/L2：长 `supRead` 期间 `supList` < 1s 返回；并发写帧不交错        |
| S5  | adoption               | `packages/kagari/presets/kagari/plugins/shell-adopt/index.js` + tests | 一次 list、超时不阻塞、失败 backoff、已 adoption 不重复               |
| S6  | SSH 复用               | `runner-rs/src/supclient.rs` + docs/tests                             | `ssh_command` 追加 options；fake ssh 仍通过；不重复已有 ControlMaster |
| S7  | parallel reads         | `supclient.rs`、`host/src/dsh/tool.ts`、`host-service.ts`             | 两流在同一 poll 并行；现有 stream 测试通过                            |
| S8  | metrics                | `host-service.ts`、README/docs                                        | `stats()` 计数正确；无敏感数据                                        |
| S9  | docs                   | shellout README/docs、package README、kagari README                   | 连接角色、deadline、watch、SSH 复用、adoption 语义                    |
| S10 | verification           | 全仓                                                                  | `cargo test`、`just check`、`accept-l2`、focused tests                |

## 验收标准

1. **L2 并发**：启动一个等待 5s 输出的 run；在同一 runner 连接上先发 `supRead(maxMs=5000)`，
   再发 `supList`。`supList` 在 1s 内返回；`supRead` 稍后返回。旧实现会等待 5s。
2. **控制 deadline**：mock 一个永不回复的 client；`listRuns` 在 2s 内 reject，后续请求仍可
   完成，pending 不泄漏。
3. **watch**：两条流并行，事件 offset 单调；abort 后停止；watch 连接断开时返回数据面错误，控制面仍可用。
4. **adoption**：连续 3 个 `pre-step` 只调用一次 `listRuns`；`listRuns` 永远 pending 时
   step 在 500ms 内完成；失败后 30s 内不重试，超过后重试。
5. **runner 并发**：`cargo test` 通过；L2 `stream`/`raw-bytes`/`long-kill` 通过。
6. **SSH 复用**：单元测试断言默认追加 `ControlMaster`/`ControlPersist`/`ControlPath`，
   已有显式选项不重复；fake ssh 测试通过。
7. **回归**：`just check` 通过；shellout host/protocol/kagari 测试通过；文档无断链。
8. **生产 smoke（只读，除非 owner 明确授权重启）**：现有 dsh-web 不受代码改动影响；
   若未获授权，不重启、不改 profile、不动 3080。交付说明明确部署步骤和重启要求。

## 风险

- **并发写帧**：必须保证帧原子性；`write_frame` 在锁内完成，测试覆盖交错。
- **并发上限**：64 个长读可能造成 64 个 SSH；SSH 复用和 deadline 降低风险；后续可加按 host 限流。
- **watch 缺失**：数据面错误必须暴露，不能回退到控制连接；控制请求绝不使用 watch 连接。
- **adoption 超时**：超时后可能错过一个 run 的自动 adoption；下一次 backoff 重试，
  `job_output` 仍可通过 controller 手动读取，不影响模型 step。
- **协议兼容**：不修改 method/version；旧 runner 仍可服务新 host，新 host 使用 watchClient
  发既有 `supRead`。runner 并发是服务端行为，向后兼容。
- **生产部署**：runner 是独立二进制；host TypeScript 需重新构建并安装到 profile。未经 owner
  授权不重启 dsh-web；runner 重启会中断当前 `supRead` 客户端，但已 start 的命令在 supervisor
  中继续运行。

## 部署

1. 在 worktree 完成代码和测试，提 PR。
2. `just check`、`cargo test`、`accept-l2` 通过。
3. 构建 `dsh-shellout`/`dsh-kagari` 的 `lib/`，在隔离 profile 验证。
4. 获得 owner 明确授权后：
   - 替换 runner 二进制并重启 `dsh-runner`（`stopasgroup=false`）；
   - 重新构建/安装 host 插件并重启 `dsh-web`。
5. 生产 smoke：`session/list`、一个短 `shell` 后台 job、长 `supRead` 期间 `supList` 延迟、
   7 个 active session 的 `step/start` 恢复。
6. 若失败，恢复旧二进制/旧 profile；命令与备份路径记录在 worklog。
