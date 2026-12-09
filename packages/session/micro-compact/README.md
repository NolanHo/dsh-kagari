# dsh-session-micro-compact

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
