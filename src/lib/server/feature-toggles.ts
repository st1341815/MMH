/**
 * 功能开关（2026-12-27）。
 *
 * 用户要求：在系统设置里能直接关掉「AI 模型 / MCP 接入说明 / 基金 API / 股票行情 API」。
 *
 * 语义（与设置页开关一一对应）：
 *   · 关掉后，设置首页与顶栏齿轮下拉里不再出现该入口（界面层）。
 *   · 关掉后，该功能对应的 `/api/` 路径在 proxy 层直接 403（服务端层）——
 *     否则收藏了网址、或从别的页面点进去，功能其实还活着，「关闭」就是假的。
 *
 * 默认**全开**：这是安全的选择——升级上来的老用户不会因为一个新开关突然失去功能。
 * 只有用户主动关才生效。
 *
 * 存储放 `SystemSetting`（全局，不按账簿分）：这是「这台部署要不要提供这个能力」，
 * 不是「某个账簿的偏好」。因此这些 key **不进** `HOUSEHOLD_SCOPED_SETTING_NAMES`，
 * 也不会随账簿备份迁移——换账簿看到的是同一组开关。
 */

import { getSystemSetting, setSystemSetting } from "@/lib/server/system-setting";
import {
  ALL_FEATURE_TOGGLES_ON,
  FEATURE_TOGGLES,
  type FeatureToggleKey,
  type FeatureToggleState,
} from "@/lib/feature-toggles-shared";

// 常量与类型唯一定义在 `@/lib/feature-toggles-shared`（客户端也要用），这里 re-export
// 让服务端调用方不必改 import 路径。
export { FEATURE_TOGGLES };
export type { FeatureToggleKey, FeatureToggleState };

const SETTING_NAME = (key: FeatureToggleKey) => `feature_enabled:${key}`;

const ALL_ON: FeatureToggleState = { ...ALL_FEATURE_TOGGLES_ON };

/** 读全部四个开关。读失败按「全开」处理：不能因为读配置失败就悄悄废掉用户的功能。 */
export async function getFeatureToggles(): Promise<FeatureToggleState> {
  try {
    const entries = await Promise.all(
      FEATURE_TOGGLES.map(async (key) => {
        const raw = await getSystemSetting(SETTING_NAME(key));
        // 未写过 = 默认开。只有显式写 "0" / "false" 才算关。
        const enabled = raw === null || raw === undefined || raw === ""
          ? true
          : !(raw === "0" || raw === "false");
        return [key, enabled] as const;
      }),
    );
    return { ...ALL_ON, ...Object.fromEntries(entries) } as FeatureToggleState;
  } catch {
    return { ...ALL_ON };
  }
}

export async function setFeatureToggle(key: FeatureToggleKey, enabled: boolean): Promise<void> {
  await setSystemSetting(SETTING_NAME(key), enabled ? "1" : "0");
}

/**
 * 某个 API 路径属于哪个功能。返回 null = 不受任何开关管。
 *
 * ⚠️ 这里只圈**配置类**接口，绝不碰业务接口。核对过的真实路径：
 *   · AI 模型      → /api/v1/ai/**            （chat / models / test / import）
 *   · MCP 接入     → /api/v1/mcp/**           （对外 MCP 服务本身）
 *   · 基金 API     → /api/v1/settings/fund-query-api/**
 *   · 股票行情 API → /api/v1/settings/stock-quote-api/**
 *   · 计划任务     → /api/v1/regular-invest/**（清单/执行/批量执行/自动执行）
 *
 * 特别**不能**拦的（都是记账主链路，拦了整个账本就废了）：
 *   /api/v1/fund/**   —— 基金份额、净值、手续费率、导入
 *   /api/v1/stocks/** —— 持仓、价格、交易、费用规则
 * 这两个开关管的是「用哪家第三方数据源」，不是「能不能记基金/股票」。
 *
 * 计划任务关闭后，到期的自动执行也不会跑（`/api/v1/regular-invest/auto-execute`
 * 在同一个前缀下被挡）——这正是「关掉这个功能」的字面意思；已有计划数据不动，
 * 重新打开就接着跑。
 */
const API_PREFIXES: Array<{ key: FeatureToggleKey; prefixes: string[] }> = [
  { key: "ai", prefixes: ["/api/v1/ai/"] },
  { key: "mcp", prefixes: ["/api/v1/mcp"] },
  { key: "fund-api", prefixes: ["/api/v1/settings/fund-query-api"] },
  { key: "stock-api", prefixes: ["/api/v1/settings/stock-quote-api"] },
  { key: "scheduled-tasks", prefixes: ["/api/v1/regular-invest"] },
];

export function featureForApiPath(pathname: string): FeatureToggleKey | null {
  for (const { key, prefixes } of API_PREFIXES) {
    if (prefixes.some((prefix) => pathname.startsWith(prefix))) return key;
  }
  return null;
}

/** 设置子页 / 功能页 → 功能 key。用于关掉功能后把 `/settings/ai`、`/regular-invest` 这类页面也挡掉。 */
const SETTINGS_PAGES: Record<string, FeatureToggleKey> = {
  "/settings/ai": "ai",
  "/settings/mcp": "mcp",
  "/settings/fund-api": "fund-api",
  "/settings/stock-api": "stock-api",
  "/regular-invest": "scheduled-tasks",
};

export function featureForSettingsPath(pathname: string): FeatureToggleKey | null {
  const normalized = pathname.replace(/\/+$/, "");
  return SETTINGS_PAGES[normalized] ?? null;
}

/** 人话名字，用于 403 的提示文案。 */
export const FEATURE_LABELS: Record<FeatureToggleKey, string> = {
  ai: "AI 模型",
  mcp: "MCP 接入",
  "fund-api": "基金 API",
  "stock-api": "股票行情 API",
  "scheduled-tasks": "计划任务",
};

/**
 * proxy 用：这条 API 路径属于哪个「已关闭」的功能？返回 null 表示放行。
 *
 * 只对 `/api/` 路径查库，别的路径不动——proxy 挡在所有请求前面，
 * 在静态资源 / 页面导航上多查一次库不值得。
 */
export async function getDisabledFeatureForApiPath(pathname: string): Promise<FeatureToggleKey | null> {
  const key = featureForApiPath(pathname);
  if (!key) return null;
  const toggles = await getFeatureToggles();
  return toggles[key] ? null : key;
}
