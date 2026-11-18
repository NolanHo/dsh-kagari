/**
 * File-backed order store.
 *
 * A plugin outside the host repository cannot append `plugin:` records — the
 * helper lives in the host's session package, which the preset does not
 * resolve — so the durable record is one JSON file per order under the DSH
 * home. Writes are atomic (temp file + rename) so a crash cannot leave a
 * half-written order behind, and reads are cached in memory per session.
 */

import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { createOrder, transition, addComment, attachReport } from "./order.js";

/**
 * Root directory for order files.
 * @param {string} [base] - override for tests.
 * @returns {string}
 */
export function ordersRoot(base) {
  return base ?? join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "kagari", "orders");
}

/**
 * @param {string} sessionId
 * @param {string} [base]
 */
export function sessionOrderDir(sessionId, base) {
  return join(ordersRoot(base), encodeURIComponent(sessionId));
}

/**
 * Create a store over an explicit directory (used when a child holds the order
 * file path from its identity card).
 * @param {{ dir: string, now?: () => number }} options
 */
export function createOrderStoreAt(options) {
  return createStore(options.dir, options.now);
}

/**
 * Create a store scoped to one session.
 * @param {{ sessionId: string, base?: string, now?: () => number }} options
 */
/** One write queue per directory, shared by every store instance in the process. */
const queues = new Map();

/**
 * @param {string} dir
 * @returns {{ then: (onFulfilled?: any, onRejected?: any) => Promise<any>, set: (value: Promise<any>) => void }}
 */
function queueFor(dir) {
  let entry = queues.get(dir);
  if (entry === undefined) {
    entry = { tail: Promise.resolve() };
    queues.set(dir, entry);
  }
  const held = entry;
  return {
    then(onFulfilled, onRejected) {
      return held.tail.then(onFulfilled, onRejected);
    },
    set(value) {
      held.tail = value.then(
        () => undefined,
        () => undefined,
      );
    },
  };
}

export function createOrderStore(options) {
  return createStore(sessionOrderDir(options.sessionId, options.base), options.now);
}

/**
 * @param {string} dir
 * @param {(() => number) | undefined} [nowFn]
 */
function createStore(dir, nowFn) {
  const now = nowFn ?? (() => Date.now());
  /** @type {Map<string, object>} */
  const cache = new Map();
  let loaded = false;

  async function ensureDir() {
    await mkdir(dir, { recursive: true });
  }

  async function loadAll(force = false) {
    if (loaded && !force) return;
    loaded = true;
    let entries;
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        const text = await readFile(join(dir, entry), "utf8");
        const order = JSON.parse(text);
        if (typeof order?.id === "string") cache.set(order.id, order);
      } catch {
        // A corrupt file is skipped, not fatal: the caller still sees the rest.
      }
    }
  }

  /** Serializes read-modify-write pairs inside this process. */
  const queue = queueFor(dir);

  async function save(order) {
    await ensureDir();
    const target = join(dir, `${basename(String(order.id))}.json`);
    const temp = join(dir, `.${order.id}.${randomUUID()}.tmp`);
    await writeFile(temp, `${JSON.stringify(order, null, 2)}\n`, "utf8");
    await rename(temp, target);
    cache.set(order.id, order);
    return order;
  }

  return {
    dir,

    /** @returns {Promise<object[]>} */
    async list() {
      // Orders are written by more than one store instance in this process (the
      // dispatcher's plugin store and a child's file-scoped store), so every
      // read re-reads the directory instead of trusting the cache.
      await loadAll(true);
      return [...cache.values()].sort((a, b) => a.createdAt - b.createdAt);
    },

    /**
     * @param {string} id
     * @returns {Promise<object | undefined>}
     */
    async get(id) {
      await loadAll(true);
      return cache.get(id);
    },

    /**
     * Create an order in the `open` state.
     * @param {object} input - validated payload.
     * @param {{ parent: string, role?: string, model?: string }} context
     */
    async create(input, context) {
      await loadAll();
      const id = `W-${new Date(now()).toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 6)}`;
      const order = createOrder(input, { ...context, id, now: now() });
      return save(order);
    },

    /**
     * Apply a mutation to an order and persist it.
     * @param {string} id
     * @param {(order: object) => object} mutate
     */
    async update(id, mutate) {
      // Read-modify-write must start from disk: a cached snapshot may already be
      // behind a write from another store instance, and saving it would drop that
      // write (a lost comment or a reused comment id).
      const run = async () => {
        await loadAll(true);
        const current = cache.get(id);
        if (current === undefined) throw new Error(`order ${id}: not found`);
        return save(mutate(current));
      };
      const next = queue.then(run, run);
      queue.set(next);
      return next;
    },

    /**
     * Move an order to another state, optionally recording facts with the move.
     * @param {string} id
     * @param {string} next
     * @param {object} [patch] - fields to set alongside the transition.
     */
    async transition(id, next, patch = {}) {
      return this.update(id, order => transition({ ...order, ...patch }, next, { now: now() }));
    },

    /** Append one comment to the thread. */
    async comment(id, comment) {
      return this.update(id, order => addComment(order, { ...comment, at: now() }));
    },

    /**
     * Comments the given reader has not seen yet.
     * @param {string} id
     * @param {string} reader - session id of the reader.
     */
    async unread(id, reader) {
      const order = await this.get(id);
      if (order === undefined) return 0;
      const marks = await readMarks(dir);
      const seen = marks[reader] ?? 0;
      return order.comments.filter(comment => comment.id > seen && comment.author !== reader).length;
    },

    /**
     * Record that a reader has seen the thread up to its latest comment.
     * @param {string} id
     * @param {string} reader
     */
    async markRead(id, reader) {
      const order = await this.get(id);
      if (order === undefined) return;
      const marks = await readMarks(dir);
      marks[reader] = order.comments.at(-1)?.id ?? 0;
      const target = join(dir, "reads.json");
      const temp = join(dir, `.reads.${randomUUID()}.tmp`);
      await writeFile(temp, `${JSON.stringify(marks, null, 2)}\n`, "utf8");
      await rename(temp, target);
    },

    /** Attach a child report. */
    async report(id, report) {
      return this.update(id, order => attachReport(order, report));
    },
  };
}

/**
 * @param {string} dir
 * @returns {Promise<Record<string, number>>}
 */
async function readMarks(dir) {
  try {
    return JSON.parse(await readFile(join(dir, "reads.json"), "utf8"));
  } catch {
    return {};
  }
}
