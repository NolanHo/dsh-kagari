/**
 * KAGARI browser presentation: elapsed timers for the blocking wait tools.
 *
 * `wait_agent` owns the keyed Tool view, assembled from the Host's own
 * `DisclosureRow` primitive: row height, type tier, hover colour, the
 * icon-to-chevron swap and the running shimmer all come from that shared
 * chrome instead of a hand-drawn look-alike. `job_output` keeps the Host's card
 * and receives a timer from a DOM decorator, because its keyed cell is already
 * occupied and no public row component exists to wrap. The decorator falls back
 * to the untouched Host card with a console warning when the row, the call
 * event, or the insertion point is unavailable.
 */

window.__ModuleLoader__.load({
  id: "dsh-kagari",
  factory(require) {
    const React = require("react");

    /**
     * The shared row chrome, seeded as a platform module: this is the same
     * module instance the Tool package renders its own rows with.
     */
    const PRIMITIVES = "@deepseek-ai/dsh-client-ui-primitives";

    /** Resolve the seeded primitives, or nothing when this Host seeds none. */
    function hostPrimitives() {
      try {
        const primitives = require(PRIMITIVES);
        if (
          primitives !== null &&
          primitives !== undefined &&
          primitives.DisclosureRow !== undefined &&
          primitives.TextShimmer !== undefined &&
          primitives.IconUsersOutlineRegular !== undefined
        ) {
          return primitives;
        }
        console.warn(
          `kagari wait row: ${PRIMITIVES} carries no row primitives; leaving wait_agent to the Host`,
        );
      } catch (error) {
        console.warn(
          `kagari wait row: ${PRIMITIVES} is unavailable (${String(error)}); leaving wait_agent to the Host`,
        );
      }
      return undefined;
    }

    const primitives = hostPrimitives();

    const NS = "kagari.wait";
    const WAIT_LIMIT_MS = 60_000;
    /**
     * `wait_agent`'s window, mirrored from this preset's agent-wait plugin
     * (`presets/kagari/plugins/agent-wait/index.js`): 300000 ms when the caller
     * omits one, anything shorter raised to that same floor, everything capped
     * at 600000. The displayed denominator has to be the deadline the Host
     * actually applied — the old 600000 constant measured every default wait
     * against ten minutes it never had.
     */
    const WAIT_AGENT_DEFAULT_MS = 300_000;
    const WAIT_AGENT_MIN_MS = 300_000;
    const WAIT_AGENT_MAX_MS = 600_000;
    const TIMER_ATTR = "data-kagari-wait-timer";
    const STYLE_ID = "kagari-wait-timer-styles";
    const COMPOSER_STYLE_ID = "kagari-composer-styles";
    const JOB_TOOL = "job_output";

    const zh = {
      wait: "等待",
      subagentWait: "等待子会话",
      subagents: "个子会话",
      waiting: "等待中",
      waited: "已等待",
      input: "输入",
      output: "输出",
      failed: "失败",
      running: "运行中",
    };
    const en = {
      wait: "Wait for",
      subagentWait: "Waiting for subagent(s)",
      subagents: "subagent(s)",
      waiting: "Waiting",
      waited: "Waited",
      input: "IN",
      output: "OUT",
      failed: "Failed",
      running: "running",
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

    /**
     * Effective deadline the Host's agent-wait plugin applies to this call.
     * @param toolName - Wire tool name.
     * @param args - Parsed call arguments.
     * @param hasArguments - Whether the call has any recorded arguments yet.
     * @returns The clamped window in milliseconds, or undefined while unknown.
     */
    function waitLimit(toolName, args, hasArguments) {
      if (toolName !== "wait_agent" || !hasArguments) return undefined;
      // 中文：缺省即 300000，短于下限抬到下限，长于上限压到上限——与 agent-wait 插件一致。
      const requested = args.timeout_ms;
      if (typeof requested !== "number" || !Number.isFinite(requested)) {
        return WAIT_AGENT_DEFAULT_MS;
      }
      return Math.min(WAIT_AGENT_MAX_MS, Math.max(WAIT_AGENT_MIN_MS, Math.trunc(requested)));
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

    /**
     * Inline elapsed display, driven by the owning row's clock: the span sits
     * inside the Host's shimmer, whose decorative copy repeats its children and
     * therefore may hold no effects of its own.
     */
    function WaitTimer({ startedAt, endedAt, limit, now, t }) {
      const active = endedAt === undefined;
      const elapsed = (active ? now : endedAt) - startedAt;
      return React.createElement(
        "span",
        {
          className: "kagari-wait-timer",
          "data-kagari-wait-timer": "",
          "data-settled": active ? undefined : "",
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
      if (toolName === "wait_agent") {
        // 中文：计数跟着工具的参数名走。曾经叫 `agent_id`，改名成 `agent` 后这里没同步，
        // 于是无论等几个子会话都显示「等待 0 个子会话」；两种名字都认，旧卡片也能正确显示。
        const refs = args.agent ?? args.agent_id;
        const count = Array.isArray(refs) ? refs.length : typeof refs === "string" ? 1 : 0;
        // 中文：参数还没到达（preparing）时不报一个假的 0，只留一句通用的等待标题。
        if (count === 0) return translated(t, "subagentWait");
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
      // 中文：失败但没有正文时保留错误身份，与 Host 的 resultText 回退一致。
      if (parts.length === 0 && block.error !== undefined) {
        parts.push(`${block.error.name}: ${block.error.code}`);
      }
      return parts.join("\n");
    }

    /** Pretty-print recorded JSON arguments; keep opaque text untouched. */
    function prettyArguments(raw) {
      try {
        return JSON.stringify(JSON.parse(raw), null, 2);
      } catch {
        return raw;
      }
    }

    /** One labelled section of the expanded card, matching the Host's IN/OUT card. */
    function waitSection(label, text, isError, key) {
      return React.createElement(
        "div",
        { className: "kagari-wait-section", key },
        React.createElement("span", { className: "kagari-wait-label" }, label),
        React.createElement(
          "span",
          { className: "kagari-wait-text", "data-error": isError ? "" : undefined },
          text,
        ),
      );
    }

    /**
     * The recorded request and result in the Host's IN/OUT card surface.
     * @param request - Raw recorded arguments; empty string omits the IN section.
     * @param output - Flattened result text; empty string omits the OUT section.
     * @param failed - Whether the settled result is a failure.
     * @param t - Locale-bound translator.
     * @returns The card, or null when there is nothing to show.
     */
    function waitCard(request, output, failed, t) {
      // 中文：数组子节点都要带 key，否则 React 会给整行报 key 警告。
      const sections = [];
      if (request !== "") {
        sections.push(
          waitSection(translated(t, "input"), prettyArguments(request), false, "input"),
        );
      }
      if (output !== "") {
        sections.push(waitSection(translated(t, "output"), output, failed, "output"));
      }
      if (sections.length === 0) return null;
      return React.createElement(
        "div",
        { className: "kagari-wait-card" },
        // 中文：两节之间补 Host 的 l2 发丝线，与 ioCard 的 IN/OUT 分隔一致。
        sections.flatMap((section, index) =>
          index === 0
            ? [section]
            : [
                React.createElement("span", {
                  key: `divider-${index}`,
                  className: "kagari-wait-divider",
                  "aria-hidden": "true",
                }),
                section,
              ],
        ),
      );
    }

    /**
     * One `wait_agent` call on the Host's own disclosure chrome.
     *
     * The title carries how many sessions this call blocks on, the collapsed
     * content carries the live clock right after it — the position every other
     * Tool row gives its own summary — and the expanded body shows the recorded
     * request and result in the Host's IN/OUT card surface.
     */
    function WaitRow({ toolName, block, t, useDisclosure }) {
      const { expanded, toggle } = useDisclosure();
      const args = parseArguments(block);
      const settled = "kind" in block;
      const failed = settled && block.isError === true;
      const startedAt = startedAtOf(block);
      const endedAt = settled ? block.time : undefined;
      const limit = settled ? undefined : waitLimit(toolName, args, callArguments(block) !== "");
      const request = block.phase === "preparing" ? "" : callArguments(block);
      const output = resultText(block);
      const expandable = request !== "" || output !== "";
      // 中文：Host 的 useDisclosure 返回 expanded/setExpanded/toggle，没有 open；
      // 展开态还要和 expandable 取与，否则 body 永远不渲染。
      const open = expanded && expandable;
      const now = useNow(!settled);
      const stateText = failed ? "failed" : settled ? "waited" : "waiting";
      const { DisclosureRow, IconUsersOutlineRegular } = primitives;
      return React.createElement(
        "div",
        {
          className: "kagari-wait-root",
          "data-tool": toolName,
          "data-state": settled ? (failed ? "error" : "ok") : "running",
        },
        React.createElement(
          DisclosureRow,
          {
            icon: React.createElement(IconUsersOutlineRegular, { size: 14 }),
            title: toolTitle(toolName, args, t),
            open,
            expandable,
            running: !settled,
            expandOnRowClick: true,
            keepContentWhenOpen: true,
            onToggle: toggle,
            collapsedContent: React.createElement(
              React.Fragment,
              null,
              React.createElement("span", {
                className: "kagari-wait-sep",
                "data-shimmer-decoration": "",
                "aria-hidden": "true",
              }),
              React.createElement(WaitTimer, { startedAt, endedAt, limit, now, t }),
              failed
                ? React.createElement(
                    "span",
                    { className: "kagari-wait-failed" },
                    translated(t, "failed"),
                  )
                : null,
            ),
          },
          // 中文：折叠时就不构建 body（与 Host 的 ToolRow 相同），避免为看不见的行格式化 JSON。
          open ? waitCard(request, output, failed, t) : null,
        ),
        // 中文：像 Host 的 ToolRow 一样，把运行状态交给辅助技术读取，
        // 而不是靠普通 span 上的 aria-label；逐秒时钟不进 live region。
        React.createElement("span", { className: "kagari-wait-state" }, translated(t, stateText)),
      );
    }

    function installStyles() {
      if (typeof document === "undefined" || document.getElementById(STYLE_ID) !== null) return;
      try {
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = [
          // 中文：行外壳（高度、字号、颜色、hover、chevron、shimmer）全部由 Host 的 DisclosureRow 提供，
          // 这里只补它没有的两样：标题后的摘要点，以及跟随标题的计时器。
          ".kagari-wait-root{display:flex;flex-direction:column;min-width:0}",
          ".kagari-wait-sep{flex:none;width:2px;height:2px;border-radius:1px;margin:0 8px;background:var(--dsw-alias-label-caption)}",
          // 中文：时钟是这一行的摘要，照 Host `.summary` 的收缩规则来：窄行先省略时钟，而不是硬裁标题。
          ".kagari-wait-timer{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));font-variant-numeric:tabular-nums;white-space:nowrap;color:inherit}",
          ".kagari-wait-failed{flex:none;margin-left:8px;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));color:var(--dsw-alias-state-error-primary)}",
          // 中文：运行状态文本只给辅助技术，视觉上不可见。
          ".kagari-wait-state{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}",
          // 中文：展开体沿用 Host 的 IN/OUT 卡片表面（同一组 token），不再自造 pre 块。
          ".kagari-wait-card{display:flex;flex-direction:column;margin:4px 0 4px 4px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-markdown-code-block);font:var(--dsw-font-markdown-code-block-small)}",
          ".kagari-wait-section{display:grid;grid-template-columns:max-content 1fr;column-gap:14px;align-items:baseline;padding:12px 16px;max-height:150px;overflow-y:auto}",
          ".kagari-wait-section::-webkit-scrollbar-thumb{border:2px solid transparent;background-clip:padding-box;border-radius:var(--dsw-radius-sm)}",
          ".kagari-wait-section::-webkit-scrollbar-track{margin:6px 0}",
          ".kagari-wait-label{position:sticky;top:0;align-self:start;color:var(--dsw-alias-label-caption)}",
          ".kagari-wait-text{min-width:0;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary)}",
          ".kagari-wait-text[data-error]{color:var(--dsw-alias-state-error-primary)}",
          ".kagari-wait-divider{flex:none;height:.5px;background:var(--dsw-alias-border-l2)}",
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

    /**
     * Whether an external child is running right now, or `unknown`.
     *
     * The Host already computes this for every catalog row — `activity` reads
     * `running` from the child Session's summary — and then discards it for
     * `mode: "external"` at render time, so an AgentPort child at work looks
     * exactly like one that finished. `byId` is that same summary map, read
     * directly here.
     *
     * A child whose Session the client has not listed answers `unknown` and
     * gets no badge: a wrong "running" is worse than a missing one. The
     * lifecycle bus (`subagent/start`, `subagent/end`) is no help — it is
     * in-process and never reaches the session log the client reads.
     */
    function externalChildRunning(context, childId) {
      try {
        const summary = (context.sessions?.list?.getSnapshot?.()?.byId ?? {})[childId];
        if (summary === undefined) return "unknown";
        return summary.running === true ? "running" : "idle";
      } catch {
        return "unknown";
      }
    }

    /**
     * Badge the running external children in the Host's subagent list.
     *
     * A MutationObserver, because the list is a portal the Host mounts and
     * unmounts: there is no stable element to hook and no event to subscribe
     * to. Rows are matched to catalog entries by `aria-label`, which the Host
     * builds from the label and the child name, so the same row keeps its
     * badge across re-renders and nothing else on the page is touched.
     */
    function installExternalChildStates(doc, context, t) {
      if (typeof doc?.querySelectorAll !== "function") return () => {};
      const painted = new WeakSet();
      const reported = new Set();

      function paint() {
        const rows = doc.querySelectorAll('[data-subagent-panel] [role="treeitem"]');
        for (const row of rows) {
          if (painted.has(row)) continue;
          const label = row.getAttribute("aria-label") ?? "";
          if (label === "") continue;
          const projections = context.sessions?.list?.getSnapshot?.()?.projectionsBySession ?? {};
          for (const projection of Object.values(projections)) {
            const entry = (projection?.values?.subagentCatalog ?? []).find(
              (candidate) =>
                candidate.mode === "external" &&
                typeof candidate.label === "string" &&
                label.includes(candidate.label) &&
                (candidate.name === undefined || label.includes(candidate.name)),
            );
            if (entry === undefined) continue;
            painted.add(row);
            const state = externalChildRunning(context, entry.id);
            if (state !== "running") {
              // 中文：client 还没列到这个子会话时只留一条 debug，方便一次问清
              // 「是没加载，还是宿主没给数据」，不污染控制台。
              if (!reported.has(entry.id)) {
                reported.add(entry.id);
                console.debug(
                  `kagari child state: ${entry.id} (${entry.label ?? ""}) is ${state}; no badge`,
                );
              }
              return;
            }
            const badge = doc.createElement("span");
            badge.setAttribute("data-kagari-child-state", "running");
            badge.textContent = `● ${t("running")}`;
            row.appendChild(badge);
            return;
          }
        }
      }

      const scheduled = { pending: false };
      const schedule = () => {
        if (scheduled.pending) return;
        scheduled.pending = true;
        const run = () => {
          scheduled.pending = false;
          try {
            paint();
          } catch (error) {
            console.warn(`kagari child state: ${String(error)}`);
          }
        };
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
        else setTimeout(run, 0);
      };

      const observer = new MutationObserver(schedule);
      observer.observe(doc.body, { childList: true, subtree: true });
      schedule();
      return () => observer.disconnect();
    }

    /**
     * Open an external child's Session from the Host's subagent list.
     *
     * AgentPort children are recorded as `mode: "external"` in the parent's
     * catalog, and the Host's row refuses the click for that mode. Their
     * Session is real and persisted (the bridge appends every turn to it), so
     * the only missing piece is a way in: this decorator opens the child when a
     * disabled row names one of them.
     */
    function installExternalChildLinks(doc, context) {
      // A Host without a real document (tests, headless shells) keeps the list
      // exactly as it renders today.
      if (typeof doc?.addEventListener !== "function") return () => {};
      const open = (event) => {
        try {
          const row = event.target?.closest?.('[role="treeitem"][aria-disabled="true"]');
          if (row === null || row === undefined) return;
          const label = row.getAttribute("aria-label") ?? "";
          if (label === "") return;
          const snapshot = context.sessions?.list?.getSnapshot?.();
          const projections = snapshot?.projectionsBySession ?? {};
          for (const projection of Object.values(projections)) {
            for (const entry of projection?.values?.subagentCatalog ?? []) {
              if (entry.mode !== "external") continue;
              const text = entry.label ?? "";
              if (text === "" || !label.includes(text)) continue;
              if (entry.name !== undefined && !label.includes(entry.name)) continue;
              event.preventDefault();
              event.stopPropagation();
              context.uiWorkspace?.openSession?.(entry.id);
              return;
            }
          }
        } catch (error) {
          console.warn(`kagari external child link: ${String(error)}`);
        }
      };
      doc.addEventListener("click", open, true);
      return () => doc.removeEventListener("click", open, true);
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
        /**
         * The Host's Tool package claims `wait_agent` once its build carries the
         * details row for it; two entries at the same priority make the second
         * registration throw, which used to abort this block and leave the row
         * to the Host. A negative priority shadows that entry instead ("lowest
         * renders"), so the timer this preset exists for survives either Host.
         */
        if (primitives !== undefined) {
          try {
            ctx.slots.inject("tool.call.toolview", () =>
              ctx.slots.register(
                { name: "tool.call.toolview", key: "wait_agent", locale: NS, priority: -1 },
                WaitRow,
              ),
            );
          } catch (error) {
            // 中文：注册失败只在本地降级，别让后面的 job_output 计时器等 effect 跟着不装。
            console.warn(
              `kagari wait row: registration failed (${String(error)}); leaving wait_agent to the Host`,
            );
          }
        }
        ctx.effect(
          () => installJobTimers(ctx, ctx.locale.bind(NS)),
          "kagari: job_output wait timer",
        );
        // 中文：外部（AgentPort）子会话在宿主列表里是 mode: external，宿主拒绝对它
        // 的点击；但它的 Session 是真实落盘的，所以这里补一个入口把它打开。
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
          ctx.effect(
            () => installExternalChildLinks(document, ctx),
            "kagari: external child session link",
          );
        }
        // 中文：外部子会话在宿主列表里没有状态（宿主把 activity 对 external 丢掉），
        // 这里按「本地 running 标志 → 父会话日志里的 start/end 事件」两级取值补一个徽标。
        if (
          typeof document !== "undefined" &&
          typeof document.querySelectorAll === "function" &&
          typeof MutationObserver === "function"
        ) {
          ctx.effect(() => {
            const t = ctx.locale.bind(NS);
            return installExternalChildStates(document, ctx, t);
          }, "kagari: external child state badge");
        }
      },
    };
  },
});
