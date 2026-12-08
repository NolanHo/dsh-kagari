# dsh-chrome-tidy

DSH plugin: quiets two pieces of build noise in the Web GUI.

- **Sidebar brand row** — the two-line build pill (`DSH` over `0.1.5-rc.2-4a443df-dirty`) collapses to a 5px status dot beside the name. Hovering it shows the exact build string; clicking it copies that string to the clipboard (and does **not** start a new session).
- **Empty hero** — the `预览版` / `Preview` badge becomes the running build's short version (`v0.1.5-rc.2`), demoted from a bordered superscript pill to quiet monospace metadata beside the headline.

![hero with the plugin](preview/hero.png)

English primary; [中文说明](#中文说明) follows.

## Why it is DOM-level

Neither hook has a plugin seam. The hero headline line exposes only `conversation.hero.brand.mark` (the mark), and the sidebar's `sidebar.brand.name` / `sidebar.brand.mark` seats exist only for a _replacement_ brand — this plugin keeps the built-in brand and edits what is already rendered. So `apply()` decorates the DOM instead of registering a slot, the same trade-off a skin makes when it edits rendered output:

- both hooks are matched **by CSS-module local name** inside an attribute-substring selector (`[class*="buildVersion"]`, `[class*="previewBadge"]`), because DSH derives the `[hash]_` prefix of those class names from the build-time file path — the prefix differs between checkouts, the local name does not;
- the badge is looked up **only inside `[data-phase="hero"]`**, so the hero-only decoration can never reach a same-named node elsewhere;
- every write is idempotent (`data-dsh-tidy-*` markers), a cached node that stops matching its selector is released and restored, and the decoration re-runs after each mutation batch; the disposer restores the upstream text, removes the tooltip and every marker, and — when it is the last install in the document — drops the plugin's own `<style data-plugin="dsh-chrome-tidy">` tag.

## Where the build string comes from

There is no supported runtime surface for it: `window.__DSH_BOOT__` is `{ rev, entries, batches, trustedAuthorities }`, `/api` is the Typert gateway with no version method, and the value is statically inlined at build time into `@deepseek-ai/dsh-client-ui-sidebar`'s bundle alone. The plugin therefore reads the string the sidebar itself renders (`DSH_CLIENT_VERSION` + `-DSH_CLIENT_COMMIT_HASH` + `-dirty`, composed in `SidebarRoot.tsx`), keeps it in a cache, and re-reads it whenever a replacement pill appears.

Consequences:

- the hero badge stays hidden (`data-dsh-tidy-badge="pending"`) until a build string has been seen once, so the upstream `预览版` label never reappears;
- a collapsed sidebar unmounts the pill; the cached string keeps the hero badge correct, and expanding again re-decorates the new node;
- `shortVersion` strips the trailing `-dirty` and the trailing abbreviated commit only, so `0.1.5-rc.2` survives intact.

## Behavior

| Surface      | Upstream                                                          | With the plugin                                                                                                                                                                                                                                                                                     |
| ------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sidebar pill | 6px inverted mono pill under the name, click starts a new session | 5px dot inline after the name; `title` = `构建版本 <full> · 点击复制` / `Build <full> · click to copy`; click copies the full string, shows `已复制` / `Copied` (or `复制失败` / `Copy failed`) for 1.2s, then restores the dot; the click is stopped before the brand button's new-session handler |
| Hero badge   | `预览版` / `Preview` in a bordered superscript pill               | `v<short version>` in monospace `label-caption`, aligned to the headline's optical center; hidden while no build string is known                                                                                                                                                                    |

Labels resolve the document's own language (`<html lang>`, which the locale feature keeps current) on every read, falling back to the browser language before the app has written it: the tooltip follows an in-app switch on the next decoration pass, and the clipboard confirmations follow immediately. The copy affordance is decorative for assistive technology, matching the upstream `aria-hidden` brand subtree.

The body marker and the plugin's `<style>` tag are shared by every install in one document: an install that disposes while another is still live gives up its observer, listener and timer and leaves the decoration in place; the last one to leave restores the page.

## Install (profile)

```jsonc
// ~/.dsh/profiles/<profile>/package.json
"dependencies": {
  "dsh-chrome-tidy": "link:/root/code/dsh-kagari/packages/web/chrome-tidy"
},
"dsh": {
  "profile": {
    "bundles": ["…", "dsh-chrome-tidy", "…"] // the bundle list is explicit — add it
  }
}
```

Then `pnpm install` in the profile directory and restart `dsh web`; refresh the browser page. The host half is a no-op row; the whole feature is the browser half. After the first mount, a rebuilt `lib/client.js` is picked up by the client-plugin HMR receiver without a restart.

## Build and test

```sh
cd /root/code/dsh-kagari
pnpm install
pnpm --filter dsh-chrome-tidy test        # jsdom per spec file
pnpm --filter dsh-chrome-tidy build       # lib/index.js (host row) + lib/client.js (browser half)
```

## Known limitations

- The decoration is coupled to two CSS-module local names (`buildVersion`, `previewBadge`) and to `[data-phase="hero"]`. Upstream renames them → the decoration silently no-ops (nothing else breaks); the substring selectors already absorb the path-derived hash difference.
- The build string is only available once the expanded sidebar has rendered its fallback brand row. A profile that replaces the brand with an occupant (`sidebar.brand.name`, e.g. the official wordmark build) has no pill to read, and the hero badge stays hidden.
- The hero badge is the _short_ version; the full string (with commit and dirty marker) is only in the sidebar tooltip / clipboard.
- The short form strips a trailing `-dirty` and a trailing 7+ character lowercase hex segment, which is the shape the build script emits. A version whose last segment happens to be hex-looking loses it.
- One live install per document is the supported configuration. Two overlapping installs share the body marker, the style tag and the decorated nodes; a second install that starts while a copy confirmation is on screen can mis-read that text, and the two decoration loops can fight over the shared nodes. The client-plugin loader disposes before it re-applies, so HMR does not produce that overlap.
- A node the app detaches mid-decoration keeps its `data-dsh-tidy-*` markers (invisible once detached, since cleanup sweeps the connected document).

## License

MIT — see [LICENSE](LICENSE).

## 中文说明

本插件只做两件降噪，都是浏览器半边的 DOM 修饰，宿主半边是空行：

- **侧栏品牌行**：原来的两行「`DSH` + 构建版本药丸（`0.1.5-rc.2-4a443df-dirty`）」压成名字旁边一个 5px 状态点。悬停看完整构建串，点击复制（**不会**误触发新建会话）。
- **空态 hero**：标题旁的「预览版」药丸换成当前构建的短版本号 `v0.1.5-rc.2`，从带边框的上标药丸降为等宽的次要信息。

实现要点：这两处都没有现成插槽（hero 标题行只有 `conversation.hero.brand.mark`，侧栏 `sidebar.brand.name` 是整体替换品牌用的），所以走 DOM 修饰——选择器按 CSS-module 本地名做子串匹配（DSH 的 `[hash]_` 前缀由构建路径决定，换 checkout 就变，本地名不变），徽标只在 `[data-phase="hero"]` 内查找，所有写入幂等；不再匹配选择器的缓存节点会被释放并还原，body 标记与 `<style>` 标签按文档引用计数，最后一个安装方退出时才还原页面并移除。

构建串没有受支持的运行时来源（`__DSH_BOOT__` 只有 rev/entries/batches/trustedAuthorities，`/api` 没有版本方法），所以插件读取侧栏自己渲染出的那个串并缓存：侧栏收起时 hero 徽标仍正确，重新展开会修饰新节点；在首次读到构建串之前，徽标置为 `pending` 并隐藏，不会回退显示「预览版」。

安装：在 profile 的 `package.json` 加 dependency 与 `dsh.profile.bundles` 行，profile 内 `pnpm install`，重启一次 `dsh web`，刷新浏览器。之后重建 `lib/client.js` 由客户端插件 HMR 直接热替换，无需重启。
