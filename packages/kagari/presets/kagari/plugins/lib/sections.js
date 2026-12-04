/**
 * Prompt-section order for the preset layer.
 *
 * 中文：预设层提示词段落的顺序集中在这里，是唯一的数字来源——合并后的
 * `kagari:constitution` 统一承载政策与调度纪律，排在 `deployment:persona-prefix`
 *（order 0）之后。插件、测试与文档都从这里取，不各钉一个字面量。
 */
export const SECTION_ORDER = {
  constitution: 1,
};
