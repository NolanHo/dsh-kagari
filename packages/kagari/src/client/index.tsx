/**
 * KAGARI browser presentation: composer keyboard/mobile adjustments,
 * Kagari Settings section, and external (AgentPort) child Session navigation.
 *
 * No global `MutationObserver` is attached; all tool cards, turn timestamps,
 * and subagent badges use DSH's native React rendering directly.
 * @module client
 */

import { installComposerKeys } from "./composer.ts";
import { installExternalChildLinks } from "./external-children.ts";
import {
  ASK_USER_SETTINGS_ENTRY_ID,
  KAGARI_SETTINGS_ENTRY_ID,
  KagariSettingsController,
  type AskUserSettings,
  type KagariSettings,
} from "./settings-controller.ts";
import { SETTINGS_NS, en as settingsEn, zh as settingsZh } from "./settings-i18n.ts";
import { KagariSettingsSection } from "./SettingsSection.tsx";
import { installComposerStyles, installSettingsStyles } from "./styles.ts";
import type { ClientConfigFormsService, ClientContext, ClientSlotsService } from "./types.ts";

export { KagariSettingsController, KagariSettingsSection, SETTINGS_NS };

export const name = "dsh-kagari";

export const inject = ["locale", "sessions", "uiWorkspace", "uiSession", "uiSession:sessionStatus"];

export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    const disposeStyles = installComposerStyles();
    const disposeKeys = installComposerKeys();
    return () => {
      disposeKeys();
      disposeStyles();
    };
  }, "kagari: composer keyboard and mobile layout");
  // Mount the live Kagari Web Settings section only when `slots` and `configForms`
  // are available and the Host serves the `kagari` namespace.
  if (typeof ctx.inject === "function") {
    ctx.inject(["slots", "configForms"], (child) => {
      const slots = child.slots ?? (child.get?.("slots") as ClientSlotsService | undefined);
      const configForms =
        child.configForms ?? (child.get?.("configForms") as ClientConfigFormsService | undefined);
      if (slots === undefined || configForms === undefined) return;
      child.effect(() => installSettingsStyles(), "kagari: settings styles");
      child.effect(
        () => child.locale.register(SETTINGS_NS, { zh: settingsZh, en: settingsEn }),
        "kagari: settings locale",
      );
      const t = child.locale.bind(SETTINGS_NS);
      const controller = new KagariSettingsController(
        configForms.get<KagariSettings>(KAGARI_SETTINGS_ENTRY_ID),
        configForms.get<AskUserSettings>(ASK_USER_SETTINGS_ENTRY_ID),
      );
      child.effect(
        () => () => {
          controller.dispose();
        },
        "kagari: settings controller",
      );
      child.effect(
        () =>
          configForms.whileServed([KAGARI_SETTINGS_ENTRY_ID], () =>
            slots.inject("settings.section", () =>
              slots.register(
                {
                  name: "settings.section",
                  id: KAGARI_SETTINGS_ENTRY_ID,
                  order: 25,
                  label: () => t("nav"),
                  locale: SETTINGS_NS,
                  inject: () => controller.inject(),
                },
                KagariSettingsSection,
              ),
            ),
          ),
        "kagari: settings section",
      );
    });
  }
  // 中文：外部（AgentPort）子会话在宿主列表里是 mode: external，宿主拒绝对它
  // 的点击；但它的 Session 是真实落盘的，所以这里补一个点击入口把它打开。
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    ctx.effect(
      () => installExternalChildLinks(document, ctx),
      "kagari: external child session link",
    );
  }
}
