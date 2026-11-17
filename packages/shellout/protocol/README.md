# dsh-shellout-protocol

Wire protocol shared by the `dsh-shellout` host plugin and the runner service. It contains types,
framing, and version negotiation; it has no harness dependency.

See [`../docs/spec.md`](../docs/spec.md) for the request/response and settlement rules.

```sh
pnpm --filter dsh-shellout-protocol build
```
