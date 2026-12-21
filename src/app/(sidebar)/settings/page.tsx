import { cookies } from "next/headers";

import { SettingsCatalogView } from "@/components/settings/SettingsCatalogView";
import { localizeSettingsCatalog, type SettingsCatalogItem } from "@/lib/settings/catalog";
import { getServerT } from "@/lib/server/i18n";

export default async function SettingsPage() {
  const t = await getServerT();
  const cookieStore = await cookies();
  const hideDescriptions = cookieStore.get("sidebar_hide_initial_data")?.value === "true";
  // localizeSettingsCatalog already folds the four basic-data entries into one
  // "基本资料" entry for web.
  // [FORK] 「支持与反馈」组（意见建议 / 赞助支持）已整组移除，不再有按条件揭示的条目。
  const catalog = localizeSettingsCatalog(t, "web");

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

  return <SettingsCatalogView title={catalog.title} groups={groupsWithDesktop} hideDescriptions={hideDescriptions} />;
}
