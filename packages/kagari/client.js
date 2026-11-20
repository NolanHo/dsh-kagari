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
    const WAIT_LIMIT_MS = 60_000;
    const WAIT_AGENT_LIMIT_MS = 3_600_000;
    const TIMER_ATTR = "data-kagari-wait-timer";
    const STYLE_ID = "kagari-wait-timer-styles";
    const COMPOSER_STYLE_ID = "kagari-composer-styles";
    const JOB_TOOL = "job_output";

    const zh = {
      waitFor: "等待",
      wait: "等待",
      subagents: "个子会话",
      waiting: "等待中",
      waited: "已等待",
    };
    const en = {
      waitFor: "Wait for",
      wait: "Wait for",
      subagents: "subagent(s)",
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

    /**
     * Standard leading glyph for the two wait rows. Keeping the row's icon
     * inline avoids importing the Tool package's private presentation layer.
     */
    function waitIcon(toolName) {
      const common = {
        viewBox: "0 0 16 16",
        width: 14,
        height: 14,
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.25,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
      };
      if (toolName === "wait_for") {
        return React.createElement(
          "svg",
          common,
          React.createElement("circle", { cx: 8, cy: 8, r: 5.5 }),
          React.createElement("path", { d: "M8 5v3l2 1.25" }),
        );
      }
      return React.createElement(
        "svg",
        common,
        React.createElement("circle", { cx: 5.5, cy: 5.5, r: 2.2 }),
        React.createElement("path", { d: "M1.8 13.2c0-2.05 1.65-3.7 3.7-3.7s3.7 1.65 3.7 3.7" }),
        React.createElement("circle", { cx: 11, cy: 6.5, r: 1.7 }),
        React.createElement("path", {
          d: "M8.9 12.9c.2-1.7 1.1-2.8 2.8-2.8 1.5 0 2.5 1.1 2.5 2.8",
        }),
      );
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
      const head = (tag) =>
        React.createElement(
          tag,
          {
            className:
              tag === "span" ? "kagari-wait-head kagari-wait-head-plain" : "kagari-wait-head",
          },
          React.createElement(
            "span",
            { className: "kagari-wait-icon", "aria-hidden": "true" },
            waitIcon(toolName),
          ),
          React.createElement(
            "span",
            { className: "kagari-wait-title" },
            toolTitle(toolName, args, t),
          ),
          waiting ? React.createElement(Timer, { startedAt, endedAt, limit, t }) : null,
        );
      return output === ""
        ? React.createElement("div", { className: "kagari-wait-row" }, head("span"))
        : React.createElement(
            "details",
            { className: "kagari-wait-row" },
            head("summary"),
            React.createElement("pre", { className: "kagari-wait-output" }, output),
          );
    }

    function installStyles() {
      if (typeof document === "undefined" || document.getElementById(STYLE_ID) !== null) return;
      try {
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = [
          ".kagari-wait-row{display:flex;flex-direction:column;gap:4px;min-width:0}",
          ".kagari-wait-head{display:flex;align-items:center;gap:8px;min-width:0;cursor:pointer;list-style:none}",
          ".kagari-wait-head::-webkit-details-marker{display:none}",
          ".kagari-wait-head-plain{cursor:default}",
          ".kagari-wait-head-plain::before{display:none}",
          ".kagari-wait-head::before{content:'›';width:12px;flex:none;font-size:14px;line-height:1;opacity:.55;transition:transform .12s ease}",
          ".kagari-wait-row[open]>.kagari-wait-head::before{transform:rotate(90deg)}",
          ".kagari-wait-icon{display:inline-flex;flex:none;opacity:.75}",
          ".kagari-wait-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
          ".kagari-wait-timer{margin-left:auto;color:var(--dsw-text-secondary,inherit);font-size:12px;font-variant-numeric:tabular-nums;opacity:.8;white-space:nowrap}",
          ".kagari-wait-timer[data-settled]{opacity:.55}",
          ".kagari-wait-output{margin:0;max-height:320px;overflow:auto;padding:8px;border-radius:6px;background:var(--dsw-surface-sunken,rgba(127,127,127,.08));font-family:var(--dsw-font-mono,monospace);font-size:12px;white-space:pre-wrap}",
        ].join("");
        document.head.append(style);
      } catch (error) {
        console.warn(`kagari wait timer: style injection failed: ${String(error)}`);
      }
    }

    /**
     * Compact the better-goal strip on phones: the collapsed strip keeps the
     * phase, round chip and actions, while the objective text moves behind the
     * existing chevron. The selector outranks the plugin's own container rules,
     * which otherwise stack the objective and actions into two rows.
     */
    function installComposerStyles() {
      if (typeof document === "undefined" || document.getElementById(COMPOSER_STYLE_ID) !== null) {
        return () => {};
      }
      try {
        const style = document.createElement("style");
        style.id = COMPOSER_STYLE_ID;
        style.textContent = [
          "@media (max-width: 640px), (pointer: coarse) {",
          '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-bar{flex-wrap:nowrap;gap:6px;min-height:34px;padding:3px 4px 3px 8px}',
          '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-goalMain{flex:1 1 auto;flex-basis:auto;flex-direction:row;align-items:center;gap:6px;min-width:0}',
          '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-goalStatus{flex:0 1 auto;flex-wrap:nowrap;gap:6px;min-width:0}',
          '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-objective{flex:none;width:24px;min-height:24px;padding:0;justify-content:center}',
          '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-bar[data-expanded="false"] .dbg-objectiveText{display:none}',
          '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-actions{margin-left:0;gap:0}',
          '.dbg-dock[data-goal-bar="dsh-better-goal"] .dbg-iconBtn{width:30px;height:30px;min-height:30px}',
          "}",
        ].join("");
        document.head.append(style);
        return () => style.remove();
      } catch (error) {
        console.warn(`kagari composer: style injection failed: ${String(error)}`);
        return () => {};
      }
    }

    /** Insert a line break without letting the composer submit its draft. */
    function insertComposerLineBreak(input) {
      try {
        if (document.execCommand("insertLineBreak")) return;
      } catch {
        // Fall through to a range insertion when execCommand is unavailable.
      }
      const selection = document.getSelection?.();
      if (selection === null || selection === undefined || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      if (!input.contains(range.commonAncestorContainer)) return;
      range.deleteContents();
      const lineBreak = document.createElement("br");
      range.insertNode(lineBreak);
      range.setStartAfter(lineBreak);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      try {
        input.dispatchEvent(new Event("input", { bubbles: true }));
      } catch {
        // A synthetic input event is only a reconciliation hint.
      }
    }

    /** Click the composer's primary action unless it is the Stop button. */
    function clickComposerSend(input) {
      const card = input.closest("[data-composer-card]");
      if (card === null) return;
      const buttons = card.querySelectorAll("button");
      const button = buttons[buttons.length - 1];
      if (button === undefined || button.disabled) return;
      if (button.hasAttribute("aria-haspopup")) return;
      // The Stop control is the only primary action drawn with a square glyph.
      if (button.querySelector("svg rect") !== null) return;
      button.click();
    }

    /** Whether a visible command/mention/menu surface currently owns Enter. */
    function hasOpenComposerMenu() {
      if (typeof document.querySelectorAll !== "function") return false;
      for (const menu of document.querySelectorAll('[role="listbox"],[role="menu"]')) {
        const rect = menu.getBoundingClientRect?.();
        if (rect !== undefined && rect.width > 0 && rect.height > 0) return true;
      }
      return false;
    }

    /**
     * Composer keyboard policy: Enter inserts a line break, while Cmd/Ctrl+Enter
     * sends. The capture listener runs before Lexical's composer keymap, so the
     * Host's Enter submit and accelerated-steer gesture never fire. Mobile
     * keyboards use the same path; the Send button stays the tap target.
     */
    function installComposerKeys() {
      if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
        return () => {};
      }
      let composingUntil = 0;
      const compositionTarget = (event) => event.target?.closest?.("[data-composer-input]");
      const onCompositionStart = (event) => {
        if (compositionTarget(event) !== null && compositionTarget(event) !== undefined) {
          composingUntil = Number.POSITIVE_INFINITY;
        }
      };
      const onCompositionEnd = (event) => {
        if (compositionTarget(event) !== null && compositionTarget(event) !== undefined) {
          composingUntil = Date.now() + 10;
        }
      };
      const onKeyDown = (event) => {
        if (event.key !== "Enter" || event.defaultPrevented) return;
        const target = event.target;
        if (target === null || target === undefined || typeof target.closest !== "function") return;
        const input = target.closest("[data-composer-input]");
        if (input === null || input.isConnected === false) return;
        if (input.getAttribute("contenteditable") !== "true") return;
        if (
          event.isComposing ||
          event.keyCode === 229 ||
          input.hasAttribute("data-composer-composing") ||
          Date.now() < composingUntil
        )
          return;
        if (event.altKey || event.getModifierState?.("AltGraph")) return;
        // Shift+Enter remains the Host's native line break.
        if (event.shiftKey) return;
        // An open command/mention/menu surface owns Enter's selection step.
        if (hasOpenComposerMenu()) return;
        if (event.metaKey || event.ctrlKey) {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (!event.repeat) clickComposerSend(input);
          return;
        }
        // Let the Host's keymap see Shift+Enter: its Enter handler then leaves
        // the native line break alone instead of submitting the draft.
        try {
          Object.defineProperty(event, "shiftKey", { configurable: true, value: true });
          // Lexical's keymap inserts the break for Shift+Enter; suppressing the
          // browser default keeps that one break from being duplicated.
          event.preventDefault();
        } catch {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (!event.repeat) insertComposerLineBreak(input);
        }
      };
      document.addEventListener("compositionstart", onCompositionStart, true);
      document.addEventListener("compositionend", onCompositionEnd, true);
      document.addEventListener("keydown", onKeyDown, true);
      return () => {
        document.removeEventListener("compositionstart", onCompositionStart, true);
        document.removeEventListener("compositionend", onCompositionEnd, true);
        document.removeEventListener("keydown", onKeyDown, true);
      };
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

    return {
      inject: ["slots", "locale", "sessions"],
      apply(ctx) {
        installStyles();
        ctx.effect(() => {
          const disposeStyles = installComposerStyles();
          const disposeKeys = installComposerKeys();
          return () => {
            disposeKeys();
            disposeStyles();
          };
        }, "kagari: composer keyboard and mobile layout");
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), "kagari: wait-timer locale");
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
