/**
 * DOM decoration for the two chrome surfaces this plugin quiets: the sidebar
 * brand row's build pill and the empty hero's preview badge.
 *
 * Both hooks are matched by CSS-module local name (`buildVersion`,
 * `previewBadge`) inside an attribute-substring selector: the bundle presets
 * derive the `[hash]_` prefix from the build-time file path, so the prefix
 * differs between checkouts while the local name is stable.
 *
 * Nothing here touches React: the decoration re-reads the rendered DOM after
 * each mutation batch, writes idempotent `data-dsh-tidy-*` markers, and
 * restores every node it changed when the returned disposer runs.
 */
import { titleFor, type TidyLabels } from "./labels.ts";
import { STYLESHEET } from "./stylesheet.ts";

/** Conversation-root attribute {@link SELECTORS.hero} matches on. */
const PHASE_ATTRIBUTE = "data-phase";

/**
 * The DOM hooks, by CSS-module local name. The `[hash]_` prefix DSH emits is
 * derived from the build-time file path, so it is not part of the selector.
 */
export const SELECTORS = {
  /** The sidebar brand row's build pill (`SidebarRoot.tsx` fallback). */
  version: '[class*="buildVersion"]',
  /** The conversation root's blank-draft phase (`ConversationRoot.tsx`). */
  hero: `[${PHASE_ATTRIBUTE}="hero"]`,
  /** The empty hero's badge (`EmptyHero.tsx`). */
  badge: '[class*="previewBadge"]',
} as const;

/** Attribute names the decoration owns; the stylesheet keys off them. */
export const ATTR = {
  /** Body marker scoping every stylesheet rule. */
  body: "data-dsh-chrome-tidy",
  /** Version node state: `idle` | `copied` | `failed`. */
  versionState: "data-dsh-tidy-version",
  /** Badge state: `version` | `pending`. */
  badgeState: "data-dsh-tidy-badge",
  /** Exact build string captured from the sidebar node. */
  build: "data-dsh-tidy-build",
} as const;

/** The tag id the stylesheet is injected under (querySelector + loader claim). */
export const STYLE_TAG_ID = "dsh-chrome-tidy/tidy.css";

/** Installer options. */
export interface TidyOptions {
  /** Copy for the tooltip and the clipboard confirmation. */
  labels: TidyLabels;
  /** Clipboard writer; defaults to the browser's async clipboard. */
  writeClipboard?: (text: string) => Promise<void>;
  /** How long the copy confirmation replaces the dot, in ms. Defaults to 1200. */
  feedbackMs?: number;
}

/** Confirmation window used when {@link TidyOptions.feedbackMs} is absent. */
const DEFAULT_FEEDBACK_MS = 1200;

/** Version node state while the build string renders as the quiet dot. */
const VERSION_IDLE = "idle";
/** Version node state while the successful-copy label replaces the dot. */
const VERSION_COPIED = "copied";
/** Version node state while the failed-copy label replaces the dot. */
const VERSION_FAILED = "failed";
/** Badge state showing the running build's short version. */
const BADGE_VERSION = "version";
/** Badge state hiding the badge until a build string is known. */
const BADGE_PENDING = "pending";

/** Build-script suffix marking a working tree with uncommitted changes. */
const DIRTY_SUFFIX = /-dirty$/;

/** Build-script suffix carrying the abbreviated commit hash (git's 7+ chars). */
const COMMIT_SUFFIX = /-[0-9a-f]{7,}$/;

/** `Node.ELEMENT_NODE`; only an element can carry a hook node. */
const ELEMENT_NODE = 1;

/**
 * Upstream badge text per node, captured before the first overwrite. Keyed by
 * node rather than by install so a second install on the same document still
 * restores the label the app rendered.
 */
const badgeUpstreamText = new WeakMap<Element, string>();

/**
 * Live installs per document. The body marker and the plugin's `<style>` tag
 * are shared by every install in one document, so only the last install to
 * leave removes them; an earlier disposer gives up its observer, listener and
 * timer without touching the page.
 */
const installsPerDocument = new WeakMap<Document, number>();

/**
 * Strip the commit and dirty suffixes from a build string:
 * `0.1.5-rc.2-4a443df-dirty` → `0.1.5-rc.2`. A string carrying neither suffix
 * is returned trimmed and unchanged; `-dirty` alone is stripped too.
 * @param build - full build string as the sidebar renders it.
 * @returns the short version to show beside the hero headline.
 */
export function shortVersion(build: string): string {
  // The dirty marker trails the commit, so it has to come off first.
  return build.trim().replace(DIRTY_SUFFIX, "").replace(COMMIT_SUFFIX, "");
}

/** Default clipboard writer; `async` so a missing Clipboard API rejects. */
async function writeToClipboard(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

/**
 * Install the decoration on one document.
 *
 * Effects, all idempotent:
 * - marks `<body>` with {@link ATTR}.body and injects {@link STYLESHEET} once,
 *   under a `style[data-dsh-tidy-css="${STYLE_TAG_ID}"]` tag;
 * - decorates the first sidebar build pill: captures its text into
 *   {@link ATTR}.build, sets `title` to {@link titleFor} filled with that
 *   string, sets {@link ATTR}.versionState to `idle`, and attaches the copy
 *   handler;
 * - decorates the hero badge: `v<short version>` as its text and
 *   {@link ATTR}.badgeState `version` once a build string is known, otherwise
 *   `pending` (the stylesheet hides it, so the upstream preview label never
 *   reappears);
 * - re-runs after every body mutation batch, reusing cached element
 *   references while they stay connected, and never scans the document for
 *   the badge while the hero phase is off screen.
 *
 * The copy handler runs on click: it prevents the event from reaching the
 * brand button (whose own click starts a new session), writes the captured
 * build string to the clipboard, then swaps the dot for the `copied` /
 * `failed` label for {@link TidyOptions.feedbackMs} before restoring the dot.
 *
 * @param doc - the document to decorate.
 * @param options - labels and clipboard hooks.
 * @returns disposer: disconnects the observer and every listener, cancels
 *   pending confirmations, and — once no other install is live in the
 *   document — restores the badge text and the version node's text, title and
 *   markers and removes the style tag and the body marker.
 */
export function installTidy(doc: Document, options: TidyOptions): () => void {
  const feedbackMs = options.feedbackMs ?? DEFAULT_FEEDBACK_MS;
  const writeClipboard = options.writeClipboard ?? writeToClipboard;
  const body = doc.body;

  let versionEl: HTMLElement | null = null;
  let heroEl: HTMLElement | null = null;
  let badgeEl: HTMLElement | null = null;
  /** Build string as the app rendered it; empty until a build pill exists. */
  let build = "";
  /**
   * The exact confirmation text this install last wrote, while it is on
   * screen. Remembered rather than re-derived from the label set, which
   * resolves its language per read: a language switch mid-confirmation must
   * not make our own text look like a fresh render of the build string.
   */
  let feedbackText: string | null = null;
  let feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let scheduled = false;
  let pendingLookupVersion = false;
  let pendingLookupHero = false;
  let rafId: number | null = null;
  let fallbackTimerId: ReturnType<typeof setTimeout> | null = null;
  /** Scoped observer watching text updates on the resolved build pill only. */
  const versionTextObserver = new MutationObserver(() => {
    if (disposed) return;
    scheduleSync(false, false);
  });

  /** Write an attribute only when it differs, so a pass queues no further batch. */
  function setAttributeIfChanged(node: Element, name: string, value: string | null): void {
    if (node.getAttribute(name) === value) return;
    if (value === null) node.removeAttribute(name);
    else node.setAttribute(name, value);
  }

  /** Restore and detach a pill the selector no longer matches. */
  function releaseVersionNode(): void {
    const node = versionEl;
    if (node === null) return;
    versionTextObserver.disconnect();
    node.removeEventListener("click", onVersionClick);
    if (node.isConnected) {
      // Only undo a text this install wrote: the app may have re-rendered the
      // node into something else entirely, and that content is not ours.
      const text = (node.textContent ?? "").trim();
      if (feedbackText !== null && text === feedbackText && build !== "") {
        node.textContent = build;
        feedbackText = null;
      }
      node.removeAttribute("title");
      node.removeAttribute(ATTR.versionState);
      node.removeAttribute(ATTR.build);
    }
    versionEl = null;
  }

  /**
   * The sidebar build pill; a re-rendered sidebar replaces the cached node,
   * and a node that stopped matching the selector is released (listener and
   * markers) so the decoration follows the element that is actually a pill.
   * `lookup` is false for batches that cannot have introduced one, so text
   * churn never pays for a document scan.
   */
  function versionNode(lookup: boolean): HTMLElement | null {
    if (versionEl?.isConnected && versionEl.matches(SELECTORS.version)) return versionEl;
    releaseVersionNode();
    if (!lookup) return null;
    versionEl = doc.querySelector<HTMLElement>(SELECTORS.version);
    if (versionEl !== null) {
      versionEl.addEventListener("click", onVersionClick);
      versionTextObserver.observe(versionEl, {
        characterData: true,
        childList: true,
        subtree: true,
      });
    }
    return versionEl;
  }

  /**
   * The hero phase root, the only element the badge is ever looked up in.
   * `lookup` is false for batches that cannot have introduced the phase, so a
   * document whose hero is gone does not pay for a selector scan per batch.
   */
  function heroRoot(lookup: boolean): HTMLElement | null {
    if (heroEl?.isConnected && heroEl.matches(SELECTORS.hero)) return heroEl;
    heroEl = null;
    if (!lookup) return null;
    heroEl = doc.querySelector<HTMLElement>(SELECTORS.hero);
    return heroEl;
  }

  /**
   * Read the app's rendered build string into the cache and keep the pill's
   * tooltip and marker on it.
   */
  function decorateVersion(lookup: boolean): void {
    const node = versionNode(lookup);
    if (!node) return;

    const state = node.getAttribute(ATTR.versionState);
    const showingFeedback = state === VERSION_COPIED || state === VERSION_FAILED;
    const rendered = (node.textContent ?? "").trim();
    // While a confirmation shows, the text is the one this install wrote;
    // only any other value can be a fresh render of the build string.
    const appText = !showingFeedback || feedbackText === null || rendered !== feedbackText;
    if (appText && rendered !== build) build = rendered;
    if (!showingFeedback) {
      feedbackText = null;
      setAttributeIfChanged(node, ATTR.versionState, VERSION_IDLE);
    }
    setAttributeIfChanged(node, ATTR.build, build === "" ? null : build);
    setAttributeIfChanged(node, "title", build === "" ? null : titleFor(options.labels, build));
  }

  /** Restore one badge node to the text the app rendered. */
  function restoreBadgeNode(badge: Element): void {
    const upstream = badgeUpstreamText.get(badge) ?? "";
    if (badge.textContent !== upstream) badge.textContent = upstream;
  }

  /** Restore and detach a badge the selector no longer matches. */
  function releaseBadge(): void {
    const badge = badgeEl;
    if (badge === null) return;
    if (badge.isConnected) {
      restoreBadgeNode(badge);
      badge.removeAttribute(ATTR.badgeState);
    }
    badgeEl = null;
  }

  /**
   * Decorate the badge inside the hero phase. The lookup is scoped to the
   * hero root, so a preview badge rendered anywhere else is never touched,
   * and a cached node that stopped matching the selector is released like the
   * pill.
   */
  function decorateBadge(lookupHero: boolean): void {
    const hero = heroRoot(lookupHero);
    if (!hero) return;

    let badge = badgeEl;
    if (!badge?.isConnected || !hero.contains(badge) || !badge.matches(SELECTORS.badge)) {
      releaseBadge();
      badge = hero.querySelector<HTMLElement>(SELECTORS.badge);
      badgeEl = badge;
      if (badge && !badgeUpstreamText.has(badge)) {
        badgeUpstreamText.set(badge, badge.textContent ?? "");
      }
    }
    if (!badge) return;

    if (build === "") {
      setAttributeIfChanged(badge, ATTR.badgeState, BADGE_PENDING);
      return;
    }
    const text = `v${shortVersion(build)}`;
    if (badge.textContent !== text) badge.textContent = text;
    setAttributeIfChanged(badge, ATTR.badgeState, BADGE_VERSION);
  }

  /** Copy the captured build string; the pill sits inside the brand button. */
  function onVersionClick(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (build === "") return;
    writeClipboard(build).then(
      () => showFeedback(VERSION_COPIED, options.labels.copied),
      () => showFeedback(VERSION_FAILED, options.labels.failed),
    );
  }

  /** Swap the dot for a confirmation, then restore it after the window. */
  function showFeedback(state: string, text: string): void {
    if (disposed) return;
    const node = versionEl;
    if (!node) return;
    feedbackText = text;
    if (node.textContent !== text) node.textContent = text;
    setAttributeIfChanged(node, ATTR.versionState, state);
    if (feedbackTimer !== null) clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(endFeedback, feedbackMs);
  }

  /** Put the build string back where the confirmation was. */
  function endFeedback(): void {
    feedbackTimer = null;
    feedbackText = null;
    if (disposed) return;
    const node = versionEl;
    if (!node || build === "") return;
    if (node.textContent !== build) node.textContent = build;
    setAttributeIfChanged(node, ATTR.versionState, VERSION_IDLE);
  }

  /**
   * Whether an inserted element could introduce `selector`, avoiding subtree
   * scans inside unrelated conversation transcripts or leaf nodes.
   */
  function addedNodeMatchesHook(node: Node, selector: string, skipInsidePhase: boolean): boolean {
    if (node.nodeType !== ELEMENT_NODE) return false;
    const element = node as Element;
    if (element.matches(selector)) return true;
    if (element.childElementCount === 0) return false;
    if (
      skipInsidePhase &&
      element.closest(`[data-conversation-session], [${PHASE_ATTRIBUTE}]`) !== null
    ) {
      return false;
    }
    if (!skipInsidePhase && element.closest("[data-conversation-session]") !== null) {
      return false;
    }
    return element.querySelector(selector) !== null;
  }

  /**
   * Determine per-surface lookup needs from a mutation batch so unrelated
   * element inserts inside the message transcript never trigger full-document
   * `doc.querySelector('[data-phase="hero"]')` or `buildVersion` scans.
   */
  function classifyBatch(records: MutationRecord[]): {
    lookupVersion: boolean;
    lookupHero: boolean;
  } {
    let lookupVersion = false;
    let lookupHero = false;
    const needVersion =
      versionEl === null || !versionEl.isConnected || !versionEl.matches(SELECTORS.version);
    const needHero = heroEl === null || !heroEl.isConnected || !heroEl.matches(SELECTORS.hero);

    for (const record of records) {
      if (record.type === "attributes") {
        const target = record.target as Element;
        if (target.nodeType !== ELEMENT_NODE) continue;
        if (record.attributeName === PHASE_ATTRIBUTE) {
          if (target.matches(SELECTORS.hero)) lookupHero = true;
        } else if (record.attributeName === "class") {
          if (needVersion && target.matches(SELECTORS.version)) lookupVersion = true;
          if (
            needHero &&
            target.matches(SELECTORS.badge) &&
            target.closest(SELECTORS.hero) !== null
          ) {
            lookupHero = true;
          }
        }
        continue;
      }
      if (!needVersion && !needHero) continue;
      for (const node of record.addedNodes) {
        if (needVersion && !lookupVersion && addedNodeMatchesHook(node, SELECTORS.version, false)) {
          lookupVersion = true;
        }
        if (needHero && !lookupHero && addedNodeMatchesHook(node, SELECTORS.hero, true)) {
          lookupHero = true;
        }
        if ((!needVersion || lookupVersion) && (!needHero || lookupHero)) break;
      }
    }
    return { lookupVersion, lookupHero };
  }

  /** One decoration pass over the cached nodes. */
  function sync(lookupVersion: boolean, lookupHero: boolean): void {
    decorateVersion(lookupVersion);
    decorateBadge(lookupHero);
  }

  /** Coalesce mutation batches into a single animation frame. */
  function scheduleSync(lookupVersion: boolean, lookupHero: boolean): void {
    if (disposed) return;
    if (lookupVersion) pendingLookupVersion = true;
    if (lookupHero) pendingLookupHero = true;
    if (scheduled) return;
    scheduled = true;
    const flush = (): void => {
      scheduled = false;
      rafId = null;
      fallbackTimerId = null;
      if (disposed) return;
      const runVersion = pendingLookupVersion;
      const runHero = pendingLookupHero;
      pendingLookupVersion = false;
      pendingLookupHero = false;
      sync(runVersion, runHero);
    };
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(flush);
      if (scheduled) rafId = id;
    } else {
      const id = setTimeout(flush, 0);
      if (scheduled) fallbackTimerId = id;
    }
  }

  /** Restore the pill's own text and drop the tooltip this install wrote. */
  function restoreVersion(): void {
    const node = versionEl;
    if (!node) return;
    if (build !== "" && node.textContent !== build) node.textContent = build;
    node.removeAttribute("title");
  }

  /** Restore the preview label the app rendered before the first overwrite. */
  function restoreBadge(): void {
    const badge = badgeEl;
    if (!badge) return;
    restoreBadgeNode(badge);
  }

  /** Drop every marker this install left, wherever the node ended up. */
  function clearMarkers(): void {
    const selector = `[${ATTR.versionState}], [${ATTR.badgeState}], [${ATTR.build}]`;
    for (const element of doc.querySelectorAll(selector)) {
      // The tooltip rides on the pill, the only carrier of ATTR.build.
      if (element.hasAttribute(ATTR.build)) element.removeAttribute("title");
      element.removeAttribute(ATTR.versionState);
      element.removeAttribute(ATTR.badgeState);
      element.removeAttribute(ATTR.build);
    }
  }

  body.setAttribute(ATTR.body, "");
  let styleTag = doc.querySelector<HTMLStyleElement>(`style[data-dsh-tidy-css="${STYLE_TAG_ID}"]`);
  if (!styleTag) {
    styleTag = doc.createElement("style");
    // `data-plugin` lets the module loader claim and drop the tag on unload;
    // `data-dsh-tidy-css` deduplicates this plugin's own stylesheet tag.
    styleTag.setAttribute("data-plugin", "dsh-chrome-tidy");
    styleTag.setAttribute("data-dsh-tidy-css", STYLE_TAG_ID);
    styleTag.textContent = STYLESHEET;
    doc.head.append(styleTag);
  }
  installsPerDocument.set(doc, (installsPerDocument.get(doc) ?? 0) + 1);

  // Decorate what the document already renders before returning; the observer
  // covers only the render passes that follow.
  sync(true, true);

  const observer = new MutationObserver((records) => {
    if (disposed) return;
    const { lookupVersion, lookupHero } = classifyBatch(records);
    scheduleSync(lookupVersion, lookupHero);
  });
  observer.observe(body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", PHASE_ATTRIBUTE],
  });

  return () => {
    if (disposed) return;
    disposed = true;
    observer.disconnect();
    versionTextObserver.disconnect();
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    if (fallbackTimerId !== null) {
      clearTimeout(fallbackTimerId);
      fallbackTimerId = null;
    }
    scheduled = false;
    pendingLookupVersion = false;
    pendingLookupHero = false;
    versionEl?.removeEventListener("click", onVersionClick);
    if (feedbackTimer !== null) {
      clearTimeout(feedbackTimer);
      feedbackTimer = null;
    }
    // The page-level resources belong to every live install; a disposer that
    // is not the last one leaves them, and the decoration, in place.
    const remaining = (installsPerDocument.get(doc) ?? 1) - 1;
    installsPerDocument.set(doc, remaining);
    if (remaining > 0) return;
    restoreVersion();
    restoreBadge();
    clearMarkers();
    body.removeAttribute(ATTR.body);
    styleTag.remove();
  };
}
