# dsh-shellout-runner

JavaScript runner service for the shellout protocol. It owns process groups, output collection, and
execution state; the Rust binary in `../runner-rs` speaks the same protocol and is the preferred
production execution plane.

The runner process is external to the harness. See [`../docs/execution-plane.md`](../docs/execution-plane.md)
and [`../docs/rust-runner.md`](../docs/rust-runner.md).

```sh
pnpm --filter dsh-shellout-runner build
```
