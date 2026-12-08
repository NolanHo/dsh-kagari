## Summary

- What changed and why?

## Affected Packages

- [ ] `dsh-kagari`
- [ ] `dsh-agentport`
- [ ] `dsh-shellout` / `dsh-shellout-protocol`
- [ ] `dsh-kagari-memory`
- [ ] `dsh-hub`
- [ ] `dsh-session-*`
- [ ] `dsh-web-*` / `dsh-chrome-tidy` / `dsh-pwa-push`
- [ ] Tooling / Docs / CI

## Verification

- [ ] `pnpm run fmt:check && pnpm run lint`
- [ ] `pnpm run build && pnpm run typecheck`
- [ ] `pnpm run test`
- [ ] `pnpm run check:repo` (all 8 gates)
- [ ] Rust checks (`cargo fmt --check` & `cargo test`), if `packages/shellout/runner-rs` changed

## Checklist

- [ ] Updated affected package `README.md` / docs if public behavior or config changed
- [ ] No generated `lib/` files, personal paths, or private domains/tokens included
