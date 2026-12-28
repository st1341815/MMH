import { cookies } from "next/headers";

import { SettingsCatalogView } from "@/components/settings/SettingsCatalogView";
import { localizeSettingsCatalog, omitDisabledFeatureGroups, type SettingsCatalogItem } from "@/lib/settings/catalog";
import { getFeatureToggles } from "@/lib/server/feature-toggles";
import { getServerT } from "@/lib/server/i18n";

export default async function SettingsPage() {
  const t = await getServerT();
  const cookieStore = await cookies();
  const hideDescriptions = cookieStore.get("sidebar_hide_initial_data")?.value === "true";
  // localizeSettingsCatalog already folds the four basic-data entries into one
  // "基本资料" entry for web.
  // [FORK] 「支持与反馈」组（意见建议 / 赞助支持）已整组移除，不再有按条件揭示的条目。
  const catalog = localizeSettingsCatalog(t, "web");
  // 功能开关（2026-12-27）：AI 模型 / MCP 接入说明 / 基金 API / 股票行情 API 可以直接关。
  // 关掉后这张设置首页里**整张卡片都不再显示**（2026-12-27 二次改：从「灰掉 + 开关」
  // 改成「直接隐藏」）。开关在 设置 → 个性化设置 → 功能开关 里，不受影响。
  const featureToggles = await getFeatureToggles();

  // Desktop-app-only group. The /settings/desktop page and /api/desktop/config
  // only exist for the Windows Electron build; hide it on web/NAS/mobile.
  const isWindowsDesktop = process.env.MMH_DEPLOY_TARGET === "windows";
  const desktopLanItem: SettingsCatalogItem = {
    id: "desktop-lan",
    label: t("settings.desktop.title"),
    description: t("settings.desktop.allowLanDesc"),
    icon: "globe",
    surfaces: ["web"],
    webHref: "/settings/desktop",
  };
  const groupsWithDesktop = isWindowsDesktop
    ? [
        ...catalog.groups,
        {
          id: "desktop",
          label: t("settings.group.desktop"),
          description: t("settings.group.desktop.desc"),
          items: [desktopLanItem],
        },
      ]
    : catalog.groups;

  return (
    <SettingsCatalogView
      title={catalog.title}
      groups={omitDisabledFeatureGroups(groupsWithDesktop, featureToggles)}
      hideDescriptions={hideDescriptions}
    />
  );
}
