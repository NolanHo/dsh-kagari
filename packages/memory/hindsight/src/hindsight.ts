/**
 * The Hindsight HTTP surface this plugin consumes: two calls, one recall and
 * one retain, over the global `fetch` with an abort-based timeout. Every
 * failure throws; nothing here decides what a caller does about it.
 * @module dsh-memory-hindsight/hindsight
 */

import { PLUGIN_NAME } from "./config.ts";

/** One message headed for the bank. `tags` scope it for later filtered recall. */
export interface RetainItem {
  /** The text Hindsight extracts facts from. */
  readonly content: string;
  /** Visibility-scoping tags; absent sends the item untagged. */
  readonly tags?: readonly string[];
}

/** The two bank operations this plugin performs; every call names its bank. */
export interface HindsightClient {
  /**
   * Ask one bank what it knows about `query`.
   * @param bankId - the bank to address; the caller resolves it, never the client.
   * @param query - the retrieval text, typically the turn's own user question.
   * @param signal - caller cancellation, combined with the configured timeout.
   * @returns the recalled snippets in service rank order; empty when nothing matched.
   */
  recall(bankId: string, query: string, signal?: AbortSignal): Promise<string[]>;
  /**
   * Hand a batch of messages to one bank for extraction.
   * @param bankId - the bank to address; the caller resolves it, never the client.
   * @param items - the messages to retain, in one request. Empty retains nothing.
   * @param signal - caller cancellation, combined with the configured timeout.
   */
  retain(bankId: string, items: readonly RetainItem[], signal?: AbortSignal): Promise<void>;
}

/**
 * Connection settings one client is bound to.
 *
 * No bank appears here: a client that held one would be a place a bank could be
 * addressed without the caller ever naming it, and the boundary would then
 * depend on every call site remembering to pass the right name.
 */
export interface HindsightClientOptions {
  /** Service origin, with or without a trailing slash. */
  readonly baseUrl: string;
  /** Retrieval budget the service interprets as candidate width. */
  readonly recallBudget: "low" | "mid" | "high";
  /** Per-request timeout in milliseconds, for recall. */
  readonly requestTimeoutMs: number;
  /**
   * Retain timeout in milliseconds. Retain is synchronous on the service side:
   * it answers only after the extraction model has read every item, which is
   * tens of seconds for a chat-sized batch. Aborting that wait does not cancel
   * the work — the service still stores what it extracted — so a short deadline
   * buys a duplicate write on the next pass instead of a retry.
   */
  readonly retainTimeoutMs: number;
}

/** Bound a response body echoed into an error message. */
const ERROR_BODY_CHARS = 200;

/**
 * Pull the recalled text out of one result entry.
 *
 * The deployed Hindsight (0.9.2) names the field `text` in `RecallResponse`,
 * while the SPEC that scoped this plugin wrote `content`. Accepting both keeps
 * the plugin working against the service that actually answers, and costs one
 * property read.
 * @param entry - one element of `results`.
 * @returns the snippet, or `undefined` for an entry carrying neither spelling.
 */
function resultText(entry: unknown): string | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const record = entry as { text?: unknown; content?: unknown };
  const text = typeof record.text === "string" ? record.text : record.content;
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Build a client over one service. Nothing is requested at construction, and no
 * bank is held: every call names the bank it addresses.
 * @param options - origin, retrieval budget, and the two deadlines.
 * @returns the client the recall hook, the ingest worker, and both tools share.
 */
export function createHindsightClient(options: HindsightClientOptions): HindsightClient {
  const origin = options.baseUrl.replace(/\/+$/, "");

  /**
   * The URL one call addresses. The bank is one escaped path segment, so a name
   * carrying a separator stays inside the bank the caller named instead of
   * turning into a second path piece.
   */
  const bankUrl = (bankId: string, path: string): string =>
    `${origin}/v1/default/banks/${encodeURIComponent(bankId)}${path}`;

  /** POST one JSON body and answer the parsed value, or throw. */
  const post = async (
    path: string,
    bankId: string,
    body: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(bankUrl(bankId, path), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    });
    if (!response.ok) {
      const excerpt = (await response.text().catch(() => "")).slice(0, ERROR_BODY_CHARS);
      throw new Error(
        `${PLUGIN_NAME}: Hindsight answered HTTP ${String(response.status)} for POST ${path}` +
          (excerpt === "" ? "" : ` — ${excerpt}`),
      );
    }
    return await response.json();
  };

  return {
    async recall(bankId: string, query: string, signal?: AbortSignal): Promise<string[]> {
      const payload = await post(
        "/memories/recall",
        bankId,
        { query, budget: options.recallBudget },
        options.requestTimeoutMs,
        signal,
      );
      const results = (payload as { results?: unknown }).results;
      if (!Array.isArray(results)) {
        throw new Error(`${PLUGIN_NAME}: Hindsight recall response carried no results array`);
      }
      return results.map(resultText).filter((text): text is string => text !== undefined);
    },

    async retain(
      bankId: string,
      items: readonly RetainItem[],
      signal?: AbortSignal,
    ): Promise<void> {
      if (items.length === 0) return;
      await post("/memories", bankId, { items }, options.retainTimeoutMs, signal);
    },
  };
}
