/**
 * Keyed `wait_agent` tool-call row built on the Host's `DisclosureRow`
 * primitive, plus the safe runtime probe for `@deepseek-ai/dsh-client-ui-primitives`.
 * @module client/wait-row
 */

import {
  Fragment,
  createElement,
  useEffect,
  useState,
  type ComponentType,
  type ReactElement,
} from "react";
import { NS, formatClock, formatElapsed, translated } from "./i18n.ts";
import type {
  HostPrimitives,
  SettledToolBlock,
  ToolRowBlock,
  ToolViewSlotProps,
  ToolViewSlotSpec,
  TranslateFn,
} from "./types.ts";

declare const require: (specifier: string) => unknown;

/**
 * The shared row chrome, seeded as a platform module: this is the same
 * module instance the Tool package renders its own rows with.
 */
const PRIMITIVES = "@deepseek-ai/dsh-client-ui-primitives";

/**
 * `wait_agent`'s window, mirrored from this preset's agent-wait plugin
 * (`presets/kagari/plugins/agent-wait/index.js`): 300000 ms when the caller
 * omits one, accepting 10000..600000 ms (10s..10m). The displayed
 * denominator matches the deadline the Host actually applied.
 */
const WAIT_AGENT_DEFAULT_MS = 300_000;
const WAIT_AGENT_MIN_MS = 10_000;
const WAIT_AGENT_MAX_MS = 600_000;

/** Keyed slot registration descriptor; `key: "wait_agent"` is checked by `tools/check-tool-surface.mjs`. */
export const WAIT_AGENT_SLOT_SPEC: ToolViewSlotSpec = {
  name: "tool.call.toolview",
  key: "wait_agent",
  locale: NS,
  priority: -1,
};

/** Resolve the seeded primitives, or nothing when this Host seeds none. */
export function resolveHostPrimitives(): HostPrimitives | undefined {
  try {
    const candidate = require(PRIMITIVES) as Partial<HostPrimitives> | null | undefined;
    if (
      candidate !== null &&
      candidate !== undefined &&
      candidate.DisclosureRow !== undefined &&
      candidate.TextShimmer !== undefined &&
      candidate.IconUsersOutlineRegular !== undefined
    ) {
      return candidate as HostPrimitives;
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

function isSettled(block: ToolRowBlock): block is SettledToolBlock {
  return "kind" in block;
}

function callArguments(block: ToolRowBlock): string {
  if (isSettled(block)) return block.call?.argsRaw ?? "";
  return block.argsRaw ?? "";
}

function parseArguments(block: ToolRowBlock): Record<string, unknown> {
  const raw = callArguments(block);
  if (raw === "") return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function startedAtOf(block: ToolRowBlock): number {
  return isSettled(block) ? (block.callTime ?? block.time) : block.time;
}

/**
 * Effective deadline the Host's agent-wait plugin applies to this call.
 * @param toolName - Wire tool name.
 * @param args - Parsed call arguments.
 * @param hasArguments - Whether the call has any recorded arguments yet.
 * @returns The clamped window in milliseconds, or undefined while unknown.
 */
function waitLimit(
  toolName: string,
  args: Record<string, unknown>,
  hasArguments: boolean,
): number | undefined {
  if (toolName !== "wait_agent" || !hasArguments) return undefined;
  // 中文：缺省即 300000，合法区间 10000..600000——与 agent-wait 插件一致。
  const requested = args.timeout_ms;
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return WAIT_AGENT_DEFAULT_MS;
  }
  return Math.min(WAIT_AGENT_MAX_MS, Math.max(WAIT_AGENT_MIN_MS, Math.trunc(requested)));
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

interface WaitTimerProps {
  readonly startedAt: number;
  readonly endedAt: number | undefined;
  readonly limit: number | undefined;
  readonly now: number;
}

/**
 * Inline elapsed display, driven by the owning row's clock: the span sits
 * inside the Host's shimmer, whose decorative copy repeats its children and
 * therefore may hold no effects of its own.
 */
function WaitTimer({ startedAt, endedAt, limit, now }: WaitTimerProps): ReactElement {
  const active = endedAt === undefined;
  const elapsed = (active ? now : endedAt) - startedAt;
  return createElement(
    "span",
    {
      className: "kagari-wait-timer",
      "data-kagari-wait-timer": "",
      "data-settled": active ? undefined : "",
    },
    active ? formatElapsed(elapsed, limit) : formatClock(elapsed),
  );
}

function toolTitle(toolName: string, args: Record<string, unknown>, t: TranslateFn): string {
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

function resultText(block: ToolRowBlock): string {
  if (!isSettled(block)) return "";
  const parts: string[] = [];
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
function prettyArguments(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** One labelled section of the expanded card, matching the Host's IN/OUT card. */
function waitSection(label: string, text: string, isError: boolean, key: string): ReactElement {
  return createElement(
    "div",
    { className: "kagari-wait-section", key },
    createElement("span", { className: "kagari-wait-label" }, label),
    createElement(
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
function waitCard(
  request: string,
  output: string,
  failed: boolean,
  t: TranslateFn,
): ReactElement | null {
  // 中文：数组子节点都要带 key，否则 React 会给整行报 key 警告。
  const sections: ReactElement[] = [];
  if (request !== "") {
    sections.push(waitSection(translated(t, "input"), prettyArguments(request), false, "input"));
  }
  if (output !== "") {
    sections.push(waitSection(translated(t, "output"), output, failed, "output"));
  }
  if (sections.length === 0) return null;
  return createElement(
    "div",
    { className: "kagari-wait-card" },
    // 中文：两节之间补 Host 的 l2 发丝线，与 ioCard 的 IN/OUT 分隔一致。
    sections.flatMap((section, index) =>
      index === 0
        ? [section]
        : [
            createElement("span", {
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
 * Bind a `WaitRow` component to the verified Host primitives.
 *
 * The title carries how many sessions this call blocks on, the collapsed
 * content carries the live clock right after it — the position every other
 * Tool row gives its own summary — and the expanded body shows the recorded
 * request and result in the Host's IN/OUT card surface.
 */
export function createWaitRow(primitives: HostPrimitives): ComponentType<ToolViewSlotProps> {
  const { DisclosureRow, IconUsersOutlineRegular } = primitives;

  return function WaitRow({ toolName, block, t, useDisclosure }: ToolViewSlotProps): ReactElement {
    const { expanded, toggle } = useDisclosure();
    const args = parseArguments(block);
    const settled = isSettled(block);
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

    return createElement(
      "div",
      {
        className: "kagari-wait-root",
        "data-tool": toolName,
        "data-state": settled ? (failed ? "error" : "ok") : "running",
      },
      createElement(
        DisclosureRow,
        {
          icon: createElement(IconUsersOutlineRegular, { size: 14 }),
          title: toolTitle(toolName, args, t),
          open,
          expandable,
          running: !settled,
          expandOnRowClick: true,
          keepContentWhenOpen: true,
          onToggle: toggle,
          collapsedContent: createElement(
            Fragment,
            null,
            createElement("span", {
              className: "kagari-wait-sep",
              "data-shimmer-decoration": "",
              "aria-hidden": "true",
            }),
            createElement(WaitTimer, { startedAt, endedAt, limit, now }),
            failed
              ? createElement("span", { className: "kagari-wait-failed" }, translated(t, "failed"))
              : null,
          ),
        },
        // 中文：折叠时就不构建 body（与 Host 的 ToolRow 相同），避免为看不见的行格式化 JSON。
        open ? waitCard(request, output, failed, t) : null,
      ),
      // 中文：像 Host 的 ToolRow 一样，把运行状态交给辅助技术读取，
      // 而不是靠普通 span 上的 aria-label；逐秒时钟不进 live region。
      createElement("span", { className: "kagari-wait-state" }, translated(t, stateText)),
    );
  };
}
