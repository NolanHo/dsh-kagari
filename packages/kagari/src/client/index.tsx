/**
 * KAGARI browser presentation: live elapsed timers for blocking wait tools
 * (`job_output` and `wait_agent`), composer keyboard/mobile adjustments, and
 * external (AgentPort) child Session navigation & live running badges.
 *
 * Both `job_output` and `wait_agent` keep the Host's native structured
 * `DetailsRow` presentation (including `inspect`, error summaries, and settled
 * cards) and receive live elapsed/deadline clocks from a DOM decorator while
 * running.
 * @module client
 */

import { installComposerKeys } from "./composer.ts";
import { installExternalChildLinks, installExternalChildStates } from "./external-children.ts";
import { NS, en, zh } from "./i18n.ts";
import { installJobTimers } from "./job-timers.ts";
import {
  ASK_USER_SETTINGS_ENTRY_ID,
  KAGARI_SETTINGS_ENTRY_ID,
  KagariSettingsController,
  type AskUserSettings,
  type KagariSettings,
} from "./settings-controller.ts";
import { SETTINGS_NS, en as settingsEn, zh as settingsZh } from "./settings-i18n.ts";
import { KagariSettingsSection } from "./SettingsSection.tsx";
import { installComposerStyles, installSettingsStyles, installStyles } from "./styles.ts";
import { installTurnNavigatorTimestamps } from "./turn-timestamps.ts";
import type { ClientConfigFormsService, ClientContext, ClientSlotsService } from "./types.ts";

export { KagariSettingsController, KagariSettingsSection, SETTINGS_NS };

export const name = "dsh-kagari";

export const inject = ["locale", "sessions", "uiWorkspace", "uiSession", "uiSession.sessionStatus"];

export function apply(ctx: ClientContext): void {
  ctx.effect(() => installStyles(), "kagari: shared client styles");
  ctx.effect(() => {
    const disposeStyles = installComposerStyles();
    const disposeKeys = installComposerKeys();
    return () => {
      disposeKeys();
      disposeStyles();
    };
  }, "kagari: composer keyboard and mobile layout");
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), "kagari: wait-timer locale");
  ctx.effect(() => installJobTimers(ctx, ctx.locale.bind(NS)), "kagari: blocking wait timers");
  ctx.effect(
    () => installTurnNavigatorTimestamps(ctx, ctx.locale.bind(NS)),
    "kagari: turn navigator timestamps",
  );
  // Mount the live Kagari Web Settings section only when `slots` and `configForms`
  // are available and the Host serves the `kagari` namespace. Existing decorators
  // stay completely unaffected when `configForms` is absent.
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
  // 的点击；但它的 Session 是真实落盘的，所以这里补一个入口把它打开。
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    ctx.effect(
      () => installExternalChildLinks(document, ctx),
      "kagari: external child session link",
    );
  }
  // 中文：外部子会话在宿主列表里没有状态（宿主把 activity 对 external 丢掉），
  // 这里订阅 uiSession.sessionStatus（并回退 sessions.list.byId）实时同步运行中徽标。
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
}
