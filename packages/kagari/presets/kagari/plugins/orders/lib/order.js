/**
 * Work-order model: validation, the five-state machine, the comment thread,
 * and rendering.
 *
 * An order is the envelope of one dispatch: goal, acceptance with a way to
 * verify each item, a write set, the risk that decides how many reviews exist,
 * and the report the child must return. It is not an organization: roles stay
 * reusable prompts, and only the session issues orders.
 *
 * Everything here is pure so the state machine can be tested without a host.
 */

/** Risk decides how many independent reviews an order needs. */
export const RISKS = ["low", "normal", "high"];

/**
 * Independent reviews a finished order needs before it may call itself done.
 * `low` is a change the dispatcher's own acceptance check covers; `normal` is
 * the two-axis review; `high` adds a falsifier that reads neither verdict.
 */
export const REQUIRED_REVIEWS = { low: 1, normal: 2, high: 3 };

/** Order states. `done` and `aborted` are terminal. */
export const STATES = ["open", "working", "blocked", "done", "aborted"];

/** Verdicts a review report may carry; the first two allow the reviewed order to finish. */
export const VERDICTS = ["APPROVED", "APPROVED_WITH_NOTES", "CHANGES_REQUIRED", "BLOCKED"];

/** Comment kinds a thread may carry. */
export const COMMENT_KINDS = ["note", "question", "answer", "verdict", "event"];

const TRANSITIONS = {
  open: ["working", "aborted"],
  working: ["blocked", "done", "aborted"],
  blocked: ["working", "aborted"],
  done: [],
  aborted: [],
};

/**
 * The template shown when a dispatch arrives without an order.
 * @returns {string}
 */
export function orderTemplate() {
  return [
    "subagent: every dispatch needs a work order.",
    "Give `order` (inline) or `order_id` (existing). Minimum fields:",
    '  goal: one sentence with the done criterion',
    '  acceptance: [{ "claim": "…", "verify": { "kind": "command|grep|diff|repro", "spec": "…" } }]',
    '  writeSet: ["./relative/path/prefix"]   (empty array for read-only work)',
    '  risk: "low" | "normal" | "high"',
  ].join("\n");
}

/**
 * Validate the fields an order needs before dispatch.
 * @param {unknown} input - candidate order payload.
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateOrderInput(input) {
  const errors = [];
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["order must be an object"] };
  }
  const order = /** @type {Record<string, unknown>} */ (input);
  if (typeof order.goal !== "string" || order.goal.trim() === "") {
    errors.push('order.goal must be a non-empty string');
  }
  const acceptance = order.acceptance;
  if (!Array.isArray(acceptance) || acceptance.length === 0) {
    errors.push("order.acceptance must be a non-empty array");
  } else {
    acceptance.forEach((item, index) => {
      const at = `order.acceptance[${index}]`;
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`${at} must be an object`);
        return;
      }
      const claim = /** @type {Record<string, unknown>} */ (item);
      if (typeof claim.claim !== "string" || claim.claim.trim() === "") {
        errors.push(`${at}.claim must be a non-empty string`);
      }
      const verify = claim.verify;
      if (verify === null || typeof verify !== "object" || Array.isArray(verify)) {
        errors.push(`${at}.verify must be an object with kind and spec`);
        return;
      }
      const { kind, spec } = /** @type {Record<string, unknown>} */ (verify);
      if (kind !== "command" && kind !== "grep" && kind !== "diff" && kind !== "repro") {
        errors.push(`${at}.verify.kind must be one of command, grep, diff, repro`);
      }
      if (typeof spec !== "string" || spec.trim() === "") {
        errors.push(`${at}.verify.spec must be a non-empty string`);
      }
    });
  }
  const writeSet = order.writeSet;
  if (!Array.isArray(writeSet) || writeSet.some(entry => typeof entry !== "string" || entry.trim() === "")) {
    errors.push("order.writeSet must be an array of non-empty path prefixes ([] for read-only work)");
  }
  if (order.risk !== undefined && !RISKS.includes(/** @type {string} */ (order.risk))) {
    errors.push(`order.risk must be one of ${RISKS.join(", ")}`);
  }
  if (order.risk === undefined) {
    errors.push('order.risk is required: "low" | "normal" | "high"');
  }
  if (order.taskId !== undefined && (typeof order.taskId !== "string" || order.taskId.trim() === "")) {
    errors.push("order.taskId must be a non-empty string when present");
  }
  if (order.reviews !== undefined && (typeof order.reviews !== "string" || order.reviews.trim() === "")) {
    errors.push("order.reviews must be the reviewed order id when present");
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Validate a child's report.
 * @param {unknown} report - candidate report payload.
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateReport(report) {
  const errors = [];
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    return { ok: false, errors: ["report must be an object"] };
  }
  const value = /** @type {Record<string, unknown>} */ (report);
  if (value.status !== "complete" && value.status !== "blocked") {
    errors.push('report.status must be "complete" or "blocked"');
  }
  const verification = value.verification;
  if (!Array.isArray(verification) || verification.some(entry => typeof entry !== "string")) {
    errors.push("report.verification must be an array of strings");
  } else if (value.status === "complete" && verification.length === 0) {
    errors.push("report.verification must not be empty when status is complete");
  }
  if (value.commit !== undefined && typeof value.commit !== "string") {
    errors.push("report.commit must be a string when present");
  }
  if (value.verdict !== undefined && !VERDICTS.includes(value.verdict)) {
    errors.push(`report.verdict must be one of ${VERDICTS.join(", ")}`);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Build a fresh order in the `open` state.
 * @param {object} input - validated order payload.
 * @param {{ id: string, now?: number, parent: string, role?: string, model?: string }} context - identity.
 */
export function createOrder(input, context) {
  const now = context.now ?? Date.now();
  const order = /** @type {Record<string, any>} */ (input);
  return {
    id: context.id,
    revision: 1,
    parent: context.parent,
    state: "open",
    goal: order.goal.trim(),
    acceptance: order.acceptance.map(item => ({
      claim: item.claim.trim(),
      verify: { kind: item.verify.kind, spec: item.verify.spec.trim() },
    })),
    writeSet: [...order.writeSet],
    risk: order.risk,
    ...(order.taskId === undefined ? {} : { taskId: order.taskId }),
    ...(order.reviews === undefined ? {} : { reviews: order.reviews }),
    ...(context.base === undefined ? {} : { base: context.base }),
    ...(context.cwd === undefined ? {} : { cwd: context.cwd }),
    ...(context.role === undefined ? {} : { role: context.role }),
    ...(context.model === undefined ? {} : { model: context.model }),
    comments: [],
    nextCommentId: 1,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Apply a state transition, rejecting moves the machine does not allow.
 * @param {object} order - current order.
 * @param {string} next - target state.
 * @param {{ now?: number }} [options]
 */
export function transition(order, next, options = {}) {
  const allowed = TRANSITIONS[/** @type {keyof typeof TRANSITIONS} */ (order.state)] ?? [];
  if (!allowed.includes(next)) {
    throw new Error(`order ${order.id}: cannot move from ${order.state} to ${next}`);
  }
  return { ...order, state: next, revision: order.revision + 1, updatedAt: options.now ?? Date.now() };
}

/**
 * Append one comment. The thread is append-only: corrections are new comments.
 * @param {object} order - current order.
 * @param {{ author: string, kind: string, body: string, at?: number }} comment
 */
export function addComment(order, comment) {
  if (!COMMENT_KINDS.includes(comment.kind)) {
    throw new Error(`order ${order.id}: unknown comment kind "${comment.kind}"`);
  }
  if (typeof comment.body !== "string" || comment.body.trim() === "") {
    throw new Error(`order ${order.id}: comment body must be non-empty`);
  }
  const nextId = order.nextCommentId ?? (order.comments.at(-1)?.id ?? 0) + 1;
  const entry = {
    id: nextId,
    author: comment.author,
    kind: comment.kind,
    body: comment.body,
    at: comment.at ?? Date.now(),
  };
  return {
    ...order,
    comments: [...order.comments, entry],
    nextCommentId: nextId + 1,
    revision: order.revision + 1,
  };
}

/**
 * Attach a validated report. A report does not by itself finish the order:
 * the caller moves the state once the delivery gate passes.
 * @param {object} order - current order.
 * @param {object} report - validated report.
 */
export function attachReport(order, report) {
  const check = validateReport(report);
  if (!check.ok) throw new Error(`order ${order.id}: ${check.errors.join("; ")}`);
  return { ...order, report, revision: order.revision + 1 };
}

/**
 * Render the identity card a child receives as the first block of its prompt.
 * English, because it enters the model-visible prompt.
 * @param {object} order - the order.
 * @param {{ role?: string, model?: string, cwd?: string, unread?: number, file?: string }} seat - resolved dispatch facts.
 * @returns {string}
 */
export function renderCard(order, seat = {}) {
  const lines = [`ORDER ${order.id} (revision ${order.revision})`];
  const seatText = [seat.role ?? order.role ?? "role-less", seat.model ?? order.model].filter(Boolean).join(", ");
  lines.push(`Seat: ${seatText}${seat.cwd === undefined ? "" : `, cwd ${seat.cwd}`}`);
  lines.push(`Goal: ${order.goal}`);
  lines.push("Acceptance:");
  order.acceptance.forEach((item, index) => {
    lines.push(`  ${index + 1}. ${item.claim} — verify: ${item.verify.kind}: ${item.verify.spec}`);
  });
  lines.push(
    order.writeSet.length === 0
      ? "You may write: nothing (read-only work)."
      : `You may write: ${order.writeSet.join(", ")}.`,
  );
  if (order.taskId !== undefined) lines.push(`Team task: ${order.taskId}`);
  if (seat.file !== undefined) lines.push(`Order file: ${seat.file}`);
  lines.push(`If blocked: report QUESTION: or CONFLICT: to ${order.parent}, then stop.`);
  lines.push(`Post: ${seat.unread ?? 0} unread comment(s).`);
  lines.push(
    'Report back with {"status":"complete|blocked","commit","verification":[…],"open":[…],"decisions":[…]}' +
      (order.reviews === undefined ? "." : ' plus "verdict":"APPROVED|APPROVED_WITH_NOTES|CHANGES_REQUIRED|BLOCKED".'),
  );
  return lines.join("\n");
}

/**
 * One-line summary for board listings.
 * @param {object} order
 * @returns {string}
 */
export function summarize(order) {
  const last = order.comments.at(-1);
  const tail = last === undefined ? "" : ` · last: [${last.kind}] ${last.body.split("\n")[0]}`;
  return `${order.id} ${order.state} risk=${order.risk} ${order.goal}${tail}`;
}

/**
 * Reviews a finished order still needs.
 * @param {object} order - the order that reported complete.
 * @param {readonly object[]} allOrders - every order in the session.
 * @returns {{ required: number, present: number, missing: number }}
 */
export function reviewStatus(order, allOrders) {
  // A review order is itself a review: requiring reviews of it would never
  // bottom out.
  if (order.reviews !== undefined) return { required: 0, present: 0, missing: 0 };
  const required = REQUIRED_REVIEWS[order.risk] ?? 0;
  const present = allOrders.filter(candidate => {
    if (candidate.reviews !== order.id || candidate.state !== "done") return false;
    const verdict = candidate.report?.verdict;
    // A review that never stated a pass does not count: a count alone lets a
    // blocking review satisfy the requirement.
    return verdict === "APPROVED" || verdict === "APPROVED_WITH_NOTES";
  }).length;
  return { required, present, missing: Math.max(0, required - present) };
}

/**
 * Record the child a dispatch created. The field belongs to the model, so the
 * delivery gate can rely on it without a second convention.
 * @param {object} order
 * @param {string} childId
 * @param {{ now?: number }} [options]
 */
export function dispatch(order, childId, options = {}) {
  if (typeof childId !== "string" || childId.trim() === "") {
    throw new Error(`order ${order.id}: dispatch needs a child id`);
  }
  return { ...order, childId, revision: order.revision + 1, updatedAt: options.now ?? Date.now() };
}

/**
 * Changed paths that fall outside the order's write set. A path is in scope when
 * it equals a prefix or sits under it; an empty write set means read-only work.
 * @param {readonly string[]} changed - repository-relative paths.
 * @param {readonly string[]} writeSet - allowed prefixes.
 * @returns {string[]} the out-of-scope paths, in input order.
 */
export function scopeViolations(changed, writeSet) {
  const prefixes = writeSet.map(prefix => prefix.replace(/^\/+|\/+$/gu, "")).filter(prefix => prefix !== "");
  return changed.filter(path => {
    const normalised = path.replace(/^\/+|\/+$/gu, "");
    return !prefixes.some(prefix => normalised === prefix || normalised.startsWith(`${prefix}/`));
  });
}
