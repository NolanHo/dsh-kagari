# dsh-kagari

**Kagari** is a multi-agent scheduling preset, cross-harness subagent bridge, and extension suite for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).

[中文文档](README.md)

## Highlights

- **Multi-agent scheduling preset (`dsh-kagari`)**: Orchestrate concurrent child sessions from a single lead session via `subagent`, `wait_agent`, `send_message`, `list_agents`, and `interrupt_agent`, with 9 built-in engineering roles (`researcher`, `scout`, `tdd-tester`, `implementer`, `reviewer`, `consult`, `code-quality-reviewer`, `roundtable`, `coordinator`), tool gating, three-stage stalled watchdog, background job supervision, and turn-preview timestamps.
- **Cross-harness delegation (`dsh-agentport`)**: Expose external agent runtimes (Codex, OMP, etc.) as native `ctx.subagents` providers so one lead session can dispatch native and external children side by side.
- **Out-of-process execution plane (`dsh-shellout`)**: Includes a Rust supervisor (`packages/shellout/runner-rs`) to run long-lived or remote-host commands outside the DSH host event loop with resumable streaming reads.
- **Session & Web extensions**: Windowed cold history and SQLite index (`dsh-session-optimize`), conversation recall view (`dsh-session-recall`), layered memory (`dsh-kagari-memory`), multi-channel search (`dsh-web-search`), inbox (`dsh-hub`), PWA Web Push (`dsh-pwa-push`), and UI polish plugins.

## Requirements

- **Node.js**: `^22.19.0 || >=24.0.0`
- **pnpm**: `11.x`
- **DeepSeek Harness**: `>=0.2.2-rc.5 <0.2.3`
- **Rust** (optional): required only when building `packages/shellout/runner-rs`

## Quick Start

Build all TypeScript packages into their local `lib/` directories before linking them into a DSH profile:

```sh
pnpm install
pnpm build

# Link the KAGARI umbrella bundle (already bundles dsh-agentport + core/workspace/community deps)
dsh plugin --profile <profile> add 'link:<repo>/packages/kagari'
```

`dsh-kagari` already bundles `dsh-agentport` (mounted before `kagari` via `packages/kagari/patches/agentport.cordis.patch.yml`) together with all core, workspace, and community dependencies. Do **not** also run `dsh plugin add 'link:<repo>/packages/agentport'` alongside `packages/kagari` (that inserts a duplicate `- id: agentport` row); only link `packages/agentport` standalone when you are not installing `dsh-kagari`.

Opt-in capability packages such as `packages/shellout/host` (`dsh-shellout`) and `packages/session/optimize` (`dsh-session-optimize`) are not `dsh.bundle`s — install them into your profile and activate them via `cordis.patch.yml` (see [`docs/getting-started.md`](docs/getting-started.md), which also covers headless row disabling and `KAGARI_MEMORY_ENDPOINT`). To provision the pre-installed Python/Node scientific runtime, run `node packages/kagari/scripts/setup-runtime.mjs --verify` (`packages/kagari/scripts/setup-runtime.sh` remains as a thin POSIX wrapper).

Select `kagari` as the default preset in your profile's `cordis.patch.yml`:

```yaml
- id: agent-preset-registry
  name: "@deepseek-ai/dsh-agent-preset-registry"
  config:
    default: kagari
    selectedDefault: kagari

- id: kagari
  config:
    spawn:
      defaultProvider: deepseek-official
      defaultModel: deepseek-chat
      defaultReasoningEffort: high
```

Rebuild with `pnpm build` before restarting DSH whenever package sources change.

## Packages

| Family                   | Directory                                              | Package(s)                                                                                      |
| :----------------------- | :----------------------------------------------------- | :---------------------------------------------------------------------------------------------- |
| KAGARI bundle            | [`packages/kagari`](packages/kagari/README.md)         | `dsh-kagari`                                                                                    |
| Execution quality suite  | `packages/harness/*`                                   | `dsh-observation-pack`, `dsh-handoff`, `dsh-quality-gate`, `dsh-kagari-skills`                  |
| Layered memory           | [`packages/memory`](packages/memory/README.md)         | `dsh-kagari-memory`                                                                             |
| External subagent bridge | [`packages/agentport`](packages/agentport/README.md)   | `dsh-agentport`                                                                                 |
| Search backends          | [`packages/web/search`](packages/web/search/README.md) | `dsh-web-search`                                                                                |
| Inbox                    | [`packages/hub/host`](packages/hub/host/README.md)     | `dsh-hub`                                                                                       |
| Session tools            | `packages/session/*`                                   | `dsh-session-optimize`, `dsh-session-snooze`, `dsh-session-recall`, `dsh-session-micro-compact` |
| Shared tools & telemetry | `packages/tools/*`                                     | `dsh-shell-policy`, `dsh-code-structure`, `dsh-kagari-telemetry`                                |
| Web UI                   | `packages/web/*`                                       | `dsh-web-personal`, `dsh-chrome-tidy`, `dsh-pwa-push`                                           |
| Execution plane          | [`packages/shellout`](packages/shellout/README.md)     | `dsh-shellout`, `dsh-shellout-protocol`                                                         |

## Development & Verification

```sh
pnpm install
pnpm build
pnpm test
pnpm typecheck
pnpm lint
pnpm fmt:check
pnpm check:repo
```

See [`CONTRIBUTING.md`](CONTRIBUTING.md), [`SECURITY.md`](SECURITY.md), [`docs/getting-started.md`](docs/getting-started.md), [`docs/architecture.md`](docs/architecture.md), and [`AGENTS.md`](AGENTS.md) for contributor guidelines, security reporting, and architecture documentation.

## License

Licensed under **Apache-2.0**. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
