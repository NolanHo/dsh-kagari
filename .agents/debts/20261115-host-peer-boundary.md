# Debt: host-provided peers are invisible to profile pnpm

Status: accepted 2026-11-15.

The DSH host mounts `@deepseek-ai/dsh-*` services from the application bundle,
while a profile is a separate pnpm project. pnpm therefore reports missing host
peers for plugins linked into the profile even though the runtime provides
them. The web profile records `peerDependencyRules.ignoreMissing:
'@deepseek-ai/*'` in its `pnpm-workspace.yaml`; this is a declaration of the
host boundary, not an assertion that the peers are optional.

Retirement condition: DSH ships a profile install that exposes the host package
set to pnpm peer resolution, or the profile stops using independent linked
packages. At that point remove the ignore rule and require clean
`pnpm peers check`.

Production `dsh-web` must not be restarted solely to evaluate this debt.
