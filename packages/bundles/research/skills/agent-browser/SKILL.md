---
name: agent-browser
description: Browser automation with the `agent-browser` CLI. Use when you need page snapshots, ref-based clicks/fills, screenshots, PDFs, request inspection, or recorded browser demos.
metadata:
---

# Agent Browser

Use the `agent-browser` CLI for browser automation when you want a terminal-driven workflow with ref-based page interaction.

## Install

If the CLI is missing on the host, install it first:

```bash
npm install -g agent-browser
agent-browser install
```

If the browser dependencies are also missing:

```bash
agent-browser install --with-deps
```

## Core workflow

1. Open a page: `agent-browser open <url>`
2. Snapshot interactive elements: `agent-browser snapshot -i`
3. Interact with refs from the snapshot, such as `@e1`
4. Re-run `snapshot -i` after navigation or major DOM changes

## Common commands

### Navigation

```bash
agent-browser open <url>
agent-browser back
agent-browser forward
agent-browser reload
agent-browser close
```

### Snapshot

```bash
agent-browser snapshot
agent-browser snapshot -i
agent-browser snapshot -c
agent-browser snapshot -d 3
agent-browser snapshot -s "#main"
```

### Interaction

```bash
agent-browser click @e1
agent-browser dblclick @e1
agent-browser fill @e2 "text"
agent-browser type @e2 "text"
agent-browser press Enter
agent-browser hover @e1
agent-browser check @e1
agent-browser uncheck @e1
agent-browser select @e1 "value"
agent-browser scroll down 500
agent-browser scrollintoview @e1
agent-browser drag @e1 @e2
agent-browser upload @e1 file.pdf
```

### Information

```bash
agent-browser get text @e1
agent-browser get html @e1
agent-browser get value @e1
agent-browser get attr @e1 href
agent-browser get title
agent-browser get url
agent-browser get count ".item"
agent-browser get box @e1
```

### Screenshots, PDFs, recording

```bash
agent-browser screenshot
agent-browser screenshot path.png
agent-browser screenshot --full
agent-browser pdf output.pdf
agent-browser record start ./demo.webm
agent-browser record stop
```

### Waiting and debugging

```bash
agent-browser wait @e1
agent-browser wait 2000
agent-browser wait --text "Success"
agent-browser wait --url "/dashboard"
agent-browser wait --load networkidle
agent-browser console
agent-browser errors
agent-browser highlight @e1
agent-browser trace start
agent-browser trace stop trace.zip
```

## Example

```bash
agent-browser open https://example.com/form
agent-browser snapshot -i
agent-browser fill @e1 "user@example.com"
agent-browser fill @e2 "password123"
agent-browser click @e3
agent-browser wait --load networkidle
agent-browser snapshot -i
```

## Notes

- Prefer `fill` over `type` for form fields when existing text should be cleared.
- Refs are stable only for the current page load.
- Use `--json` if you need machine-readable output.
- Use `--headed` when debugging visually.

## References

- Skill source: `https://clawhub.ai/TheSethRose/agent-browser`
- Wrapper repo: `https://github.com/TheSethRose/Agent-Browser-CLI`
- Upstream CLI: `https://github.com/vercel-labs/agent-browser`
