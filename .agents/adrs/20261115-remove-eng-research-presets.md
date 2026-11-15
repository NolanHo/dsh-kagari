# ADR: retire the eng and research presets

Status: accepted 2026-11-15.

## Context

`dsh-preset-research` was a 349-line clone of the standard preset; only its
persona, skills, and a few subagent rows differed. `dsh-preset-eng` was also a
large composition whose value no longer justified a separately maintained full
preset. Historical sessions used both, so removing the bundles without a data
migration would strand existing sessions.

## Decision

- Migrate every session whose header or selected preset is `eng` or `research`
  to `standard`, preserving the original compressed log in a hardlink backup.
- Remove both bundles from the workspace and the production profile.
- Do not keep a compatibility preset: the session corpus is migrated instead.
- Keep `dsh-agentport` and `dsh-kagari` unchanged.

## Consequences

- The repository now has one preset bundle and one capability package.
- The standard preset owns these sessions; their historical tool/persona
  context is history, not a future composition.
- A header `agentPreset` is a creation fact; the last
  `agent-preset/selected` event is the effective preset. The one session whose
  header still says `eng` had already selected `kagari`, so it needed no
  migration. Active sessions are never rewritten while they hold their lock.
- Production must restart under owner authorization before the profile removal
  takes effect for new sessions.
