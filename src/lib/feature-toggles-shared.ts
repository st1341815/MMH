/**
 * 功能开关的共享常量（客户端与服务端都用）。
 *
 * 单独拆出来是因为 `lib/server/feature-toggles.ts` 里 import 了
 * `@/lib/server/system-setting`（会拖进 prisma），客户端组件不能 import 它。
 * 这里只放纯常量与类型，没有任何副作用。
 *
 * 2026-12-27 追加「计划任务」(scheduled-tasks)：顶栏/侧栏那个 /regular-invest 入口
 * 也走同一套开关——关掉后入口与页面一起消失，`/api/v1/regular-invest*` 直接 403。
 */

export const FEATURE_TOGGLES = ["ai", "mcp", "fund-api", "stock-api", "scheduled-tasks"] as const;
export type FeatureToggleKey = (typeof FEATURE_TOGGLES)[number];

export type FeatureToggleState = Record<FeatureToggleKey, boolean>;

/** 默认全开：升级上来的老用户不会因为一个新开关突然失去功能。 */
export const ALL_FEATURE_TOGGLES_ON: FeatureToggleState = {
  ai: true,
  mcp: true,
  "fund-api": true,
  "stock-api": true,
  "scheduled-tasks": true,
};

/** 开关在界面上的名字：复用设置目录同一套 i18n key，避免两处文案漂移。 */
export const FEATURE_TOGGLE_LABEL_KEYS: Record<FeatureToggleKey, string> = {
  ai: "settings.aiModels",
  mcp: "settings.mcp",
  "fund-api": "settings.fundApi",
  "stock-api": "settings.stockApi",
  "scheduled-tasks": "nav.scheduledTasks",
};

/** 把字符串收窄成开关 key（用于外部传入的 catalog id 之类的判断）。 */
export function isFeatureToggleKey(value: string): value is FeatureToggleKey {
  return (FEATURE_TOGGLES as readonly string[]).includes(value);
}

/** 一组开关里处于「关」状态的 key。 */
export function disabledFeatureKeys(toggles: FeatureToggleState): FeatureToggleKey[] {
  return FEATURE_TOGGLES.filter((key) => !toggles[key]);
}
