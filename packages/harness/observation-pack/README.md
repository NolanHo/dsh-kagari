# dsh-observation-pack

KV-cache-safe delayed content-addressed tool output archiver (`24 KiB / 6` steps default) and `O_NOFOLLOW` `obs_recall` tool for DeepSeek Harness.

Replaces `@deepseek-ai/dsh-compaction-tool-result-pruner` and `dsh-session-micro-compact` inside any preset's `compaction` isolation realm (`standard`, `ptc`, `kagari`, `kagari-ptc`, `kagari-worker-ptc`, or custom presets).

## Why

Empirical ablation (`docs/HARNESS_DESIGN.md`, Waves 2–13): immediate pruning (`dsh-session-micro-compact`) dropped Non-D5 by `-10.00%` (`p=0.0033`) and KV-cache hit rate by `-10.6pp`, whereas delayed `observation_pack(24 KiB, 6)` lifted Non-D5 by `+8.93%` (`p=0.0141`) while keeping KV-cache at `96.4%`.

## Usage in any preset

```yaml
- id: compaction
  name: cordis:group
  group: true
  isolate:
    compaction: true
    toolResultPruner: true
  config:
    - id: handoff
      name: dsh-handoff
    - id: command-compact
      name: "@deepseek-ai/dsh-command-compact"
    - id: observation-pack
      name: dsh-observation-pack
      config:
        enabled: true
        thresholdBytes: 24576
        fullSends: 6
```

## Development

```sh
pnpm --filter dsh-observation-pack build
pnpm --filter dsh-observation-pack typecheck
pnpm --filter dsh-observation-pack test
```
