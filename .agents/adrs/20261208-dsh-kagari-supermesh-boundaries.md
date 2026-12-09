# ADR: boundaries between DeepSeek Harness (0.2.3+), dsh-kagari, and dsh-supermesh

Status: accepted 2026-12-08; amended 2026-12-09 (local compatibility shield + package split).

## Context

`dsh-kagari` now ships a full Harness layer on top of DeepSeek Harness (`0.2.2-rc.5` baseline):
tiered system prompts (`L0`/`L1`/`L2` + Sidecars), KV-Cache-safe JIT situational contexts,
three-tier tool gating (`tool_search`), AST code structure (`code_structure`), POSIX shell
admission, thrash-to-consult adaptive escalation, verification-first turn guards, external
AgentPort subagents, remote execution (`dsh-shellout`), and offline session telemetry.

At the same time, two neighboring layers evolve rapidly around `dsh-kagari`:

1. **Upstream `deepseek-harness` (`0.2.3+`)** — expanding official seams (`ctx.tools.getAll()`,
   worktree tools, session projections, held jobs, client UI extension slots).
2. **`dsh-supermesh`** — an unattended software-factory / multi-repo issue-to-PR orchestration
   layer with its own workspace, project API, and IM dispatch loop.

Without an explicit ownership map, `dsh-kagari` risks three failure modes:
(a) maintaining brittle private imports and DOM `MutationObserver` patches that break on every
DSH minor release, (b) duplicating unattended issue/PR pipeline machinery that belongs in
`dsh-supermesh`, or (c) pushing opinionated workflow discipline into DSH core where it does not
belong.

## Decision

### 1. Three-layer ownership matrix

| Layer                                            | Owns                                                                                                                                                                                                                                                                                                                                                                                                                            | Explicitly does NOT own                                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **DeepSeek Harness (`deepseek-harness` 0.2.3+)** | Agent loop, durable Session log/zstd container, projections, inbox, compaction engine, `ctx.tools` / `ctx.subagents` / `ctx.jobs` / `ctx.schedule` / `ctx.agentTeams` seams, Web/Desktop host & UI extension slots, `ctx.connection.admit()` trust fence                                                                                                                                                                        | Opinionated team hierarchy (`L0`/`L1`/`L2`), model-economics routing policies, review-gate SOPs, unattended repo issue/PR pipelines  |
| **`dsh-kagari` (this repository)**               | Interactive persistent-session Harness preset: `L0`/`L1`/`L2` + Sidecar constitution, JIT situational contexts, `kagari-tool-gate` / `tool_search`, `code_structure`, `kagari-admission`, `kagari-thrash-guard` (adaptive escalation), `kagari-turn-guard` (active-work + verification-first finish gate), `kagari-watchdog`, bundled roles & skills, `dsh-agentport`, `dsh-shellout`, offline telemetry (`pnpm run telemetry`) | Forking DSH agent loop; hardcoding private models/gateways/paths; unattended multi-repo issue/PR intake & auto-merge orchestration   |
| **`dsh-supermesh`**                              | Unattended multi-repo orchestration: issue/PR intake, worktree dispatch, automated pipeline stages, project dashboard API, IM-driven multi-project coordination                                                                                                                                                                                                                                                                 | General interactive workbench ergonomics, per-turn shell admission/thrash/verification guards, reusable AgentPort runtime primitives |

When `dsh-kagari` and `dsh-supermesh` coexist on the same host (or separate profiles):

- Supermesh subordinate roles (`manager`, `supervisor`, `worker`, worktree paths) stay isolated
  from interactive persona overlays and personal memory indexing.
- Any HTTP route mounted by an extension package delegates Host/Origin/auth checks to DSH's
  `ctx.connection.admit()` so `--trusted-host` deployments work uniformly.

### 2. Local DSH compatibility shield (cannot push upstream to `deepseek-harness`)

**2026-12-09 amendment:** `dsh-kagari` cannot push upstream PRs into `deepseek-harness`. Instead of waiting on upstream extension points, every fragile DSH coupling below is treated as an **owned local compatibility adapter** and pinned in `tools/dsh-surface.json` so `DEEPSEEK_HARNESS_DIR=<path> node tools/check-surface.mjs` fails loudly on any DSH upgrade that renames or removes a required package, subpath, YAML row ID, service, event, client DOM `data-*` attribute, internal symbol, or runtime member.

| #   | Local adapter in this repo                                                                                                                                                                                         | Fragility                                                          | Machine gate in `dsh-kagari`                                                                                                                                                | Simplification trigger (if DSH adds natively)                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| U1  | `packages/session/optimize/src/history.ts`, `window.ts`, `frames.ts`, `preindex.ts` import internal source modules from `@deepseek-ai/dsh-api-session-controller` and `@deepseek-ai/dsh-session-persistence-jsonl` | Highest — breaks on any upstream file move or strict `exports` map | `tools/check-surface.mjs` verifies all `subpathImports` exist in `deepseek-harness`                                                                                         | Adopt official exports or retire `dsh-session-optimize` if DSH core matches cold-open latency |
| U2  | `packages/kagari/src/client/external-children.ts` uses `MutationObserver` + DOM click interception for `mode: external` subagents                                                                                  | High — tied to DSH sidebar DOM markup                              | `tools/check-surface.mjs` verifies `domSelectors` (`data-subagent-panel`, `data-conversation-session`) against `deepseek-harness`                                           | Delete observer if DSH natively renders external child status & navigation                    |
| U3  | `packages/kagari/src/client/job-timers.ts` injects elapsed/deadline timers into `DetailsRow` via `MutationObserver`                                                                                                | Medium — tied to `DetailsRow` DOM structure                        | `tools/check-surface.mjs` verifies `domSelectors` (`data-chat-call-id`, `data-disclosure-header`, `data-tool`) + `check-tool-surface.mjs` verifies `wait_agent` client hook | Replace observer if DSH exposes declarative duration/timeout metadata                         |
| U4  | `packages/kagari/src/client/turn-timestamps.ts` & `composer.ts` / `styles.ts` / `chrome-tidy` attach to DSH client DOM hooks                                                                                       | Medium — tied to DSH client `data-*` attributes                    | `tools/check-surface.mjs` verifies all 17 host `domSelectors` (`data-composer-card`, `data-turn-tail`, `data-clock`, `data-phase`, etc.) against `deepseek-harness`         | Drop individual DOM hooks if DSH ships equivalent native UI                                   |
| U5  | `kagari-jobs` (`packages/kagari/src/plugins/jobs/index.ts`) disables `@deepseek-ai/dsh-tool-jobs` to add unified `job_output({ wait, match, tail })` and `maxConsecutiveWakes`                                     | Medium — full tool shadow                                          | `tools/check-surface.mjs` (`rowIds`: `tool-jobs`) + `packages/kagari/tests/tool-output-contract.mjs` (DSH `createSuccessResult` + PTC schema contract)                      | Re-evaluate on each DSH minor upgrade                                                         |
| U6  | `kagari-bash` (`packages/kagari/src/plugins/bash/index.ts`) disables `@deepseek-ai/dsh-tool-bash` to enforce a fixed 60s foreground budget, inline Python/Node, and remote `host`/`tmux`                           | Medium — full tool shadow                                          | `tools/check-surface.mjs` (`rowIds`: `tool-bash`) + `packages/kagari/tests/tool-output-contract.mjs`                                                                        | Re-evaluate on each DSH minor upgrade                                                         |
| U7  | Private DSH/Cordis runtime couplings (`ctx.web.searchProviders`, `ctx.connection.requestRejection`/`admit`, `session.deriveEventMessage`, `compaction.summarize`, `dsh.scope`, `cordis.original`, `cordis.entry`)  | Medium–High — unexported runtime fields/symbols                    | `tools/check-surface.mjs` verifies `privateCouplings` (`symbols`, `runtimeMembers`, `sessionEventTypes`) + `services` (incl. `ctx.get(...)`) against `deepseek-harness`     | Replace with public APIs if DSH exposes them in a future release                              |

### 3. Permanently Kagari-owned capabilities

These mechanisms encode opinionated Harness engineering choices and stay owned by `dsh-kagari`
regardless of DSH `0.2.3+` evolution:

- **Tiered constitution & anti-rot prompt architecture**: `packages/kagari/PROMPT_ARCHITECTURE.md`,
  `packages/kagari/src/plugins/constitution/sections.ts`, `PERSISTENCE_SHA256`, and per-tier
  byte caps (`L0 <= 18 KiB`, `L1 <= 16 KiB`, `L2 <= 11 KiB`).
- **KV-Cache-safe JIT situational contexts**: `packages/kagari/src/plugins/lib/jit-context.ts`
  delivering trigger-only `additionalContexts` (`code_structure` exploration tip, `thrash-guard`
  brakes & escalation hints, `subagent` dual-review pairing nudge) with zero system-prompt
  prefix churn.
- **Safety & reliability guards**: `kagari-admission` (POSIX lexer + `forbidden`/`held` +
  justified `job_bypass`), `kagari-thrash-guard` (adaptive `consult` / upward escalation),
  `kagari-turn-guard` (in-flight children/jobs + one-shot verification-first finish nudge),
  `kagari-worklog-guard`, and `kagari-watchdog` (three-phase non-lethal `llm-wait`/`tool` monitor
  - `llm-stream` freeze cancel).
- **Offline Harness telemetry & eval loop**: `packages/tools/telemetry/` (`dsh-kagari-telemetry`, `pnpm run telemetry`)
  measuring KV-Cache warm hit rates, `tool_search` efficiency, exploration mix, guard rates, and
  unverified-edit finish rates with strict zero-PII aggregation.
- **Standalone extracted capability packages**: `packages/tools/shell-policy` (`dsh-shell-policy`),
  `packages/tools/code-structure` (`dsh-code-structure`), `packages/session/micro-compact`
  (`dsh-session-micro-compact`), and `packages/web/search` (`dsh-web-search/tool`).
- **External runtime & remote execution bridges**: `packages/agentport` and `packages/shellout`.

### 4. `0.2.3` upgrade checklist

When advancing `engines.dsh` past `>=0.2.2-rc.5 <0.2.3`:

1. Run `DEEPSEEK_HARNESS_DIR=<target> node tools/check-surface.mjs` to verify every host package,
   private subpath import (`U1`), YAML row ID, injected/`ctx.get` service, event, client DOM
   `data-*` selector (`U2–U4`), private symbol/runtime member (`U7`), and session event type
   against the target DSH checkout before bumping `engines.dsh`.
2. Verify `packages/session/optimize` private imports (item U1 above); adopt any new official
   exports before bumping the workspace range.
3. Verify `kagari-tool-gate` `ctx.tools.getAll()` path (already dual-compatible with `0.2.2`
   `definitions()` and `0.2.3` `getAll()`) and check newly added upstream core tools for
   deferred-group placement.
4. Re-verify client DOM hooks (items U2–U4) against the `0.2.3` Web bundle and retire any hook
   superseded by native UI support.
5. Run `pnpm run telemetry -- --days 14 --compare <baseline.json>` after rollout to confirm
   KV-Cache warm hit rate, spill rate, and tool error rate do not regress.

## Consequences

- Contributors have a single reference deciding whether a new feature belongs in an upstream
  DSH PR, in `dsh-kagari`, or in `dsh-supermesh`.
- All fragile DSH couplings (U1–U7) are owned as local compatibility adapters guarded by
  `tools/check-surface.mjs` rather than assuming upstream DSH PRs.
- `dsh-kagari` stays focused on high-leverage interactive Harness discipline without absorbing
  unattended software-factory orchestration.
