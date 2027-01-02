# dsh-kagari-skills

Portable engineering SOP skills provider (`dev-sop`, `git-workflow`, `code-search`, `delivery`, `remote-ops`, `search-sop`, `skill-search`) mountable on any DeepSeek Harness preset (`standard`, `ptc`, `kagari`, `kagari-worker-ptc`, or custom presets).

## Usage in any preset

```yaml
- id: kagari-skills
  name: dsh-kagari-skills
  config:
    # Optional: restrict to a subset for minimal Worker presets
    include:
      - dev-sop
      - git-workflow
      - code-search
      - search-sop
```

## Development

```sh
pnpm --filter dsh-kagari-skills build
pnpm --filter dsh-kagari-skills typecheck
pnpm --filter dsh-kagari-skills test
```
