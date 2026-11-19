# 后端领域细则

API 和业务逻辑变更必须验证契约，测试实际的请求/响应，而不只是函数签名。

## 强制规则

- 检查错误路径是否消失或撒谎
- 错误路径必产可观测信号（结构化日志 + trace，长 payload 截断须可检测），覆盖 LLM tool-call 静默失败（tool 抛错被吞、参数缺失不报错）
- 检查并发、重试、超时、幂等性和清理缺口
- 检查 UI、API、job、schema 或工具边界上的契约破裂
- 验证无效状态转换和边界情况

## 改代码前

1. 捕获变更面当前契约作 baseline（请求负载、响应形状、状态码、错误体）；优先更便宜来源（既有契约测试、spec、OpenAPI），不足时再打 live 请求/响应
2. 既有失败或异常行为先留证据（trace、日志、复现脚本），不在改完代码后才补 baseline
3. 改 API 契约前确认调用方依赖的形状，记下向后兼容边界

## Mock 与真实 provider 对齐

- mock/fixture 必契约-backed：以改代码前 #1 的 baseline 契约为唯一来源，不凭记忆编造响应形状
- 定期对真实 provider 跑 CDC（Consumer-Driven Contracts，Fowler 提出；Microsoft 微服务测试指南同模式），防止 mock 漂移成事实契约——mock 与真实不一致时先定事实源再修，不静默对齐 mock

## 架构检查

- 传输逻辑（序列化、路由、认证）与领域逻辑分离；认证在传输边界强制，不渗入领域逻辑
- 领域状态不藏在通用工具里
- 公共/存储/传输模型在兼容性义务不同时分离

## Schema 迁移安全

数据 schema 变更（DB 表结构、API 序列化形状、持久化格式）走 expand-contract，不做破坏性一步到位：

- 先 expand（加列/加字段、新旧接口并存），部署稳定后再 contract（删旧列/旧接口）
- 每步独立可部署且可回滚；不可逆操作（删列、改列类型、丢数据）单列为独立步骤，回滚路径写明
- 不在同一变更里 expand + contract；contract 在确认无旧消费者后执行
- 迁移脚本与 schema 定义纳入 manifest/lockfile 可复现范围

部署级回滚和 rollout 验证见 `infrastructure.md`。
