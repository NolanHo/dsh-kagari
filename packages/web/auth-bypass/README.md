# dsh-web-auth-bypass

Relaxes the upstream browser-token fence for a deployment whose fronting proxy
already authenticates every request. The Host/Origin fence still runs first;
this plugin only turns an authentication rejection (401) into the existing
owner browser peer.

## Usage

The package is a single cordis plugin row, not a bundle. Mount it in a profile
patch:

```yaml
- insert:
    - id: web-auth-bypass
      name: "dsh-web-auth-bypass"
```

It injects `connection` and registers no model-facing tools or services.

## Boundary

Use it only when the listener is bound to loopback and a reverse proxy enforces
authentication (for example Caddy Basic Auth). Without that perimeter the
bypass removes the only request authentication DSH has.
