/**
 * Progress summary: one card that counts what the agent is doing.
 *
 * A shared room needs to see that a turn is alive, and must not see the turn's
 * internals: reasoning text, tool arguments (paths, commands, tokens) and tool
 * results are all things a deployment may not want in a chat other people are
 * in. This renderer keeps ONE card per turn, repainted in place, carrying only
 *
 *   🛠 处理中 · 12 个工具 · 1m20s
 *   运行命令
 *
 * and settles it as `✅ 完成 · 12 个工具 · 1m20s` when the turn ends. The
 * answer itself goes out as an ordinary message, exactly as the CoT renderer
 * sends it; a turn that calls no tool sends no card at all, so a plain question
 * is answered without one.
 * @module dsh-lark-channel/progress
 */

import { progressCard, type Copy } from "./cards.ts";
import {
  assistantText,
  isAssistantMessageEvent,
  isStepStartEvent,
  isToolCallEvent,
  isTurnEndEvent,
  turnErrorDetail,
} from "./host.ts";
import { createMessageRenderer, replyOptions, stripToolCallMarkup } from "./outbound.ts";
import type { SendOptions } from "@larksuite/channel";
import type {
  HostSessionEvent,
  OutboundPort,
  OutboundRenderer,
  ReplyTarget,
  ToolPresentation,
} from "./outbound.ts";

/** The transport this renderer needs: sends for the answer, in-place repaints for the card. */
export interface SummaryPort extends OutboundPort {
  /** Replace one sent card's content. */
  updateCard(messageId: string, card: object): Promise<void>;
}

/** Options for {@link createSummaryRenderer}. */
export interface SummaryRendererOptions {
  /** Names what one tool call does; only its coarse `kind` reaches the card. */
  readonly presentCall: ToolPresentation;
  /** Report an outbound failure. */
  readonly onFailure: (error: unknown) => void;
  /**
   * How much the card says while the turn runs: `counts` keeps the tally alone,
   * `category` adds one line naming the present category. Default `category`.
   */
  readonly detail?: "counts" | "category";
  /** Minimum milliseconds between two repaints while running. Default 1500. */
  readonly minUpdateMs?: number;
}

const DEFAULT_MIN_UPDATE_MS = 1500;

/**
 * One tool kind to the category the card names. The host's own presenter decides
 * the kind, so a deployment that adds a tool without a kind still counts under
 * `generic` rather than leaking its name. A `Map`, not an object literal: `kind`
 * is another package's string, and a key like `toString` must fall through to
 * `generic` instead of answering with a prototype member.
 */
const CATEGORY = new Map<string, Copy>([
  ["read", { zh: "读取 / 检索", en: "reading" }],
  ["search", { zh: "检索资料", en: "searching" }],
  ["edit", { zh: "编辑文件", en: "editing files" }],
  ["delete", { zh: "清理文件", en: "cleaning up" }],
  ["move", { zh: "移动文件", en: "moving files" }],
  ["execute", { zh: "运行命令", en: "running commands" }],
  ["fetch", { zh: "联网抓取", en: "fetching" }],
]);

const GENERIC: Copy = { zh: "处理中", en: "working" };
const HEADLINE = {
  running: { zh: "🛠 处理中", en: "🛠 Working" },
  done: { zh: "✅ 完成", en: "✅ Done" },
  failed: { zh: "⚠️ 失败", en: "⚠️ Failed" },
} as const;

/** `12s`, `1m20s`, `1h02m`. */
function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** Append the tally to a headline, in each language's own words. */
function tally(headline: Copy, tools: number, seconds: number): Copy {
  return {
    zh: `${headline.zh} · ${tools} 个工具 · ${duration(seconds)}`,
    en: `${headline.en} · ${tools} tool${tools === 1 ? "" : "s"} · ${duration(seconds)}`,
  };
}

/** One live turn's counters; the card exists only once a tool has been called. */
interface LiveRun {
  readonly turn: number;
  readonly startedAt: number;
  tools: number;
  category: Copy;
  /** The card's message id, once the opening send resolved. */
  opening?: Promise<string | undefined> | undefined;
  /** This run's card writes, chained so the settle repaint is the last one. */
  writes: Promise<void>;
  paintedAt: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  finished: boolean;
  failed: boolean;
}

/**
 * Renderer that keeps one in-place progress card per turn and sends the answer
 * as an ordinary message.
 * @param port - outbound transport plus card updates.
 * @param chatId - the owned chat.
 * @param options - presentation choices and failure reporting.
 * @returns the renderer.
 */
export function createSummaryRenderer(
  port: SummaryPort,
  chatId: string,
  options: SummaryRendererOptions,
): OutboundRenderer {
  const { presentCall, onFailure } = options;
  const detail = options.detail ?? "category";
  const minUpdateMs = options.minUpdateMs ?? DEFAULT_MIN_UPDATE_MS;
  const answer = createMessageRenderer(port, chatId, onFailure);

  let aimed: SendOptions = replyOptions(undefined);
  let live: LiveRun | undefined;
  /** The turn's latest committed text: only the last one is the answer. */
  let held: { turn: number; event: HostSessionEvent } | undefined;
  const closing = new Set<Promise<void>>();

  /** The card's content for the run's current counters. */
  const paint = (run: LiveRun, state: "running" | "done" | "failed"): object => {
    const seconds = Math.max(0, Math.round((Date.now() - run.startedAt) / 1000));
    return progressCard({
      state,
      line: tally(HEADLINE[state], run.tools, seconds),
      detail: state === "running" && detail === "category" ? run.category : undefined,
    });
  };

  /** Push the current counters to the card, coalescing repaints while running. */
  const repaint = (run: LiveRun, final = false): void => {
    const opening = run.opening;
    if (opening === undefined) return;
    const now = Date.now();
    if (!final && now - run.paintedAt < minUpdateMs) {
      run.timer ??= setTimeout(
        () => {
          run.timer = undefined;
          run.paintedAt = Date.now();
          repaint(run, true);
        },
        minUpdateMs - (now - run.paintedAt),
      );
      return;
    }
    if (!final) run.paintedAt = now;
    const state = run.finished ? (run.failed ? "failed" : "done") : "running";
    const card = paint(run, state);
    // Chained, not fired in parallel: a running repaint can already be in flight
    // when the turn ends, and the settle repaint must be the one that lands last.
    const write = run.writes
      .then(() => opening)
      .then((messageId) => (messageId === undefined ? undefined : port.updateCard(messageId, card)))
      .catch(onFailure)
      .then(() => undefined);
    run.writes = write;
    closing.add(write);
    void write.finally(() => closing.delete(write));
  };

  /** Start one turn's counters; the card is opened by the first tool call. */
  const ensure = (turn: number): LiveRun => {
    if (live !== undefined && live.turn === turn) return live;
    if (live !== undefined) settle(live);
    live = {
      turn,
      startedAt: Date.now(),
      tools: 0,
      category: GENERIC,
      writes: Promise.resolve(),
      paintedAt: 0,
      finished: false,
      failed: false,
    };
    return live;
  };

  /** Open the card, once, at the first tool call. */
  const open = (run: LiveRun): void => {
    if (run.opening !== undefined) return;
    // The card this send carries already holds the current counters, so the
    // first repaint waits for the next one rather than repeating it.
    run.paintedAt = Date.now();
    run.opening = port
      .send(chatId, { card: paint(run, "running") }, aimed)
      .then((result) => result.messageId)
      .catch((error: unknown) => {
        // The card is presentation; without it the answer still arrives.
        onFailure(error);
        return undefined;
      });
  };

  /** Finish one turn: settle its card, then release it. */
  const settle = (run: LiveRun, failed = false): void => {
    if (run.timer !== undefined) {
      clearTimeout(run.timer);
      run.timer = undefined;
    }
    run.finished = true;
    run.failed = failed;
    if (run.opening !== undefined) repaint(run, true);
  };

  return {
    aim(target: ReplyTarget | undefined) {
      aimed = replyOptions(target);
      answer.aim(target);
    },
    handle(event) {
      if (isAssistantMessageEvent(event)) {
        const text = stripToolCallMarkup(assistantText(event.data));
        if (text === "") return;
        held = { turn: event.data.turn, event };
        return;
      }
      // Failures reach the chat through the answer half, as they do for `cot`.
      if (isTurnEndEvent(event)) answer.handle(event);

      if (isStepStartEvent(event)) {
        ensure(event.data.turn);
        return;
      }
      if (isToolCallEvent(event)) {
        const run = ensure(event.data.turn);
        run.tools += 1;
        const shown = presentCall(event.data.name, event.data.arguments);
        run.category = CATEGORY.get(shown.kind ?? "") ?? GENERIC;
        open(run);
        repaint(run);
        return;
      }
      if (isTurnEndEvent(event)) {
        // One message per turn: the text the turn ended on.
        if (held?.turn === event.data.turn) {
          answer.handle(held.event);
          held = undefined;
        }
        if (live === undefined || live.turn !== event.data.turn) return;
        const run = live;
        live = undefined;
        settle(run, turnErrorDetail(event.data) !== "");
      }
    },
    async close() {
      if (held !== undefined) {
        answer.handle(held.event);
        held = undefined;
      }
      if (live !== undefined) {
        const run = live;
        live = undefined;
        settle(run);
      }
      await Promise.allSettled([...closing, answer.close()]);
    },
  };
}
