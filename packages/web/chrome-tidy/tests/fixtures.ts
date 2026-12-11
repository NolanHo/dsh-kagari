/**
 * Shared DOM fixtures and lifecycle helpers for the chrome-tidy specs.
 *
 * The `[hash]_` prefixes used by default here are the ones the live deployment
 * serves. Another checkout builds the same markup with different prefixes
 * (`AHoRHq_`, `yyYlFa_`), so both sets appear across the specs: a hardcoded
 * prefix cannot pass.
 */
import type { TidyLabels } from "../src/client/labels.ts";
import { ATTR, STYLE_TAG_ID, installTidy, type TidyOptions } from "../src/client/tidy.ts";

/** Full build string the sidebar renders in the fixture. */
export const BUILD = "0.1.5-rc.2-4a443df-dirty";

/** Short version derived from {@link BUILD}. */
export const SHORT = "0.1.5-rc.2";

/** Upstream hero badge text before the plugin rewrites it. */
export const UPSTREAM_BADGE = "预览版";

/** Hero CSS-module prefix served by the live deployment. */
export const LIVE_HERO_PREFIX = "PuZrRW";

/** Sidebar CSS-module prefix served by the live deployment. */
export const LIVE_SIDEBAR_PREFIX = "aH-l2q";

/** Hero CSS-module prefix built by another checkout. */
export const OTHER_HERO_PREFIX = "yyYlFa";

/** Sidebar CSS-module prefix built by another checkout. */
export const OTHER_SIDEBAR_PREFIX = "AHoRHq";

/** English label set, spelled out so no assertion recomputes a template. */
export const EN_LABELS: TidyLabels = {
  title: "Build {version} · click to copy",
  copied: "Copied",
  failed: "Copy failed",
};

/** Chinese label set, spelled out so no assertion recomputes a template. */
export const ZH_LABELS: TidyLabels = {
  title: "构建版本 {version} · 点击复制",
  copied: "已复制",
  failed: "复制失败",
};

/** The empty-session hero, exactly as the deployment's bundle renders it. */
export function heroMarkup(prefix: string = LIVE_HERO_PREFIX): string {
  return `
<div class="${prefix}_root" data-phase="hero">
  <div class="${prefix}_stack">
    <div class="${prefix}_headline">
      <span class="${prefix}_fishHitbox"></span>
      <span class="${prefix}_titleGroup">
        <span>探索未至之境</span>
        <span class="${prefix}_previewBadge">${UPSTREAM_BADGE}</span>
      </span>
    </div>
    <div class="${prefix}_body"></div>
  </div>
</div>`;
}

/** The expanded sidebar's brand row, which hosts the build pill. */
export function sidebarMarkup(prefix: string = LIVE_SIDEBAR_PREFIX, build: string = BUILD): string {
  return `
<div class="${prefix}_logoRow">
  <button class="${prefix}_brand ${prefix}_wide" aria-label="新建会话">
    <span class="${prefix}_brandIdentity" aria-hidden="true">
      <span class="${prefix}_brandMark"></span>
      <span class="${prefix}_brandName">
        <span class="${prefix}_localBuildBrand">
          <span class="${prefix}_localBuildTitle">DSH</span>
          <span class="${prefix}_buildVersion">${build}</span>
        </span>
      </span>
    </span>
  </button>
</div>`;
}

/** The first sidebar build pill in the document. */
export function versionNode(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[class*="buildVersion"]');
}

/** The first hero preview badge in the document. */
export function badgeNode(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[class*="previewBadge"]');
}

/** Every tag the plugin may inject its stylesheet under. */
export function styleTags(): HTMLStyleElement[] {
  return Array.from(
    document.querySelectorAll<HTMLStyleElement>(`style[data-dsh-tidy-css="${STYLE_TAG_ID}"]`),
  );
}

/** Every `data-dsh-tidy-*` decoration marker on body elements, as `name="value"`. */
export function tidyMarkers(): string[] {
  const found: string[] = [];
  for (const element of document.body.querySelectorAll("*")) {
    for (const attribute of element.attributes) {
      if (attribute.name.startsWith("data-dsh-tidy")) {
        found.push(`${attribute.name}="${attribute.value}"`);
      }
    }
  }
  return found;
}

const trackedDisposers: Array<() => void> = [];

/**
 * Register a disposer with the per-test cleanup; the returned wrapper is
 * idempotent, so a spec may dispose explicitly and cleanup will not repeat it.
 */
export function track(dispose: () => void): () => void {
  let pending: (() => void) | null = dispose;
  const wrapped = (): void => {
    const run = pending;
    pending = null;
    run?.();
  };
  trackedDisposers.push(wrapped);
  return wrapped;
}

/** Install the decoration on the current document, tracked for cleanup. */
export function installTracked(options: TidyOptions): () => void {
  return track(installTidy(document, options));
}

/** Yield enough microtask turns for the state writes that follow a clipboard promise. */
export async function settleMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** Yield past a MutationObserver delivery and coalesced animation frame. */
export function settleDom(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(() => {
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          setTimeout(resolve, 0);
        });
      } else {
        resolve();
      }
    }, 0);
  });
}

/** Wait past a copy confirmation's `feedbackMs` window. */
export function waitPastFeedback(feedbackMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, feedbackMs * 3);
  });
}

/** Dispose everything a spec installed and return the document to its bare state. */
export function resetDocument(): void {
  for (const dispose of trackedDisposers.splice(0)) dispose();
  for (const tag of document.querySelectorAll("style[data-dsh-tidy-css]")) tag.remove();
  document.body.innerHTML = "";
  document.body.removeAttribute(ATTR.body);
}
