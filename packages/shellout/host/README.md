# dsh-shellout

Host plugin for the out-of-process shell execution plane. It implements the harness `ctx.shell`
seam over a Unix socket, registers the per-call remote `shell` tool when hosts are configured; `shell` requires a host and never runs local commands, and
falls back to the in-process executor when the runner does not answer within `connectRetryMs`.

The plugin also publishes `shelloutHosts`, one shared host-binding service used by the `shell` tool
and by runtime tools (`python`/`node`) that accept a `host`. The service owns one connection per
host, the runner-vs-ssh path decision, direct execution, and single-script upload. It does not
mirror directories and does not depend on rsync.

The package is part of the `dsh-kagari` workspace. The runner process is external; see
[`../README.md`](../README.md), [`../docs/execution-plane.md`](../docs/execution-plane.md), and
[`../docs/rust-runner.md`](../docs/rust-runner.md).

```sh
pnpm --filter dsh-shellout build
```

The plugin row is inserted by the deployment profile, not by a kagari bundle. Configuration fields
(`socketPath`, `runnerPath`, `hosts`, `fallback`, timeouts) are documented in
[`../examples/host-profile.cordis.patch.yml`](../examples/host-profile.cordis.patch.yml) and the
package source.
