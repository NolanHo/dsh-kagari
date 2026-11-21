# dsh-shellout-protocol

Wire protocol shared by the `dsh-shellout` host plugin and the runner service. It contains types,
framing, and version negotiation; it has no harness dependency.

The frame format and envelope live here and in [`../docs/spec.md`](../docs/spec.md); the
request/response methods the plane currently serves, the settlement rules, and the failure
phases live in [`../docs/execution-plane.md`](../docs/execution-plane.md).

```sh
pnpm --filter dsh-shellout-protocol build
```
