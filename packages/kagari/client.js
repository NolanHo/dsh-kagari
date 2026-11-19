/**
 * KAGARI browser presentation: elapsed timers for the blocking wait tools.
 *
 * `wait_for` and `wait_agent` use their own keyed Tool views. `job_output`
 * keeps the Host's card and receives a timer from a DOM decorator, because its
 * keyed cell is already occupied and no public row component exists to wrap.
 * The decorator falls back to the untouched Host card with a console warning
 * when the row, the call event, or the insertion point is unavailable.
 */

window.__ModuleLoader__.load({
  id: "dsh-kagari",
  factory(require) {
    const React = require("react");

    const NS = "kagari.wait";
    const ORDERS_NS = "kagari.orders";
    const zhOrders = {
      "view.orders": "工单",
      "orders.empty": "本会话还没有工单。派发时带上 order 就会出现在这里。",
      "orders.title": "工单",
      "orders.open": "待派发",
      "orders.working": "进行中",
      "orders.blocked": "已阻塞",
      "orders.done": "已完成",
      "orders.aborted": "已取消",
      "orders.risk": "风险",
      "orders.comments": "评论",
    };
    const enOrders = {
      "view.orders": "Orders",
      "orders.empty": "No work orders in this session yet. Dispatch with an order to see one here.",
      "orders.title": "Work orders",
      "orders.open": "open",
      "orders.working": "working",
      "orders.blocked": "blocked",
      "orders.done": "done",
      "orders.aborted": "aborted",
      "orders.risk": "risk",
      "orders.comments": "comments",
    };
    const WAIT_LIMIT_MS = 60_000;
    const WAIT_AGENT_LIMIT_MS = 3_600_000;
    const TIMER_ATTR = "data-kagari-wait-timer";
    const STYLE_ID = "kagari-wait-timer-styles";
    const JOB_TOOL = "job_output";

    const zh = {
      waitFor: "等待",
      wait: "等待",
      subagents: "个子会话",
      result: "结果",
      waiting: "等待中",
      waited: "已等待",
    };
    const en = {
      waitFor: "Wait for",
      wait: "Wait for",
      subagents: "subagent(s)",
      result: "Result",
      waiting: "Waiting",
      waited: "Waited",
    };

    function translated(t, key) {
      try {
        const value = typeof t === "function" ? t(key) : undefined;
        return typeof value === "string" && value !== "" ? value : key;
      } catch {
        return key;
      }
    }

    function callArguments(block) {
      if ("kind" in block) return block.call?.argsRaw ?? "";
      return block.argsRaw ?? "";
    }

    function parseArguments(block) {
      const raw = callArguments(block);
      if (raw === "") return {};
      try {
        const value = JSON.parse(raw);
        return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
      } catch {
        return {};
      }
    }

    function startedAtOf(block) {
      return "kind" in block ? (block.callTime ?? block.time) : block.time;
    }

    function formatClock(milliseconds) {
      const total = Math.max(0, Math.floor(milliseconds / 1_000));
      const hours = Math.floor(total / 3_600);
      const minutes = Math.floor((total % 3_600) / 60);
      const seconds = total % 60;
      const pair = (value) => String(value).padStart(2, "0");
      return hours > 0
        ? `${pair(hours)}:${pair(minutes)}:${pair(seconds)}`
        : `${pair(minutes)}:${pair(seconds)}`;
    }

    function formatElapsed(elapsedMs, limitMs) {
      const elapsed = formatClock(elapsedMs);
      return Number.isFinite(limitMs) && limitMs > 0
        ? `${elapsed} / ${formatClock(limitMs)}`
        : elapsed;
    }

    function waitLimit(toolName, args, hasArguments) {
      if (!hasArguments) return undefined;
      if (toolName !== "wait_for" && toolName !== "wait_agent") return undefined;
      if (args.timeout_ms === 0) return undefined;
      const limit = toolName === "wait_agent" ? WAIT_AGENT_LIMIT_MS : WAIT_LIMIT_MS;
      return typeof args.timeout_ms === "number" &&
        Number.isFinite(args.timeout_ms) &&
        args.timeout_ms > 0
        ? Math.min(args.timeout_ms, limit)
        : limit;
    }

    function useNow(active) {
      const [now, setNow] = React.useState(() => Date.now());
      React.useEffect(() => {
        if (!active) return undefined;
        const timer = setInterval(() => setNow(Date.now()), 1_000);
        return () => clearInterval(timer);
      }, [active]);
      return now;
    }

    /** Inline elapsed display shared by the two keyed rows. */
    function Timer({ startedAt, endedAt, limit, t }) {
      const active = endedAt === undefined;
      const now = useNow(active);
      const elapsed = (active ? now : endedAt) - startedAt;
      return React.createElement(
        "span",
        {
          className: "kagari-wait-timer",
          "data-kagari-wait-timer": "",
          "data-settled": active ? undefined : "",
          "aria-label": translated(t, active ? "waiting" : "waited"),
        },
        active ? formatElapsed(elapsed, limit) : formatClock(elapsed),
      );
    }

    function conditionDetail(condition) {
      if (condition === null || typeof condition !== "object") return "";
      if (typeof condition.path === "string") return condition.path;
      if (typeof condition.command === "string") return condition.command;
      if (typeof condition.pid === "number") return `pid ${condition.pid}`;
      if (typeof condition.ms === "number") return `${condition.ms}ms`;
      return "";
    }

    function toolTitle(toolName, args, t) {
      if (toolName === "wait_for") {
        const condition = args.condition;
        const kind =
          condition !== null && typeof condition === "object" && typeof condition.kind === "string"
            ? condition.kind
            : "condition";
        const detail = conditionDetail(condition);
        return `${translated(t, "waitFor")} ${kind}${detail === "" ? "" : `: ${detail}`}`;
      }
      if (toolName === "wait_agent") {
        const count = Array.isArray(args.agent_id)
          ? args.agent_id.length
          : typeof args.agent_id === "string"
            ? 1
            : 0;
        return `${translated(t, "wait")} ${count} ${translated(t, "subagents")}`;
      }
      return toolName;
    }

    function resultText(block) {
      if (!("kind" in block)) return "";
      const parts = [];
      for (const content of block.content ?? []) {
        if (content?.type === "text" && typeof content.text === "string") {
          parts.push(content.text);
          continue;
        }
        try {
          parts.push(JSON.stringify(content, null, 2));
        } catch {
          // A non-serializable display block is omitted rather than breaking the row.
        }
      }
      return parts.join("\n");
    }

    function WaitRow({ toolName, block, t }) {
      const args = parseArguments(block);
      const hasArguments = callArguments(block) !== "";
      const startedAt = startedAtOf(block);
      const endedAt = "kind" in block ? block.time : undefined;
      const waiting = true;
      const limit = waiting ? waitLimit(toolName, args, hasArguments) : undefined;
      const output = resultText(block);
      return React.createElement(
        "div",
        { className: "kagari-wait-row" },
        React.createElement(
          "div",
          { className: "kagari-wait-head" },
          React.createElement(
            "span",
            { className: "kagari-wait-title" },
            toolTitle(toolName, args, t),
          ),
          waiting ? React.createElement(Timer, { startedAt, endedAt, limit, t }) : null,
        ),
        output === ""
          ? null
          : React.createElement(
              "details",
              { className: "kagari-wait-details" },
              React.createElement("summary", null, translated(t, "result")),
              React.createElement("pre", { className: "kagari-wait-output" }, output),
            ),
      );
    }

    function installStyles() {
      if (typeof document === "undefined" || document.getElementById(STYLE_ID) !== null) return;
      try {
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = [
          ".kagari-wait-row{display:flex;flex-direction:column;gap:4px;min-width:0}",
          ".kagari-wait-head{display:flex;align-items:baseline;gap:8px;min-width:0}",
          ".kagari-wait-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
          ".kagari-wait-timer{margin-left:auto;color:var(--dsw-text-secondary,inherit);font-size:12px;font-variant-numeric:tabular-nums;opacity:.8;white-space:nowrap}",
          ".kagari-wait-timer[data-settled]{opacity:.55}",
          ".kagari-wait-details{margin:0}",
          ".kagari-wait-output{margin:0;max-height:320px;overflow:auto;padding:8px;border-radius:6px;background:var(--dsw-surface-sunken,rgba(127,127,127,.08));font-family:var(--dsw-font-mono,monospace);font-size:12px;white-space:pre-wrap}",
        ].join("");
        document.head.append(style);
      } catch (error) {
        console.warn(`kagari wait timer: style injection failed: ${String(error)}`);
      }
    }

    /** Read the paired tool/call event from the Session's loaded window. */
    function findJobCall(sessions, sessionId, callId) {
      try {
        const binding = sessions?.binding?.(sessionId);
        const entries = binding?.eventSource?.getSnapshot?.().entries;
        if (!Array.isArray(entries)) return undefined;
        for (const entry of entries) {
          if (entry?.type !== "event") continue;
          const event = entry.event;
          if (
            event?.type === "tool/call" &&
            String(event.data?.callId) === callId &&
            event.data?.name === JOB_TOOL
          ) {
            return event;
          }
        }
      } catch {
        // A missing or replaced Session binding falls back to first observation.
      }
      return undefined;
    }

    function jobWaitArguments(call) {
      if (call === undefined) return undefined;
      try {
        const value = JSON.parse(call.data.arguments);
        return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
      } catch {
        return {};
      }
    }

    function jobTimeout(args) {
      if (args?.wait !== true) return null;
      return typeof args.timeout_ms === "number" &&
        Number.isFinite(args.timeout_ms) &&
        args.timeout_ms > 0
        ? Math.min(args.timeout_ms, WAIT_LIMIT_MS)
        : WAIT_LIMIT_MS;
    }

    /**
     * Keep the Host's `job_output` card and append a timer to its row.
     * Any unavailable input leaves the card untouched and warns once per call.
     */
    function installJobTimers(ctx, t) {
      if (typeof document === "undefined" || document.body === null) return () => {};
      if (typeof MutationObserver !== "function") {
        console.warn(
          "kagari wait timer: MutationObserver is unavailable; leaving Host cards unchanged",
        );
        return () => {};
      }
      const timers = new Map();
      const callCache = new Map();
      const warned = new Set();
      const scheduleFrame =
        typeof requestAnimationFrame === "function"
          ? (callback) => requestAnimationFrame(callback)
          : (callback) => setTimeout(callback, 0);

      function warnOnce(callId, message) {
        if (warned.has(callId)) return;
        warned.add(callId);
        console.warn(`kagari wait timer: ${message}`);
      }

      function cachedCall(sessionId, callId) {
        const key = `${sessionId}\u0000${callId}`;
        if (callCache.has(key)) return callCache.get(key);
        const call = findJobCall(ctx.sessions, sessionId, callId);
        if (call !== undefined) callCache.set(key, call);
        return call;
      }

      function timerTarget(row) {
        const tool = row.querySelector(`[data-tool="${JOB_TOOL}"]`);
        if (tool === null) return undefined;
        return { tool, host: tool.querySelector("[data-disclosure-header]") };
      }

      function appendTimer(host, callId) {
        const existing = host.querySelector(`[${TIMER_ATTR}]`);
        if (existing !== null) return existing;
        try {
          const timer = document.createElement("span");
          timer.setAttribute(TIMER_ATTR, "");
          timer.className = "kagari-wait-timer";
          timer.setAttribute("aria-label", translated(t, "waiting"));
          host.append(timer);
          return timer;
        } catch {
          warnOnce(
            callId,
            "could not append the job_output timer; leaving the Host card unchanged",
          );
          return null;
        }
      }

      function removeTimer(callId) {
        const timer = timers.get(callId);
        if (timer === undefined) return;
        timer.el.remove();
        timers.delete(callId);
      }

      function setTimerText(el, startedAt, limit, now) {
        const text = formatElapsed(now - startedAt, limit);
        if (el.textContent !== text) el.textContent = text;
      }

      function refresh() {
        const now = Date.now();
        for (const [callId, timer] of timers) {
          if (!timer.el.isConnected) {
            timers.delete(callId);
            continue;
          }
          setTimerText(timer.el, timer.startedAt, timer.limit, now);
        }
      }

      function scanRows() {
        const present = new Set();
        for (const row of document.querySelectorAll("[data-chat-call-id]")) {
          const target = timerTarget(row);
          if (target === undefined) continue;
          const callId = row.getAttribute("data-chat-call-id");
          if (callId === null || callId === "") continue;
          if (target.host === null) {
            warnOnce(callId, "tool row header is unavailable; leaving the Host card unchanged");
            continue;
          }
          const state = target.tool.getAttribute("data-state");
          if (state !== "running" && state !== "preparing") {
            removeTimer(callId);
            continue;
          }
          const sessionId = row
            .closest("[data-conversation-session]")
            ?.getAttribute("data-conversation-session");
          if (sessionId === null || sessionId === undefined) {
            warnOnce(callId, "no conversation session marker; leaving the Host card unchanged");
            continue;
          }
          const call = cachedCall(sessionId, callId);
          const args = jobWaitArguments(call);
          if (args !== undefined && args.wait !== true) {
            removeTimer(callId);
            continue;
          }
          let startedAt;
          let limit;
          if (call !== undefined) {
            startedAt = call.time;
            limit = jobTimeout(args);
          } else {
            const previous = timers.get(callId);
            startedAt = previous?.startedAt ?? Date.now();
            limit = previous?.limit;
            warnOnce(
              callId,
              "call event is outside the loaded window; timing starts at first observation",
            );
          }
          if (!Number.isFinite(startedAt)) {
            warnOnce(callId, "call start time is unavailable; leaving the Host card unchanged");
            continue;
          }
          const timer = appendTimer(target.host, callId);
          if (timer === null) continue;
          timers.set(callId, { el: timer, startedAt, limit });
          present.add(callId);
          setTimerText(timer, startedAt, limit, Date.now());
        }
        for (const callId of timers.keys()) {
          if (!present.has(callId)) removeTimer(callId);
        }
      }

      function scan() {
        try {
          scanRows();
        } catch (error) {
          warnOnce("scan", `timer scan failed: ${String(error)}; leaving Host cards unchanged`);
        }
      }

      let scheduled = false;
      function schedule() {
        if (scheduled) return;
        scheduled = true;
        scheduleFrame(() => {
          scheduled = false;
          scan();
        });
      }

      const observer = new MutationObserver((mutations) => {
        const relevant = mutations.some((mutation) => {
          if (mutation.type === "attributes") return true;
          return [...mutation.addedNodes, ...mutation.removedNodes].some((node) => {
            if (node.nodeType !== 1) return false;
            const selector =
              '[data-chat-call-id],[data-tool="job_output"],[data-kagari-wait-timer]';
            return node.matches(selector) || node.querySelector(selector) !== null;
          });
        });
        if (relevant) schedule();
      });
      try {
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["data-state"],
        });
      } catch (error) {
        console.warn(
          `kagari wait timer: observer setup failed: ${String(error)}; leaving Host cards unchanged`,
        );
        observer.disconnect();
        return () => {};
      }
      const interval = setInterval(refresh, 1_000);
      scan();
      return () => {
        observer.disconnect();
        clearInterval(interval);
        for (const timer of timers.values()) timer.el.remove();
        timers.clear();
        document.getElementById(STYLE_ID)?.remove();
      };
    }

    /**
     * Rebuild the orders a session's log carries. The client cannot read the
     * plugin's files, so the conversation's own tool traffic is the source:
     * a `subagent` call carrying an inline order, the result that names its id,
     * comments, and `order_list` snapshots.
     * @param {readonly any[]} entries - session event entries.
     * @returns {ReadonlyArray<any>}
     */
    function buildOrders(entries) {
      /** @type {Map<string, any>} */
      const orders = new Map();
      /** @type {Map<string, any>} */
      const pendingByCall = new Map();
      const parse = (text) => {
        try {
          return JSON.parse(text);
        } catch {
          return undefined;
        }
      };
      const textOfMessage = (message) => {
        const content = message?.content;
        if (!Array.isArray(content)) return "";
        return content
          .filter((block) => block?.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join("\n");
      };
      for (const entry of entries) {
        if (entry?.type !== "event") continue;
        const event = entry.event;
        if (event?.type === "tool/call") {
          const name = event.data?.name;
          const args = parse(event.data?.arguments ?? "{}") ?? {};
          // 旧会话里持久化的事件仍带着改名前的工具名；渲染不能因此丢卡片。
          if (
            (name === "subagent" || name === "spawn") &&
            args.order !== null &&
            typeof args.order === "object"
          ) {
            const placeholder = {
              id: event.data.callId,
              goal: String(args.order.goal ?? ""),
              risk: String(args.order.risk ?? ""),
              state: "open",
              comments: [],
              startedAt: event.time,
            };
            pendingByCall.set(event.data.callId, placeholder);
            orders.set(placeholder.id, placeholder);
            continue;
          }
          if (name === "order_comment" && typeof args.order_id === "string") {
            const order = orders.get(args.order_id);
            if (order !== undefined) {
              order.comments.push({
                kind: String(args.kind ?? "note"),
                body: String(args.body ?? ""),
              });
            }
            continue;
          }
          if (name === "order_state" && typeof args.order_id === "string") {
            const order = orders.get(args.order_id);
            if (order !== undefined && typeof args.action === "string") {
              order.state =
                args.action === "abort"
                  ? "aborted"
                  : args.action === "block"
                    ? "blocked"
                    : "working";
            }
            continue;
          }
          if ((name === "subagent" || name === "spawn") && typeof args.order_id === "string") {
            const order = orders.get(args.order_id);
            if (order !== undefined) order.state = "working";
            continue;
          }
          continue;
        }
        if (event?.type !== "tool/result") continue;
        const message = event.data?.message;
        const callId = message?.callId;
        if (typeof callId !== "string") continue;
        const text = textOfMessage(message);
        const call = pendingByCall.get(callId);
        if (call !== undefined) {
          const result = parse(text);
          if (result !== null && typeof result === "object" && typeof result.orderId === "string") {
            orders.delete(call.id);
            call.id = result.orderId;
            if (typeof result.orderState === "string") call.state = result.orderState;
            orders.set(call.id, call);
          }
          pendingByCall.delete(callId);
          continue;
        }
        const listed = parse(text);
        if (listed !== null && typeof listed === "object" && Array.isArray(listed.orders)) {
          for (const row of listed.orders) {
            if (row === null || typeof row !== "object" || typeof row.id !== "string") continue;
            const existing = orders.get(row.id) ?? { id: row.id, comments: [] };
            orders.set(row.id, {
              ...existing,
              goal: String(row.goal ?? existing.goal ?? ""),
              risk: String(row.risk ?? existing.risk ?? ""),
              state: String(row.state ?? existing.state ?? "open"),
              unread: Number(row.unread ?? 0),
              ...(Array.isArray(row.acceptance) ? { acceptance: row.acceptance.map(String) } : {}),
              ...(typeof row.verdict === "string" ? { verdict: row.verdict } : {}),
              comments: Array.isArray(row.comments)
                ? row.comments.map((comment) => ({
                    kind: String(comment.kind ?? "note"),
                    body: String(comment.body ?? ""),
                  }))
                : existing.comments,
            });
          }
        }
      }
      return [...orders.values()];
    }

    /**
     * The read-only orders view. It polls the session's event source because the
     * plugin's own state lives in files the browser cannot reach.
     * @param {{ sessionId: string, sessions: any, t: (key: string) => string }} props
     */
    function OrdersView(props) {
      const { sessionId, sessions, t } = props;
      const React = require("react");
      const [rows, setRows] = React.useState([]);
      React.useEffect(() => {
        const read = () => {
          try {
            const binding = sessions?.binding?.(sessionId);
            const entries = binding?.eventSource?.getSnapshot?.().entries;
            setRows(Array.isArray(entries) ? buildOrders(entries) : []);
          } catch {
            setRows([]);
          }
        };
        read();
        const timer = setInterval(read, 1500);
        return () => clearInterval(timer);
      }, [sessionId, sessions]);
      if (rows.length === 0) {
        return React.createElement(
          "div",
          { style: { padding: "16px", opacity: 0.7, fontSize: "13px" } },
          t("orders.empty"),
        );
      }
      return React.createElement(
        "div",
        { style: { padding: "12px 16px", display: "grid", gap: "10px" } },
        React.createElement(
          "div",
          { style: { fontSize: "13px", opacity: 0.7 } },
          t("orders.title"),
        ),
        ...rows.map((row) =>
          React.createElement(
            "div",
            {
              key: row.id,
              style: {
                border: "1px solid rgba(127,127,127,0.25)",
                borderRadius: "8px",
                padding: "10px 12px",
                display: "grid",
                gap: "6px",
              },
            },
            React.createElement(
              "div",
              { style: { display: "flex", gap: "8px", alignItems: "baseline" } },
              React.createElement("code", { style: { fontSize: "12px" } }, row.id),
              React.createElement(
                "span",
                { style: { fontSize: "12px", fontWeight: 600 } },
                t(`orders.${row.state}`) ?? row.state,
              ),
              row.risk === ""
                ? null
                : React.createElement(
                    "span",
                    { style: { fontSize: "11px", opacity: 0.7 } },
                    `${t("orders.risk")}: ${row.risk}`,
                  ),
            ),
            React.createElement("div", { style: { fontSize: "13px" } }, row.goal),
            row.verdict === undefined
              ? null
              : React.createElement(
                  "div",
                  { style: { fontSize: "12px", opacity: 0.8 } },
                  `verdict: ${row.verdict}`,
                ),
            (row.acceptance ?? []).length === 0
              ? null
              : React.createElement(
                  "div",
                  { style: { fontSize: "12px", opacity: 0.85, display: "grid", gap: "2px" } },
                  ...row.acceptance.map((line, index) =>
                    React.createElement("div", { key: `${row.id}-a${index}` }, `• ${line}`),
                  ),
                ),
            row.comments.length === 0
              ? null
              : React.createElement(
                  "div",
                  { style: { fontSize: "12px", opacity: 0.8, display: "grid", gap: "2px" } },
                  ...row.comments
                    .slice(-5)
                    .map((comment, index) =>
                      React.createElement(
                        "div",
                        { key: `${row.id}-c${index}` },
                        `[${comment.kind}] ${comment.body}`,
                      ),
                    ),
                ),
          ),
        ),
      );
    }

    return {
      inject: ["slots", "locale", "sessions"],
      __viewModel: { buildOrders },
      apply(ctx) {
        installStyles();
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), "kagari: wait-timer locale");
        // Work orders: a read-only view beside the conversation, derived from
        // the session's own tool traffic (the plugin's files are host-side).
        ctx.effect(
          () => ctx.locale.register(ORDERS_NS, { zh: zhOrders, en: enOrders }),
          "kagari: orders locale",
        );
        const tOrders = ctx.locale.bind(ORDERS_NS);
        ctx.slots.inject("conversation.view", () =>
          ctx.slots.register(
            {
              name: "conversation.view",
              id: "kagari-orders",
              order: 40,
              locale: ORDERS_NS,
              label: () => tOrders("view.orders"),
              inject: (sessionId) => ({ sessionId, sessions: ctx.sessions, t: tOrders }),
            },
            OrdersView,
          ),
        );
        ctx.slots.inject("tool.call.toolview", () =>
          ctx.slots.register({ name: "tool.call.toolview", key: "wait_for", locale: NS }, WaitRow),
        );
        ctx.slots.inject("tool.call.toolview", () =>
          ctx.slots.register(
            { name: "tool.call.toolview", key: "wait_agent", locale: NS },
            WaitRow,
          ),
        );
        ctx.effect(
          () => installJobTimers(ctx, ctx.locale.bind(NS)),
          "kagari: job_output wait timer",
        );
      },
    };
  },
});
