# dsh-handoff

Unbounded 7-section structured Agent Handoff compaction engine extending `@deepseek-ai/dsh-compaction-basic` (`BasicCompactionEngine`).

Mountable as a drop-in replacement for `@deepseek-ai/dsh-compaction-basic` inside any DSH preset's `compaction` isolation realm (`standard`, `ptc`, `kagari`, `kagari-ptc`, `kagari-worker-ptc`, or custom presets) as well as non-isolated Host profiles.

## Features

- **600K ceiling + 160K verbatim recent working tail**: triggers at `targetCeilingTokens` (`600000`) on 1M-window models (gracefully clamping on 128K/200K models) while retaining up to `160K` of tool-call-balanced recent conversation verbatim (`+4.0%` TB4.1-50 in Wave 16).
- **Warm KV-cache prefix replay**: replays `input.messages` + active tool schemas (`cachePriority: true`) with automatic fallback if a model emits tool calls.
- **Unbounded output**: omits `maxTokens` by default (`unboundedOutput: true`), eliminating thinking-model `MAX_TOKENS` truncation (`0/260` fallbacks).
- **Active Goal preservation**: embeds any active `dsh-better-goal` objective verbatim in Section 1.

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
      config:
        targetCeilingTokens: 600000
        retainRecentTokens: 160000
        cachePriority: true
        unboundedOutput: true
    - id: command-compact
      name: "@deepseek-ai/dsh-command-compact"
    - id: observation-pack
      name: dsh-observation-pack
```

## Development

```sh
pnpm --filter dsh-handoff build
pnpm --filter dsh-handoff typecheck
pnpm --filter dsh-handoff test
```
