/**
 * The Analysis conversation view. It renders exactly what
 * {@link projectRecall} keeps: direct user messages, assistant text, and
 * delivered files. The surrounding Conversation shell owns the composer, so
 * continuing the conversation works here without any view-local input code.
 */
import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { MarkdownText, type MarkdownLabels } from "@deepseek-ai/dsh-client-ui-primitives/client";
import type {
  RecallInjectedProps,
  RecallScopeProps,
  RecallTranslate,
  RecallWindow,
} from "./shell.ts";
import {
  countReviewPairs,
  createIncrementalRecallProjector,
  recordText,
  projectRecall,
  type IncrementalRecallProjector,
  type RecallFile,
  type RecallRecord,
  type RecallTurn,
} from "../shared/projection.ts";

/** Complete props of one rendered Analysis view entry. */
export type RecallViewProps = RecallScopeProps &
  RecallInjectedProps & {
    /**
     * Select another Conversation View, addressed with an opaque focus identity.
     * Supplied by the shell; absent in a bare harness.
     */
    readonly openView?: (view: string, focus: string) => void;
  };

/**
 * Crash-face copy that never goes through the locale service. The fallback
 * prop is evaluated outside the boundary, so an exception there would reach
 * the slot renderer instead of the view's own crash face.
 */
const STATIC_ERROR_COPY = "分析视图暂时无法显示 · This view cannot be displayed right now";

/**
 * Read one copy key without letting a broken locale seat escape the view.
 * @param t - namespace-bound translate.
 * @param key - dictionary key.
 * @returns the translated text, or the static crash-face copy on failure.
 */
function safeCopy(t: RecallTranslate, key: string): string {
  try {
    return t(key);
  } catch (error) {
    console.error("[dsh-session-recall] translate failed:", error);
    return STATIC_ERROR_COPY;
  }
}

/**
 * Localized chrome for fenced code and footnotes inside assistant Markdown.
 * @param t - namespace-bound translate.
 * @returns labels; memoize in the caller because a new identity discards the
 *   Markdown renderer's streaming cache.
 */
function markdownLabels(t: RecallTranslate): MarkdownLabels {
  return {
    code: { copyLabel: t("markdownCopy"), copiedLabel: t("markdownCopied") },
    footnotes: t("markdownFootnotes"),
  };
}

/**
 * Contain a render crash inside this view: the shell treats a throwing
 * external entry as a failed slot, and the reader must keep their tab.
 */
class RecallBoundary extends Component<
  { readonly fallback: string; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  /** @returns the failed state after any descendant render throws. */
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  /**
   * Report through the console; the fallback text already tells the reader.
   * @param error - crashed render value.
   */
  override componentDidCatch(error: unknown): void {
    console.error("[dsh-session-recall] view render failed:", error);
  }

  /** @returns the fallback after a crash, otherwise the view body. */
  override render(): ReactNode {
    return this.state.failed ? (
      <p className="dsh-session-recall-empty" role="alert">
        {this.props.fallback}
      </p>
    ) : (
      this.props.children
    );
  }
}

/** One delivered file row. */
function FileRow({ file }: { readonly file: RecallFile }): ReactNode {
  return (
    <li className="dsh-session-recall-file" data-recall-file="">
      <span className="dsh-session-recall-file-path">{file.path}</span>
      {file.description === undefined ? null : (
        <span className="dsh-session-recall-file-desc">{file.description}</span>
      )}
    </li>
  );
}

/** One visible record: user text, assistant Markdown, or delivered files. */
function RecordRow({
  record,
  labels,
  t,
}: {
  readonly record: RecallRecord;
  readonly labels: MarkdownLabels;
  readonly t: RecallTranslate;
}): ReactNode {
  switch (record.kind) {
    case "user":
      return (
        <div
          className="dsh-session-recall-record dsh-session-recall-user"
          data-recall-record="user"
        >
          <div className="dsh-session-recall-record-head">
            <span className="dsh-session-recall-tag">{t("recordYou")}</span>
          </div>
          <div className="dsh-session-recall-bubble">
            {record.qa === undefined ? (
              record.text === "" ? null : (
                <p className="dsh-session-recall-user-text">{record.text}</p>
              )
            ) : (
              <div className="dsh-session-recall-qa">
                {record.qa.map((pair, index) => (
                  <p className="dsh-session-recall-qa-item" key={index}>
                    {`${t("recordQuestion")}${t("recordQaSeparator")}${pair.question}\n` +
                      `${t("recordAnswer")}${t("recordQaSeparator")}${pair.answer}`}
                  </p>
                ))}
              </div>
            )}
            {record.attachments === undefined || record.attachments === 0 ? null : (
              <p className="dsh-session-recall-user-attachments">
                {t("recordAttachments", { n: record.attachments })}
              </p>
            )}
          </div>
        </div>
      );
    case "assistant":
    case "assistant-live": {
      const streaming = record.kind === "assistant-live";
      return (
        <div
          className="dsh-session-recall-record dsh-session-recall-assistant"
          data-recall-record="assistant"
          data-recall-streaming={streaming ? "true" : undefined}
        >
          <div className="dsh-session-recall-record-head">
            <span className="dsh-session-recall-tag">
              {streaming ? t("recordAssistantStreaming") : t("recordAssistant")}
            </span>
          </div>
          <MarkdownText text={record.text} labels={labels} streaming={streaming} />
        </div>
      );
    }
    case "presented":
      return (
        <div
          className="dsh-session-recall-record dsh-session-recall-presented"
          data-recall-record="present"
        >
          <div className="dsh-session-recall-record-head">
            <span className="dsh-session-recall-tag">{t("recordDelivered")}</span>
          </div>
          <ul className="dsh-session-recall-files">
            {record.files.map((file) => (
              <FileRow key={file.index} file={file} />
            ))}
          </ul>
        </div>
      );
  }
}

/** Stable React key for one record (live attempts keep their identity while streaming). */
function recordKey(record: RecallRecord): string {
  return record.kind === "assistant-live"
    ? `live:${record.attemptId}`
    : `${record.kind}:${record.seq}`;
}

/** One turn header plus its records. */
function TurnSection({
  turn,
  labels,
  t,
}: {
  readonly turn: RecallTurn;
  readonly labels: MarkdownLabels;
  readonly t: RecallTranslate;
}): ReactNode {
  const title = turn.turn === null ? t("turnUnknown") : t("turnLabel", { turn: turn.turn });
  return (
    <section className="dsh-session-recall-turn">
      <h2 className="dsh-session-recall-turn-title">{title}</h2>
      {turn.records.map((record) => (
        <RecordRow key={recordKey(record)} record={record} labels={labels} t={t} />
      ))}
    </section>
  );
}

/** Characters of context kept on each side of a keyword hit. */
const SEARCH_SNIPPET = 120;

/** Result rows one keyword search may list. */
const SEARCH_RESULT_MAX = 10;

/** One keyword hit inside an already-projected turn. */
interface SearchRow {
  /** Position of the owning turn in the projected list. */
  readonly turnIndex: number;
  /** Turn number, or null for records before the window's first turn. */
  readonly turn: number | null;
  /** Event seq of the matching record; the anchor a reader can follow. */
  readonly seq: number;
  /** Localized speaker label. */
  readonly speaker: string;
  /** Excerpt around the hit. */
  readonly snippet: string;
}

/**
 * Cut an excerpt of `query` inside `text`, keeping one line of context.
 * @param text - record text being scanned.
 * @param at - match offset in `text`.
 * @param length - match length.
 * @returns a single-line excerpt with ellipses.
 */
function excerpt(text: string, at: number, length: number): string {
  const start = Math.max(0, at - SEARCH_SNIPPET);
  const end = Math.min(text.length, at + length + SEARCH_SNIPPET);
  const body = text.slice(start, end).replace(/\s+/g, " ");
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`.trim();
}

/**
 * Match a keyword against the projected turns.
 *
 * The corpus is what the view already shows — human and assistant text — so a
 * hit never points at tool noise the reader cannot see. Matching is
 * case-insensitive substring search, and only the first hit per record is kept.
 * @param turns - projected turns in ascending order.
 * @param query - raw search text; blank disables search.
 * @returns at most {@link SEARCH_RESULT_MAX} rows in reading order.
 */
function searchTurns(turns: readonly RecallTurn[], query: string): readonly SearchRow[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const rows: SearchRow[] = [];
  for (const [turnIndex, turn] of turns.entries()) {
    for (const record of turn.records) {
      if (record.kind === "presented") continue;
      const text = recordText(record);
      const at = text.toLowerCase().indexOf(needle);
      if (at < 0) continue;
      rows.push({
        turnIndex,
        turn: turn.turn,
        seq: record.seq,
        speaker: record.kind === "user" ? "user" : "assistant",
        snippet: excerpt(text, at, needle.length),
      });
      if (rows.length >= SEARCH_RESULT_MAX) return rows;
    }
  }
  return rows;
}

/**
 * Keyword bar plus its result list. Jumping scrolls the turn into view inside
 * the owning view element, so no scroll container is introduced here.
 * @param props - value, change handler, rows, and translate.
 * @returns the search surface.
 */
function RecallSearch({
  value,
  onChange,
  rows,
  labels,
  t,
  onOpenOriginal,
}: {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly rows: readonly SearchRow[];
  readonly labels: { readonly user: string; readonly assistant: string };
  readonly t: RecallTranslate;
  /** Switch to the transcript view at this anchor, when the shell offers it. */
  readonly onOpenOriginal?: (seq: number) => void;
}): ReactNode {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const jump = (turnIndex: number): void => {
    const host = rootRef.current?.closest(".dsh-session-recall");
    host
      ?.querySelectorAll<HTMLElement>(".dsh-session-recall-turn")
      [turnIndex]?.scrollIntoView({ block: "start", behavior: "smooth" });
  };
  const searching = value.trim() !== "";
  return (
    <div className="dsh-session-recall-search" ref={rootRef} data-recall-search="">
      <div className="dsh-session-recall-search-row">
        <input
          className="dsh-session-recall-search-input"
          type="search"
          value={value}
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchPlaceholder")}
          onChange={(event) => {
            onChange(event.currentTarget.value);
          }}
        />
        {searching ? (
          <button
            type="button"
            className="dsh-session-recall-search-clear"
            onClick={() => {
              onChange("");
            }}
          >
            {t("searchClear")}
          </button>
        ) : null}
      </div>
      {searching ? (
        <ul className="dsh-session-recall-results" data-recall-results="">
          {rows.length === 0 ? (
            <li className="dsh-session-recall-result-empty">{t("searchEmpty")}</li>
          ) : (
            <>
              <li className="dsh-session-recall-results-count">
                {t("searchCount", { n: rows.length })}
              </li>
              {rows.map((row) => (
                <li key={`${row.seq}:${row.speaker}`} className="dsh-session-recall-result-row">
                  <button
                    type="button"
                    className="dsh-session-recall-result"
                    onClick={() => {
                      jump(row.turnIndex);
                    }}
                  >
                    <span className="dsh-session-recall-result-head">
                      {row.speaker === "user" ? labels.user : labels.assistant}
                      {" · "}
                      {row.turn === null ? t("turnUnknown") : t("turnLabel", { turn: row.turn })}
                      {" · "}
                      {`seq ${row.seq}`}
                    </span>
                    <span className="dsh-session-recall-result-text">{row.snippet}</span>
                  </button>
                  {onOpenOriginal === undefined ? null : (
                    <button
                      type="button"
                      className="dsh-session-recall-result-open"
                      title={t("searchOpenOriginal")}
                      onClick={() => {
                        onOpenOriginal(row.seq);
                      }}
                    >
                      {t("searchOpenOriginal")}
                    </button>
                  )}
                </li>
              ))}
            </>
          )}
        </ul>
      ) : null}
    </div>
  );
}

/** Review exchanges loaded before the reader asks for more: 20 user+assistant pairs. */
const PAIR_TARGET = 20;

/** Jump rounds one burst may spend; a second round only covers an undershoot. */
const JUMP_ROUNDS = 3;

/**
 * Keep paging history until the projection holds `target` review pairs, the
 * Session runs out of older history, or one page lands without changing the
 * window (the host had nothing older to give).
 * @param read - current window without a subscription.
 * @param loadOlder - page one older slice into the window.
 * @param target - review pairs the caller wants covered.
 */
async function fillHistory(
  read: () => RecallWindow,
  loadOlder: () => Promise<void>,
  loadThrough: (seq: number) => Promise<void>,
  target: number,
  isCancelled: () => boolean,
): Promise<void> {
  let window = await waitForWindow(read, isCancelled);
  if (isCancelled()) return;
  let previous = window.revision;
  // The jump loader pages internally and publishes the whole run once, so one
  // call covers the burst: estimate the seq that sits `need` turns below the
  // loaded window from that window's own turn density, then let the loader walk
  // to it. A second round only fires when the estimate undershot.
  for (let round = 0; round < JUMP_ROUNDS; round += 1) {
    if (isCancelled()) return;
    const turns = projectRecall(window.entries);
    const pairs = countReviewPairs(turns);
    if (pairs >= target || !window.hasMore || window.entries.length === 0) return;
    const need = target - pairs;
    const oldest = window.entries[0]?.event.seq ?? 0;
    const newest = window.entries[window.entries.length - 1]?.event.seq ?? oldest;
    const seqsPerTurn = Math.max(1, Math.ceil((newest - oldest + 1) / Math.max(1, turns.length)));
    const jumpTo = Math.max(0, oldest - need * seqsPerTurn);
    await loadThrough(jumpTo);
    if (isCancelled()) return;
    let revision = await waitForRevision(read, previous, isCancelled);
    if (isCancelled()) return;
    if (revision === previous) {
      // No jump loader on this shell generation: page once instead.
      await loadOlder();
      if (isCancelled()) return;
      revision = await waitForRevision(read, previous, isCancelled);
      if (isCancelled() || revision === previous) return;
    }
    previous = revision;
    window = read();
  }
}

/**
 * Wait for the Session window to carry events.
 * @param read - current window without a subscription.
 * @param isCancelled - stops waiting once the view unmounts or switches session.
 * @returns the first window with entries, or the last read on timeout.
 */
async function waitForWindow(
  read: () => RecallWindow,
  isCancelled: () => boolean,
): Promise<RecallWindow> {
  let window = read();
  for (let attempt = 0; attempt < 40 && window.entries.length === 0; attempt += 1) {
    if (isCancelled()) return window;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    if (isCancelled()) return window;
    window = read();
  }
  return window;
}

/**
 * Wait for the window to publish a different revision.
 * @param read - current window without a subscription.
 * @param previous - revision before the page was requested.
 * @param isCancelled - stops waiting once the view unmounts or switches session.
 * @returns the new revision, or the previous one when nothing landed.
 */
async function waitForRevision(
  read: () => RecallWindow,
  previous: number,
  isCancelled: () => boolean,
): Promise<number> {
  for (let attempt = 0; attempt < 24; attempt += 1) {
    if (isCancelled()) return previous;
    const current = read().revision;
    if (current !== previous) return current;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  return previous;
}

/** Turn rail: one tick per turn, the turn in view filled, click to jump. */
function TurnRail({
  turns,
  t,
}: {
  readonly turns: readonly RecallTurn[];
  readonly t: RecallTranslate;
}): ReactNode {
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement | null>(null);

  useEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    const host = list.closest(".dsh-session-recall");
    if (host === null) return;
    let scrollport: HTMLElement | null = host.parentElement;
    while (scrollport !== null) {
      const overflowY = getComputedStyle(scrollport).overflowY;
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") break;
      scrollport = scrollport.parentElement;
    }
    if (scrollport === null) return;
    const activeScrollport = scrollport;
    const sections = () =>
      Array.from(host.querySelectorAll<HTMLElement>(".dsh-session-recall-turn"));
    let frame: number | null = null;
    const measure = (): void => {
      frame = null;
      const nodes = sections();
      if (nodes.length === 0) return;
      const top = activeScrollport.getBoundingClientRect().top + 96;
      let next = 0;
      for (const [index, node] of nodes.entries()) {
        const box = node.getBoundingClientRect();
        if (box.top <= top) next = index;
      }
      setActive(next);
    };
    const onScroll = (): void => {
      frame ??= requestAnimationFrame(measure);
    };
    measure();
    activeScrollport.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      activeScrollport.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [turns.length]);

  const jump = (index: number): void => {
    const host = listRef.current?.closest(".dsh-session-recall");
    const node = host?.querySelectorAll<HTMLElement>(".dsh-session-recall-turn")[index];
    node?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  if (turns.length < 2) return null;
  return (
    <div className="dsh-session-recall-rail" aria-hidden="false">
      <ul className="dsh-session-recall-rail-list" ref={listRef}>
        {turns.map((turn, index) => {
          const label = turn.turn === null ? t("turnUnknown") : t("turnLabel", { turn: turn.turn });
          return (
            <li key={turn.turn ?? "earlier"} className="dsh-session-recall-rail-item">
              <button
                type="button"
                className="dsh-session-recall-rail-mark"
                aria-current={index === active ? "true" : undefined}
                title={label}
                aria-label={label}
                onClick={() => jump(index)}
              />
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Column content: the loading header, the empty state, and the turn list. */
function RecallColumn({
  turns,
  hasMore,
  loading,
  labels,
  t,
  onLoadOlder,
}: {
  readonly turns: readonly RecallTurn[];
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly labels: MarkdownLabels;
  readonly t: RecallTranslate;
  readonly onLoadOlder: () => void;
}): ReactNode {
  return (
    <>
      {hasMore ? (
        <div className="dsh-session-recall-history">
          <button
            type="button"
            className="dsh-session-recall-load-older"
            disabled={loading}
            onClick={onLoadOlder}
          >
            {loading ? t("loading") : t("loadOlder")}
          </button>
        </div>
      ) : null}
      {turns.length === 0 ? (
        <p className="dsh-session-recall-empty">{t("empty")}</p>
      ) : (
        turns.map((turn) => (
          <TurnSection key={turn.turn ?? "earlier"} turn={turn} labels={labels} t={t} />
        ))
      )}
    </>
  );
}

/** Live surface: projection, burst history filling, and the two panes. */
function RecallSurface({
  useRecall,
  readRecall,
  loadOlder,
  loadThrough,
  t,
  openView,
}: RecallInjectedProps & {
  readonly t: RecallTranslate;
  readonly openView?: (view: string, focus: string) => void;
}): ReactNode {
  const window = useRecall((snapshot) => snapshot);
  // Separate durable-entry projection from incremental `assistant/live-chunk`
  // streaming deltas so each token only folds the new delta instead of
  // re-running O(N) `projectRecall(window.entries)` across the full history.
  const projectorRef = useRef<IncrementalRecallProjector | null>(null);
  projectorRef.current ??= createIncrementalRecallProjector();
  const projector = projectorRef.current;
  const revision = window.revision;
  const turns = useMemo(() => projector.project(window.entries), [projector, window, revision]);
  const labels = useMemo(() => markdownLabels(t), [t]);
  const [loading, setLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchRows = useMemo(() => searchTurns(turns, searchQuery), [turns, searchQuery]);
  const filling = useRef(false);
  const mounted = useRef(true);
  const fillGeneration = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      fillGeneration.current += 1;
    };
  }, []);

  const runFill = useCallback(
    async (target: number): Promise<void> => {
      if (filling.current) return;
      const generation = fillGeneration.current;
      const isCancelled = (): boolean => !mounted.current || fillGeneration.current !== generation;
      filling.current = true;
      setLoading(true);
      // The injected actions are guaranteed not to reject; the catch keeps an
      // unexpected rejection from becoming an unhandled promise rejection.
      try {
        await fillHistory(readRecall, loadOlder, loadThrough, target, isCancelled);
      } catch (error) {
        console.warn("[dsh-session-recall] loading earlier history failed:", error);
      } finally {
        filling.current = false;
        if (!isCancelled()) setLoading(false);
      }
    },
    [readRecall, loadOlder, loadThrough],
  );

  // Opening the view fills PAIR_TARGET exchanges in one burst: the reader
  // reviews a conversation, so the first paint carries the recent history
  // rather than one page of it.
  useEffect(() => {
    fillGeneration.current += 1;
    filling.current = false;
    void runFill(PAIR_TARGET);
  }, [runFill]);

  const handleLoadOlder = (): void => {
    void runFill(countReviewPairs(turns) + PAIR_TARGET);
  };

  return (
    <>
      <RecallSearch
        value={searchQuery}
        onChange={setSearchQuery}
        rows={searchRows}
        labels={{ user: t("recordYou"), assistant: t("recordAssistant") }}
        t={t}
        {...(openView === undefined
          ? {}
          : {
              onOpenOriginal: (seq: number) => {
                openView("chat", String(seq));
              },
            })}
      />
      {/* The rail leads the flow: a sticky element only pins while its own
          flow position is in range, so it has to sit at the top of the
          surface, not after the transcript. */}
      <TurnRail turns={turns} t={t} />
      <div className="dsh-session-recall-column">
        <RecallColumn
          turns={turns}
          hasMore={window.hasMore}
          loading={loading}
          labels={labels}
          t={t}
          onLoadOlder={handleLoadOlder}
        />
      </div>
    </>
  );
}

/**
 * Render the Analysis view for one Session occurrence.
 * @param props - Session scope props plus the inject face.
 * @returns the scrollable review surface.
 */
export function RecallView({ sessionId, t, openView, ...injected }: RecallViewProps): ReactNode {
  return (
    <div className="dsh-session-recall" data-recall-view="">
      <RecallBoundary key={sessionId} fallback={safeCopy(t, "error")}>
        <RecallSurface t={t} {...(openView === undefined ? {} : { openView })} {...injected} />
      </RecallBoundary>
    </div>
  );
}
