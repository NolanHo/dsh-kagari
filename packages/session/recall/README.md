# dsh-session-recall

A DeepSeek Harness Web client plugin that adds a third view to every session:
**Analysis** (`recall`), beside **Chat** (`chat`) and **Trajectory** (`trajectory`),
plus a read-only host tool `session_recall` that lets an agent search past sessions
through the same projection.

## What it shows

- **Direct user messages**, including steering input. Answers to
  `ask_user_question` are rendered as readable question/answer text instead of
  the raw answer-batch JSON.
- **Assistant text**, rendered as Markdown. While a step is still streaming,
  the growing text appears as an assistant record marked as generating; the
  durable `assistant/message` replaces it once the step settles.
- **Delivered files** from the `present` tool (`deliverables/presented`):
  each path with its optional description.
- **Attachment counts**: a user message with images or files shows an
  `Attachment ×n` line; attachment-only messages are not dropped.
- **Recent history up front**: opening the view makes one history jump — a
  single call that pages internally and publishes once — far enough back to
  cover 20 user+assistant exchanges (or the Session head). The `Load 20 more`
  button makes the same single jump for the next 20, so the transcript never
  grows page by page in front of the reader.
- **A turn rail** on the right edge: one tick per loaded turn, the turn in
  view filled, a click jumps to it. It mirrors the transcript's own rail.

## What it hides

- Tool calls and tool results, including everything tools printed.
- Reasoning / thinking blocks.
- Injected context (`AGENTS.md`, skills, cron notices, working-directory
  changes, goal continuation rounds, …).
- Compaction / surface-replacement copies.

The view is read-only: it never writes to a Session, and it adds no host
service, route, or storage. The session composer stays mounted by the
Conversation shell, so you can continue the conversation directly from the
Analysis tab.

## Layout

The view keeps the transcript's speaker distinction, so scanning the Analysis
tab reads the same way as the Chat tab:

- A **user** record is a right-aligned bubble filled with
  `--dsw-specific-bubble`, rounded by `--dsw-radius-xl`, padded 10px/16px, and
  capped at 70% of the column (82% of its row); its speaker label sits above
  it, right-aligned.
- An **assistant** record is full-width Markdown prose with no rule or panel
  of its own.
- **Delivered files** keep their own dashed card: the transcript has no row
  for a delivered file, so the card is the one shape this view adds.

The rail rides the shell's viewport band (`--dsh-conversation-viewport-height`
minus `--dsh-composer-height`), so it centers in the space the composer leaves
and never crosses the footer.

Turns are separated by a small tertiary `Turn N` caption and a hairline rule —
an anchor for scanning, not a heading that competes with the content.

The column rides the shell's shared width axis (`--dsh-chat-content-width`,
the same clamp the transcript column uses) and the bubble cap derives from it,
so both views share one column at every window size. Bubble copy uses the
shell's font-size preference (`--dsh-content-font-size` /
`--dsh-content-font-delta`) at the transcript's bubble line box (22px + the
same delta), and assistant Markdown renders through the same `MarkdownText`
primitive as the transcript, so headings, body text, code blocks, tables, and
footnotes look identical in both views. The shell owns scrolling; the view
adds no scroller of its own.

## Recall tool

The host half registers one read-only tool, `session_recall`, so an agent can
search past sessions through the same projection. Two call shapes:

| Shape  | Arguments                                                                                                    | Returns                                                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| search | `query` (required), `scope` (`all` / `workspace` / `session`), `cwd`, `session`, `limit` (default 5, max 10) | turn-level fragments: `sessionId`, `seq`, `speaker`, time, `cwd`, excerpt (≤800 chars), total ≤8KB |
| expand | `session` + `seq` (from a fragment)                                                                          | the projected turn that holds that seq (user and assistant text, delivered files when present)     |

Semantics:

- The corpus is the index's `user/message` and `assistant/message` events on
  `surface = current` (compaction copies excluded), so tool output, reasoning,
  and injected context are filtered at query time rather than after ranking.
- Only `surface = current` hits are returned (a hit whose provider does not
  report a surface is dropped), so a pre-compaction copy is never presented as
  the current conversation. Before answering, every candidate is expanded once
  and kept only when its anchor is present in the projected turn; the rejected
  ones (typically injected context) are counted as `unprojectable` and force
  `truncated`. Expansion keeps **every** assistant record of the turn (the view
  keeps only the last one), so a hit on an earlier step stays verifiable.
- Search is two-step: `searchSessions` ranks candidate sessions (one strongest
  match each), then `searchEvents` reads event-level hits per candidate. The
  candidate limit is three times the delivery limit to absorb the filter.
- Expansion runs the same projection over a bounded raw read (35 events before
  the anchor, 14 after; retried at 10/5 when a deployment's `readWindowMax` is
  smaller) and reports the window it used. Over the 8KB budget the anchor record
  is kept first and the rest is listed as `omitted seq …`.
- The tool does **not** authorize the target session by `cwd`; that is this
  owner's single-user trade-off, not a general security model. Add
  `cwd`-equality authorization before installing it for anyone else.

## Install

```sh
dsh plugin --profile <profile> add link:<repo>/packages/session/recall
```

The plugin is composed into the Web boot graph at startup; restart the
`dsh web` process for the profile after installing (only the human owner
restarts a running deployment). The host half registers the recall tool and
keeps the client-modules row alive; the Analysis view lives in the client
bundle.

## Develop and verify

```sh
cd <repo>
pnpm install --frozen-lockfile
pnpm --filter dsh-session-recall build     # lib/index.js (host tool) + lib/client.js (browser closure)
pnpm --filter dsh-session-recall test
pnpm --filter dsh-session-recall typecheck
```

`pnpm build` additionally emits declaration files under `lib/types/`.

## How it works

- Registration rides the `conversation.view` client slot with `id: 'recall'`,
  `order: 20`, and locale namespace `recall` (`分析` / `Analysis`).
- Data comes from the existing client Session binding:
  `ctx.sessions.binding(sessionId).eventSource` gives a contiguous event
  window; `session.loadOlder()` pages one older user turn per click.
- `src/shared/projection.ts` is a pure function from window entries to
  turn-grouped records, unit-tested without React; the browser and the host
  share that one rule set and its types.
- Host half: `src/host/recall.ts` is the pipeline (two-step search, bounded
  read, projection), `src/host/tool.ts` is the tool definition (a hand-built
  `ToolDefinition`, so the package needs no `@deepseek-ai/dsh-tools`
  dependency), and `src/host/session-query.ts` is the structural slice of
  `ctx.sessionQuery` it consumes.
- `src/client/styles.ts` injects one idempotent `<style id="dsh-session-recall-style">`
  element and uses only `--dsw-*` design tokens.
- The client bundle value-imports only platform module-table entries
  (`react`, `react/jsx-runtime`, `@deepseek-ai/dsh-client-ui-primitives`);
  every other module is inlined. The build's purity gate rejects any other
  `@deepseek-ai/*` value import.

DOM test hooks: `[data-recall-view]` on the root, `[data-recall-record]`
(`user` / `assistant` / `present`), `[data-recall-streaming]` on a streaming
assistant record, and `[data-recall-file]` on each delivered file row.

## Known limitations

- A `/goal` command with composer attachments injects one user message whose
  text is the fixed line `Reference attachments for the goal objective.`
  (after the attachment blocks). This view treats it as an ordinary user
  record and shows the attachment count next to it.
- Image and file attachments are counted, not previewed.
- **Cross-session human search is not in this view**: a browser-side
  cross-session content search needs a host RPC, so the Analysis tab searches
  the loaded part of the current session; cross-session recall goes through
  `session_recall` (for agents).
- **Fragments carry no turn number**: the event index does not expose `turn`,
  so a hit gives `seq` only; expand it to get the turn.
- **Fragments and expansion differ in assistant folding**: the view keeps the
  last assistant record per turn, the tool's expansion keeps all of that turn's
  assistant steps — one is for reading, the other for verifying a hit.
- **The content index builds lazily**: the provider runs with
  `openAt: first-search`, so the first content search on a fresh index pays one
  cold read per session log. Until the index is warm the tool fails inside the
  executor's timeout budget; afterwards it answers in milliseconds.

## Compatibility

- dsh `>=0.2.2-rc.5 <0.2.3` (`engines.dsh`), tested against the `0.2.2-rc.5` Web
  deployment.
- Node `>=20` for the build.

## License

MIT
