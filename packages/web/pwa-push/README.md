# dsh-pwa-push

给 DSH Web 加 **Web Push**：把「助手跑完一轮」变成手机上的一条系统通知，应用在后台或已关闭时也能收到。

装到安卓桌面上的 DSH 只是一个 PWA 壳——它的后台通知必须走 Web Push（service worker + Push API + 服务端推送）。本插件补齐这条链路：主机侧发 VAPID 公钥、收订阅、在回合结束时推到 FCM；浏览器侧注册 worker、按用户手势订阅，并把订阅报回主机。

## 它做什么

- **订阅面**：`GET <apiPrefix>/vapid` 给出 VAPID 公钥；`POST <apiPrefix>/subscriptions` 收 `PushSubscription`；`DELETE` 退订；`GET` 列出现有端点数量。
- **worker**：在源站根路径（默认 `/sw.js`）提供 service worker，作用域覆盖整个 shell；`push` 事件渲染系统通知，`notificationclick` 优先聚焦已开的窗口，没有窗口才 `openWindow`。
- **触发**：订阅 `session/event`，`turn/end` 且原因在 `notifyOn` 里（默认 `completed` / `blocked` / `error`）就推一条；文案带事件原因与会话目录名。
- **自愈**：推送服务回 404/410（端点失效，或 VAPID 换过密钥）时自动把该订阅从注册表删掉；其余失败只记日志，不动注册表。
- **设置行**：设置 → General 里一行「后台通知」+ 开/关按钮；开启时请求权限、订阅、上报，关闭时退订并删除。

它**不写 session**：只读 append 事件流，副作用只有自己的状态文件。

## 前置条件（缺一个都收不到）

1. **HTTPS 安全上下文**：手机必须用 `https://` 打开本站（或 `http://127.0.0.1` / `localhost`）。局域网 `http://192.168.x.x:3080` 不是安全上下文——service worker 注册不了，subscribe 也起不来。
2. **两端都能到 FCM**：手机侧有外网（通知经 Google 推送服务投递），主机侧能出网到 `fcm.googleapis.com`（实测可达即可，本机 `curl -X POST https://fcm.googleapis.com/fcm/send/x` 返回 400 就说明通）。
3. **浏览器支持**：安卓 Chrome（有 GMS 的机型按 WebAPK 安装）；桌面 Chrome/Firefox 同样可用，只是 Linux 无通知守护进程时看不见弹窗。

## 安装

```sh
# 1) 在 KAGARI 根构建（lib/ 由 workspace 构建，不随仓库提交）
cd /root/code/dsh-kagari && pnpm --filter dsh-pwa-push build

# 2) 挂到 web profile（写入依赖 + bundles 行；重启 dsh 生效）
dsh plugin --profile web add link:/root/code/dsh-kagari/packages/web/pwa-push
```

重启后：手机上用 **HTTPS 地址** 打开 DSH → 设置 → General → 「后台通知」→ 开启通知 → 允许权限。

## 配置

写在 profile 的 `cordis.patch.yml` 的 `pwa-push` 行下（全部可选，默认见下）：

```yaml
- id: pwa-push
  name: "dsh-pwa-push"
  config:
    subject: "mailto:you@example.com" # VAPID sub，推送服务要求的联系人
    notifyOn: [completed, blocked] # 可选：completed / blocked / error / max-tokens
    includeSubagents: false # 子会话回合结束是否也推
    ttlSeconds: 3600 # 未投递消息在推送服务留多久
    urgency: high # very-low / low / normal / high
    maxSubscriptions: 20 # 注册表上限，超出淘汰最旧
    stateDir: <DSH_HOME>/pwa-push # 密钥与订阅文件所在目录（0700）
    apiPrefix: /plugins/dsh-pwa-push/api
    workerPath: /sw.js # 源站根路径，worker 默认作用域为 /
```

**`stateDir` 必须持久**：`vapid.json` 里的密钥对是这条链路所有订阅的身份。删掉它等于换身份——旧端点会被推送服务拒绝，插件会把它们逐个清掉，用户需要重新开启一次。

## 它是怎么工作的

| 半边    | 位置                   | 职责                                                                       |
| ------- | ---------------------- | -------------------------------------------------------------------------- |
| host    | `src/index.ts`         | 路由、VAPID 身份、订阅注册表、`turn/end` 触发与投递                        |
| host    | `src/routes.ts`        | 三条路由；每条先过 `connection.requestRejection`（与 /api 网关同一道栅栏） |
| host    | `src/store.ts`         | `subscriptions.json` / `vapid.json`，0600、原子写（temp + rename）         |
| host    | `src/push.ts`          | `web-push` 封装的加密、VAPID 签名与 404/410 语义                           |
| browser | `src/client/index.tsx` | 注册 worker、注册设置行、绑定 locale                                       |
| browser | `src/client/state.ts`  | 订阅状态机与 enable/disable 两个手势                                       |
| worker  | `src/sw.js`            | `push` → `showNotification`；`notificationclick` → 聚焦或开窗              |

安全面：订阅端点等同设备凭据（能注册就等于能收这台部署的通知），所以路由走连接服务的既有栅栏（Host/Origin + 信任主机列表 + `sec-fetch-site`），而不是自己再写一份；VAPID 私钥只落在 `stateDir` 的 0600 文件里。

## 验证

```sh
cd /root/code/dsh-kagari
pnpm --filter dsh-pwa-push test              # 28 个用例：文案映射、注册表、路由栅栏、worker 行为
cd packages/web/pwa-push
bash scripts/verify-instance.sh 3121         # 起隔离实例（独立 DSH_HOME / 会话根 / 端口）
SEED_WORKSPACE=/tmp/pwa-verify-ws bash scripts/verify-instance.sh 3121   # 同上，并预置一个工作区
dbus-run-session -- node scripts/verify-push.mjs                         # 注入设置行 → 真实回合 → 通知
```

`verify-push.mjs` 断言两件事，各用一段真实链路：

1. **主机发送**：设置行的「开启通知」手势在主机侧生成一条真实 FCM 订阅；界面里跑一个真实回合；注册表出现 `lastSentAt`——它只在推送服务回 2xx 后写入。
2. **worker 渲染**：页面先离开源站（应用聚焦时 worker 按设计保持安静），再往真实 worker 投递一条推送（CDP `ServiceWorker.deliverPushMessage`），然后读回浏览器自己的通知列表，断言标题与 `tag` 与主机文案一致。

第 2 段必须带**会话总线**（`dbus-run-session`）：Linux 上没有 `org.freedesktop.Notifications` 的宿主时，Chrome 会把 `showNotification` 走成空操作，`getNotifications()` 恒为空——这不是代码问题，是宿主缺守护进程。

隔离实例与生产完全分开：独立 `DSH_HOME`、独立会话存储根、独立端口，脚本启动前会检查生产会话根只被生产进程持有；停它用 `tmux kill-session -t pwa-push-verify-3121`，临时根目录 `/tmp/pwa-push-verify-3121` 可整体删除。

两段判定合起来覆盖了这条链路的每一环：订阅真实、主机发送被推送服务接受、worker 在真实浏览器里渲染出通知。**唯独「安卓锁屏上真的亮起来」只能在手机上确认**——那是设备侧最后一步，本机的任何替身都证明不了。

## 已知边界

- 通知里只有原因与目录名，不含回复正文——推送内容会经过 Google 的推送服务，正文不进这条通道。
- 同一会话的后一条推送用 `tag` 覆盖前一条，安卓通知栏不会堆积。
- 用户在应用内正看着时（窗口聚焦且可见）worker 不弹通知，避免和页面重复。
- `aborted` 永不推送（用户自己取消的回合）。
