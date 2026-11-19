# dsh-session-optimize

External Session-path plugins that keep the JSONL logs authoritative while removing work from
the list and cold-history paths. One package, three independently mounted entries; nothing in
the DSH repository changes and no controller private state is read.

```yaml
- id: session-persistence-jsonl
  disabled: true
- insert:
    - id: session-persistence-index
      name: "dsh-session-optimize/persistence"
      config:
        root: $DSH_HOME/sessions-jsonl
        indexPath: $DSH_HOME/session-index.sqlite
        corpusRoot: $DSH_HOME/sessions-jsonl
    - id: session-query-sqlite
      name: "dsh-session-optimize/query"
      config:
        path: $DSH_HOME/session-query.sqlite
        openAt: first-search
        includeSubagents: false
    - id: session-history-fast
      name: "dsh-session-optimize/history"
      config:
        cacheRoot: $DSH_HOME/storages/session_projcache/sessions
        activation: on-prompt
```

## `./persistence` — derived listing index

Answers `sessionPersistence.list()` from a **derived, incrementally refreshed index** over the
JSONL corpus instead of re-reading every Session on each listing. Per Session it stores the
snapshot `list()` returned and the artifact identity (`size`, `mtime`):

- unchanged ⇒ the cached snapshot is returned as-is;
- changed or new ⇒ that one Session is re-read through the upstream backend (`stat`);
- vanished ⇒ its row is dropped;
- unreadable at this identity ⇒ the row is dropped once and the Session is not retried until
  its file changes.

The index is derived and rebuildable: delete `indexPath` and the next listing rebuilds it.
Reads, writes, search, and traces stay upstream's. `listCatalog()` answers the query provider
through SQL (`origin` filtering happens in the database), so a steady listing does not
materialize every header in JavaScript.

## `./query` — public listing filter

`SqliteSessionQueryEngine` subclass that narrows the public `listSessions` result:

- `includeSubagents: false` drops `origin: "subagent"` rows (the workspace tree hides them and
  the parent's `subagentCatalog` projection carries their identities);
- `hideArchived` optionally drops the workspace registry's archived ids.

The inherited `load()` path still resolves a child by id through the corpus, so direct links
and unarchiving keep working. Search visibility uses the same `listSessions` set.

## `./history` — windowed cold reads

Replaces the live controller's public `follow`, `page`, and `projections` methods and delegates
to the saved originals whenever a gate cannot prove an answer. The window reader:

- reads only the Zstandard frames needed for the requested page;
- restores projections from `<cacheRoot>/<session-id>.json` with the public
  `sessionProjections.restore` face, folding only the suffix after the checkpoint floor;
- when a registered unit has no usable checkpoint row (for example a plugin added after that
  Session was last checkpointed), serves the durable cache block at its own `asOfSeq` instead
  of refolding the whole log; the client lets later frames supersede that watermark;
- applies the core's own `paginate` rule to the decoded suffix;
- reuses a derived `frames` table in the same index database: a cold Session's first read
  builds frame spans in the background, and later opens read only the needed byte ranges
  (including older pages); a changed artifact invalidates the spans;
- bails on non-current/`seeded` Sessions, torn tails, a page cut below the decoded window, or
  an artifact that changes during the read; a missing checkpoint only disables the exact fold,
  not the page;
- bounds one read to 20,000 decoded events and 64 MiB of decoded plaintext (`maxWindowEvents`,
  `maxWindowBytes`); a window above either bound falls back instead of growing RSS.

`activation: on-prompt` leaves Agent attachment to the first prompt; `eager` schedules the
same background `resolveAgent` the core performs, after the snapshot is yielded.
`indexPath` should name the same database as `./persistence`; the frame-span build runs once
per unchanged artifact (1.7 s for the 64 MiB sample) after the first whole-log page.

Attached Sessions are served from their in-memory log tail instead of the whole-log
observation. Two opening bounds keep the first frame small: `maxAssistantStreamRecords`
(2,000) omits a long in-progress assistant stream, and `maxOpeningBytes` trims the oldest
complete turn/message boundary until the serialized records fit (512 KiB in this deployment);
`openingMaxMessages` caps the initial page. Older pages keep the caller's budget.

Measured on this deployment's corpus (9,797 Sessions, largest 64 MiB / 71,699 events):

| path                 |                 before |                           windowed |
| -------------------- | ---------------------: | ---------------------------------: |
| `persistence.list()` |                 ~2.2 s |                         112–174 ms |
| first history page   | 2.4–3.3 s parse + fold | 65–543 ms decode + checkpoint fold |
| warm page, 64 MiB    |            223 ms full |        130–144 ms with frame spans |

On the isolated 51 MiB / 111,372-event Session the fast opening returned in **185 ms** while the
whole-log observation took **6.7 s**; the page, cursor, and `hasMore` were identical. The
checkpoint block lacked one newly registered unit, so its `asOfSeq` stayed at the stored
watermark instead of the log end.

The windowed page was byte-identical to the whole-log page (same cut, records, cursor,
`hasMore`) on the sampled 111k/71k-event Sessions; projections are exact whenever every
registered unit has a usable checkpoint row.

## Background frame preindex

`./history` builds frame spans for a Session after its first whole-log page. To make the
first cold open fast, run the preindex command out of band; it never runs from the web-boot
path:

```sh
tools/preindex.sh --budget-ms=60000 --min-idle-ms=60000 --verbose
```

Defaults: unarchived Sessions only, `origin !== "subagent"` only, no interval (one pass).
Set `--interval-ms=600000` for a long-lived process, `--include-subagents` or
`--include-archived` to widen the scope, and `--dry-run` to list candidates. Recently written
artifacts are skipped (`--min-idle-ms`) so a live Session is indexed after it settles. The
index is derived; deleting it only costs a rebuild.

On this deployment the default scope is 230 user Sessions / 663 MiB, roughly 30–40 s of CPU;
all unarchived Sessions add about 4 GiB and two minutes. The command is resumable: unchanged
`size`/`mtime` rows are skipped, and failures retry on the next pass.

## Frames, not just bytes

The backend writes independently decodable Zstandard frames and requires the first frame to
hold exactly the header line. Rewriting a log as a single frame makes the file unreadable even
though its records are valid; `tools/repair-agentport-logs.mjs` therefore re-emits one frame per
record and validates each candidate with the shipped `assertReleasedV4Relationships` before
writing.

## Known limits

- The window reader understands the current v4 `zstd` generation and unseeded Sessions; every
  other shape falls back to the upstream whole-log read.
- Projection restoration reads the documented per-record `session_projcache` JSON layout. A
  different cache backend disables the fast projection path, not the page path.
- The controller adapter depends on the public method signatures of
  `@deepseek-ai/dsh-api-session-controller` 0.2.2-rc.2; the package pins that range.
