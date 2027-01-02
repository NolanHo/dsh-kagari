# dsh-session-micro-compact

> **Superseded by [`dsh-observation-pack`](../../harness/observation-pack/README.md)**: ablation data (`docs/HARNESS_DESIGN.md`, Waves 2–13) showed immediate pruning hurts Non-D5 (`-10.00%`) and KV-cache reuse (`-10.6pp`), whereas delayed `dsh-observation-pack` lifts Non-D5 by `+8.93%` at `96.4%` KV-cache reuse. Kept for backwards compatibility.

DSH Cordis plugin providing a semantic `toolResultPruner` that protects recent working steps/turns and recent errors, collapses older tool outputs by tool semantics while preserving output-spill recovery paths, and optionally triggers cache-cold micro-compaction on `agent/pre-step`.

## Cordis Plugin Contract

- `name`: `"kagari-micro-compact"`
- `inject`: `["tokenMeter"]`
- Service provided: `toolResultPruner`
- Zero workspace or runtime dependencies.

## Development

```sh
pnpm --filter dsh-session-micro-compact build
pnpm --filter dsh-session-micro-compact typecheck
pnpm --filter dsh-session-micro-compact test
```
