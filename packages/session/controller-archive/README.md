# dsh-session-controller-archive

Keeps archived Sessions out of the two Session API endpoints that return rows:
`session/list` and `session/search`.

## Why

The workspace registry keeps an explicit archive set (`archivedSessionIds`) and the
client already renders those rows as archived, but the list endpoint builds a summary
and ships a row for **every** stored Session. On a corpus of 9,699 Sessions that is
7.27 MB and ~1.5 s per page load, 304 of those rows archived and unwanted.

## How

The stock controller is mounted by the application bundle and its endpoints are
discovered from class-level markers, so this plugin **wraps the live instance**: it waits
for `sessionController`, replaces its `list` and `search` with wrappers that drop rows in
`workspaceRegistry.archivedSessionIds`, and restores the originals on dispose. Nothing
else changes — reads, writes, follow, projections and every other endpoint run the
upstream code, and archived Sessions stay openable by id.

A subclass was tried first and rejected: a bare `@deepseek-ai/*` specifier resolves from
this package's own path (where the app's packages do not exist), and mounting the
subclass from the plugin made `ctx.get('sessionController')` unavailable at dispatch time.

## Wiring

```yaml
- insert:
    - id: session-controller-archive
      name: "dsh-session-controller-archive"
```

No config; the archive set is read from the registry on every call, so archiving and
unarchiving take effect immediately.

## Measured (isolated instance, corpus copy, 9,707 Sessions, 304 archived)

|                     | list items | payload | latency |
| ------------------- | ---------: | ------: | ------: |
| without the wrapper |      9,707 | 7.28 MB |  1.41 s |
| with the wrapper    |  **9,403** | 6.68 MB |  1.57 s |
| 6 more archived     |      9,397 | 6.61 MB |  1.49 s |

The last two rows are the honest part: filtering 304 of 9,707 saves 0.6 MB and no
measurable time. The win scales with how much is archived; the cost that remains is the
upstream per-Session summary construction and the multi-megabyte payload.
