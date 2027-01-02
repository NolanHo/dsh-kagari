# dsh-quality-gate

Composable delivery quality gate suite for DeepSeek Harness presets (`standard`, `ptc`, `kagari`, `kagari-worker-ptc`, custom presets) and Host-global mounting with native **Supermesh Worker** awareness.

## Exports

- `dsh-quality-gate` — mounts all three gates with shared `scope` and `supermeshReportGate` defaults.
- `dsh-quality-gate/dirty-edit` — zero-LLM deterministic post-edit verification guard (`+8.93%` Non-D5, Native + PTC `run_code` + Supermesh `report(ready)` Stage 1).
- `dsh-quality-gate/blind-verifier` — clean-slate adversarial completion auditor (`+10.29%` Clean lift, live worktree + committed branch diff inspection + Supermesh `report(ready)` Stage 2 + `betterPtc` `report` timeout exemption).
- `dsh-quality-gate/exit-guard` — premature-exit guard for running direct subagents + `betterPtc` deadline exemptions (`wait_agent`, `job_output`).
- `dsh-quality-gate/scope` — shared Supermesh role / Mnemon / preset scope filter and live worktree CWD resolver.

## Supermesh Worker Two-Stage Delivery Gate

When `supermeshReportGate: true` (default), both `dirty-edit` and `blind-verifier` intercept the pre-execute hook on `report(state="ready")` **before** Supermesh Manager is notified:

1. **Stage 1 (`dirty-edit`, 0 LLM)**: blocks `report(state="ready")` if workspace edits lack a passing post-edit verification command.
2. **Stage 2 (`blind-verifier`, clean-slate LLM)**: audits actual worktree files and committed branch diffs (`git diff --stat <base>..HEAD`) before allowing `report(state="ready")`, rejecting broken deliverables back into the Worker and skipping duplicate `agent/turn-stopping` audits once verified.

When mounted globally in a Host `cordis.patch.yml`, `scope` defaults to `supermeshRoles: ["worker"]` and `excludePresets: ["chat"]` so Supermesh control-plane sessions (`reception` / `orchestrator` / `manager`) and `dsh-mnemon` background agents are never obstructed.

## Development

```sh
pnpm --filter dsh-quality-gate build
pnpm --filter dsh-quality-gate typecheck
pnpm --filter dsh-quality-gate test
```
