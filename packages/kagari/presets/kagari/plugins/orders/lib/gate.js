/**
 * The delivery gate: a settled child counts only when its closing message
 * carries a well-formed report. A missing or invalid report leaves the order
 * `working` and records why on the thread, so the commander sees the fact
 * instead of trusting a summary.
 */

import { execFileSync } from "node:child_process";
import { reviewStatus, scopeViolations, transition, validateReport } from "./order.js";

/**
 * Pull the report object out of a closing message.
 *
 * The child is asked for `{"status","commit","verification","open","decisions"}`,
 * usually inside a JSON fence or at the end of its answer. The last object that
 * carries a `status` field wins: earlier objects are examples or intermediate
 * notes, and the report is what the child settled on.
 * @param {string} text - the child's closing text.
 * @returns {object | undefined}
 */
export function extractReport(text) {
  if (typeof text !== "string" || text.trim() === "") return undefined;
  const candidates = [];
  for (const match of text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gu)) candidates.push(match[1]);
  candidates.push(text);
  let found;
  for (const candidate of candidates) {
    const parsed = lastObjectWithStatus(candidate);
    if (parsed !== undefined) found = parsed;
  }
  return found;
}

/**
 * Scan a string for balanced `{…}` objects and return the last one carrying a
 * string `status`. Strings and escapes are tracked so braces inside them do not
 * end the object early.
 * @param {string} text
 * @returns {object | undefined}
 */
function lastObjectWithStatus(text) {
  let result;
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          const slice = text.slice(start, index + 1);
          try {
            const parsed = JSON.parse(slice);
            if (parsed !== null && typeof parsed === "object" && typeof parsed.status === "string") {
              result = parsed;
            }
          } catch {
            // Not JSON: keep scanning; a later object may still parse.
          }
          start = index;
          break;
        }
      }
    }
  }
  return result;
}

/**
 * Apply a settled child's closing text to its order.
 * @param {object} store - order store for the parent session.
 * @param {string} orderId
 * @param {string} closingText
 * @param {{ at?: number }} [options]
 * @returns {Promise<{ outcome: string, order?: object, errors?: string[] }>}
 */
export async function deliver(store, orderId, closingText, options = {}) {
  const order = await store.get(orderId);
  if (order === undefined) return { outcome: "unknown-order" };

  const report = extractReport(closingText);
  if (report === undefined) {
    const updated = await store.comment(orderId, {
      author: "system",
      kind: "event",
      body: "child settled without a report; the order stays working",
    });
    return { outcome: "missing-report", order: updated };
  }

  const check = validateReport(report);
  if (!check.ok) {
    const updated = await store.comment(orderId, {
      author: "system",
      kind: "event",
      body: `child report rejected: ${check.errors.join("; ")}`,
    });
    return { outcome: "invalid-report", errors: check.errors, order: updated };
  }

  const withReport = await store.report(orderId, report);
  if (report.status === "blocked") {
    const updated = await store.comment(orderId, {
      author: "system",
      kind: "event",
      body: "child reported blocked; the order stays working until the commander decides",
    });
    return { outcome: "blocked", order: updated };
  }
  const orders = await store.list();
  const reviews = reviewStatus({ ...withReport, report }, orders);
  if (reviews.missing > 0) {
    const updated = await store.comment(orderId, {
      author: "system",
      kind: "event",
      body:
        `report accepted; waiting for ${reviews.missing} more independent review(s) ` +
        `(${reviews.present}/${reviews.required} for risk ${order.risk}). ` +
        `Dispatch a review order with reviews: "${order.id}".`,
    });
    return { outcome: "awaiting-reviews", missing: reviews.missing, order: updated };
  }
  const done = await store.update(orderId, current => transition(current, "done", { now: options.at }));
  return { outcome: "done", order: done };
}

/**
 * Finish an order whose report is already attached and whose reviews have all
 * arrived. Called after a review order settles, so the reviewed order does not
 * need a second dispatch to learn it is done.
 * @param {object} store
 * @param {string} orderId
 * @returns {Promise<{ outcome: string, order?: object }>}
 */
export async function tryFinish(store, orderId) {
  const order = await store.get(orderId);
  if (order === undefined || order.state !== "working" || order.report === undefined) {
    return { outcome: "not-ready" };
  }
  if (order.report.status !== "complete") return { outcome: "not-ready" };
  const reviews = reviewStatus(order, await store.list());
  if (reviews.missing > 0) return { outcome: "awaiting-reviews", order };
  const done = await store.update(orderId, current => transition(current, "done"));
  return { outcome: "done", order: done };
}

/**
 * Files the child changed, relative to the repository root. Committed work is
 * diffed against the dispatch baseline; uncommitted work is read from the
 * working tree. A repository that cannot answer yields no list rather than an
 * error: the scope check is advisory.
 * @param {{ cwd?: string, base?: string }} order
 * @returns {string[]}
 */
export function changedFiles(order) {
  const cwd = order.cwd;
  if (typeof cwd !== "string" || cwd === "") return [];
  const collect = args => {
    try {
      return execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      })
        .split("\n")
        .map(line => line.trim())
        .filter(line => line !== "");
    } catch {
      return [];
    }
  };
  const committed =
    typeof order.base === "string" && order.base !== "" ? collect(["diff", "--name-only", `${order.base}..HEAD`]) : [];
  const working = collect(["status", "--porcelain"]).map(line => {
    const path = line.slice(3).trim();
    return path.includes(" -> ") ? path.split(" -> ").at(-1) : path;
  });
  return [...new Set([...committed, ...working])];
}

/**
 * Record the write-set check on the order thread. It never rejects delivery:
 * the diff is a fact for the reviewer, not a gate.
 * @param {object} store
 * @param {object} order
 * @param {readonly string[]} [changed] - override for tests.
 * @returns {Promise<string[]>} the out-of-scope paths.
 */
export async function recordScopeCheck(store, order, changed) {
  const files = changed ?? changedFiles(order);
  const violations = scopeViolations(files, order.writeSet ?? []);
  if (violations.length === 0) return violations;
  await store.comment(order.id, {
    author: "system",
    kind: "event",
    body: `write-set check: ${violations.length} file(s) outside ${order.writeSet.length === 0 ? "read-only work" : order.writeSet.join(", ")}: ${violations.join(", ")}`,
  });
  return violations;
}
