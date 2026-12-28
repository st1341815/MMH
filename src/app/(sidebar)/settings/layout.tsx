"use client";

import { usePathname } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { useIsMobileDevice } from "@/components/DeviceKindProvider";
import { SettingsQuickSearch } from "@/components/settings/SettingsQuickSearch";
import { useFeatureToggles } from "@/components/FeatureTogglesProvider";
import { SettingsSearchContext } from "@/components/settings/SettingsSearchContext";
import {
  getBasicDataSearchItems,
  getSettingsItemsForSurface,
  localizeSettingsItem,
  mergeBasicDataNavItems,
  omitDisabledFeatureItems,
  type SettingsCatalogItem,
} from "@/lib/settings/catalog";

const staticNavItems = mergeBasicDataNavItems(getSettingsItemsForSurface("web")).filter((item) => item.webHref);

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [navItems, setNavItems] = useState<SettingsCatalogItem[]>(staticNavItems);
  const [navQuery, setNavQuery] = useState("");
  const { t } = useI18n();
  // 功能开关关掉的条目从这里滤掉：静态导航与 catalog API 两条路都会漏。
  const featureToggles = useFeatureToggles();
  // 设置目录形态跟设备走：手机用「我的」目录页 + 子页返回条；桌面端**不再有左侧
  // 导航栏**（2026-12-28 移除，见下方注释），只剩顶部快速搜索条 + 内容。
  const isMobileDevice = useIsMobileDevice();

  // Refresh the nav from the catalog API after mount so conditionally hidden
  // entries appear when the server unlocks them.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/v1/settings/catalog?surface=web")
      .then((res) => res.json())
      .then((body: { ok?: boolean; data?: { groups?: { items?: SettingsCatalogItem[] }[] } }) => {
        if (cancelled || !body?.ok) return;
        const fetched = (body.data?.groups ?? [])
          .flatMap((group) => group.items ?? [])
          .filter((item) => item.webHref);
        if (fetched.length > 0) setNavItems(mergeBasicDataNavItems(fetched));
      })
      .catch(() => {
        // Keep the static list when the catalog fetch fails.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setNavQuery("");
  }, [pathname]);

  const localizedNavItems = useMemo(
    () => omitDisabledFeatureItems(navItems.map((item) => localizeSettingsItem(t, item)), featureToggles),
    [navItems, t, featureToggles],
  );
  const basicDataItems = useMemo(() => getBasicDataSearchItems(t), [t]);
  const searchValue = useMemo(() => ({ query: navQuery, setQuery: setNavQuery }), [navQuery]);
  const searchItems = useMemo(
    () => [
      ...localizedNavItems.filter((item) => item.id !== "basic-data"),
      ...basicDataItems,
    ],
    [localizedNavItems, basicDataItems],
  );

  return (
    <SettingsSearchContext.Provider value={searchValue}>
      <div className="flex-1 flex min-h-0 min-w-0">
      {/* 设置页不再有左侧导航栏（2026-12-28 用户要求：「设置页面，不需要侧边栏」）。
          桌面端进设置的入口在顶栏齿轮菜单（SettingsMenu 列全部分组）+ 顶部的
          SettingsQuickSearch 跳转列表，左侧这一列只是重复一遍，已整块移除；
          内容区因此拿到全部宽度。移动端本来就没有这列。 */}
      {/* Right content */}
      <div className="flex-1 min-w-0 flex flex-col bg-slate-50">
        <div className={`shrink-0 border-b border-slate-200 bg-white ${isMobileDevice ? "px-3 py-2" : "px-4 py-2.5"}`}>
          <SettingsQuickSearch items={searchItems} />
        </div>
        <div className="flex-1 min-h-0 overflow-auto">
          {/* h-full：让账户管理等 fillHeight 表格页拿到确定视口高度（内部滚动+虚拟化）；
              其余页面内容自然撑高时 overflow-auto 兜底滚动。 */}
          <div className={`flex h-full min-h-0 flex-col ${isMobileDevice ? "p-3" : "p-4"}`}>
            {children}
          </div>
        </div>
      </div>
      </div>
    </SettingsSearchContext.Provider>
  );
}
