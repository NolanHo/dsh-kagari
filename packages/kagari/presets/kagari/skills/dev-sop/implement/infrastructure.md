# 基础设施领域细则

基础设施变更必须在目标环境中验证，不得仅凭本地测试声称部署有效。

## 强制规则

- 检查回滚路径和监控
- 可复用模块与 live 环境状态分离
- 不把 live 环境状态泄露进可复用模块代码
- 可复现性总则见宪法。IaC 按用途分：声明式（Terraform / compose / k8s yaml）用于有状态资源供给——状态必须可声明可复现；命令式（Ansible）OK 用于过程编排和 bootstrap 这类无长期状态的步骤
- 尊重既有 IaC 结构：匹配既有模块划分、文件组织和 provider 约定，既有结构能用时不引入新布局
- 版本 pin：容器镜像用 digest 不用 tag，包管理用 frozen lockfile，禁止 `latest` tag——tag 漂移让部署不可复现
- 部署失败追根因，不靠重试通过（重量级迭代禁盲重跑、根因流程见 `../verify/evidence.md`）

## 部署验证

- 本地测试通过 ≠ 部署有效
- 检查 rollout 和恢复面
- 检查环境差异（staging vs production）

## 模块边界

- 区分可复用 infra 模块和 live 环境配置——两者是不同的可逆 commit，不打包到一个变更单元
- 可复用模块应有独立的测试表面
- provider 组装规则见 `architecture.md`（组合根）
- 哪个 controller 或 capability 包应该拥有这个变更

## CI 检查

- 失败绑定到模块边界，不只是 generic task name
- 检查 CI 配置变更是否影响其他 job
- 验证 secret 和环境变量的正确性

## 证据

证据规范和优先级见 `../verify/evidence.md`。基础设施层默认证据：

- 部署日志（rollout 各阶段）
- 回滚验证（回到操作前状态可观察）
- 监控指标（部署前后对比）
- 环境差异记录（staging vs production）
