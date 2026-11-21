# Execution-plane architecture diagram

Purpose: the rendered form of the ASCII sketch at the top of
`packages/shellout/docs/execution-plane.md`, for the 2026-11-20 execution-plane redesign
(controller service + per-command supervisor).

Source: `candidate.json` in this directory. `packages/shellout/docs/execution-plane.html` is
generated from it and committed as a documentation artifact; the ASCII sketch remains the
content source of truth.

Regenerate (archify skill CLI; `--quality showcase` runs validation, delivery, artifact checks
and a browser check):

```sh
node /root/.dsh/skills/archify/bin/archify.mjs finalize architecture \
  .archify/architecture-execution-plane-20261121-2140/candidate.json \
  packages/shellout/docs/execution-plane.html \
  --quality showcase --repo-root . \
  --out-dir .archify/architecture-execution-plane-20261121-2140/receipts --json
```

Every component maps to code that exists: the controller
(`runner-rs/src/{main,server,supclient,reconcile}.rs`), the supervisor (`runner-rs/src/sup/**`,
`sup_main.rs`), rendering (`render.rs`), the tmux carrier (`tmux.rs`), and the plugin
(`packages/shellout/host/src/dsh/`). Receipts under `receipts/` are generated and
are not part of the review surface.
