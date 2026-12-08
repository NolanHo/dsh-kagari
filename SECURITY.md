# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch targeting the currently supported DeepSeek Harness baseline (`>=0.2.2-rc.5 <0.2.3`).

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub Issues or Pull Requests.

Instead, report them privately via [GitHub Security Advisories](https://github.com/NolanHo/dsh-kagari/security/advisories/new). Include:

- Affected package and file path (for example `packages/shellout`, `packages/agentport`, `packages/hub/host`, or `packages/kagari`)
- Minimal reproduction steps or proof of concept
- Impact assessment and any suggested mitigation

## Security Boundaries in Scope

- **Host HTTP routes** (`dsh-hub`, `dsh-pwa-push`, `dsh-kagari`): Host/Origin trust fence, owner authentication, URL scheme validation (`http:`/`https:` only), and local file permissions (`0600` for secrets/subscriptions).
- **Execution plane (`dsh-shellout`)**: Unix socket permissions, remote SSH host argument quoting, and bounded output stream memory.
- **External harness bridge (`dsh-agentport`)**: Child process lifecycle isolation, credential non-leakage in error/stderr metadata, and registry persistence safety.
- **Tool gating & prompt boundaries (`dsh-kagari`)**: Tool availability gating, preset isolation, and prompt-injection/worklog guards.
