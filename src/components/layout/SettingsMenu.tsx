"use client";

/**
 * 顶栏齿轮 → 设置分组下拉（方案 3）。
 *
 * 数据源与 `/settings` 首页**同一份**：`shared/settings/catalog.json` 经
 * `localizeSettingsCatalog` 本地化后按 surface=web 过滤。不另写一份列表，
 * 否则设置项一增，这里就会漏。
 *
 * 布局：5 组横排（列），每组竖着列条目。19 项竖排一列会超出一屏，横排刚好。
 * 这是「快捷入口」，不是设置页本体——`/settings` 首页照旧保留。
 */

import Link from "next/link";
import { useEffect, useRef } from "react";
import { Settings as SettingsIcon } from "lucide-react";

import { useI18n } from "@/lib/i18n";
import { localizeSettingsCatalog } from "@/lib/settings/catalog";
import { FEATURE_TOGGLES, type FeatureToggleKey } from "@/lib/feature-toggles-shared";

type SettingsMenuProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * 已关闭的功能（2026-12-27）。下拉是「快捷入口」，关了的功能不该出现在这里——
   * 但设置首页仍会列出它们（带开关），所以用户想重新打开不会找不到地方。
   */
  disabledFeatures?: FeatureToggleKey[];
  /** catalog id 与功能 key 同名，直接用 id 判断。 */
};

/** catalog id → 功能开关 key 的映射由服务端传入；这里只需要「哪些 id 该藏」。 */
const HIDDEN_WHEN_DISABLED = new Set<string>(FEATURE_TOGGLES);

export function SettingsMenu({ open, onOpenChange, disabledFeatures = [] }: SettingsMenuProps) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement>(null);
  const catalog = localizeSettingsCatalog(t, "web");

  // 点外面 / 按 Esc 关闭。和项目里其他浮层保持一致的关闭语义。
  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) onOpenChange(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onOpenChange(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onOpenChange]);

  const total = catalog.groups.reduce((sum, group) => sum + group.items.length, 0);
  const hidden = new Set<string>(disabledFeatures);
  const isHidden = (id: string) => HIDDEN_WHEN_DISABLED.has(id) && hidden.has(id);

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        onClick={() => onOpenChange(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={catalog.title}
        className={`flex h-8 w-8 items-center justify-center rounded-lg border transition-colors ${
          open
            ? "border-slate-200 bg-slate-100 text-slate-900"
            : "border-slate-200 text-slate-600 hover:bg-slate-50"
        }`}
      >
        <SettingsIcon size={15} />
      </button>

      {open ? (
        <div
          role="menu"
          className="absolute right-0 top-[calc(100%+8px)] z-50 w-[680px] max-w-[calc(100vw-2rem)] rounded-xl border border-slate-200 bg-white p-3 shadow-xl"
        >
          <div className="grid grid-cols-2 gap-1 sm:grid-cols-3 lg:grid-cols-5">
            {catalog.groups.map((group) => (
              <div key={group.id} className="min-w-0">
                <div className="px-2 pb-1.5 text-[11px] font-semibold whitespace-nowrap text-slate-400">
                  {group.label}
                </div>
                {group.items.map((item) =>
                  item.webHref && !isHidden(item.id) ? (
                    <Link
                      key={item.id}
                      href={item.webHref}
                      role="menuitem"
                      onClick={() => onOpenChange(false)}
                      title={item.description}
                      className="block truncate rounded-md px-2 py-1.5 text-xs text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900"
                    >
                      {item.label}
                    </Link>
                  ) : null,
                )}
              </div>
            ))}
          </div>
          <div className="mt-2 flex items-center justify-between border-t border-slate-100 px-2 pt-2">
            <Link
              href="/settings"
              onClick={() => onOpenChange(false)}
              className="text-xs whitespace-nowrap text-blue-700 hover:underline"
            >
              {t("nav.settings")} →
            </Link>
            {/* 只是个计数，不必为它加 4 种语言的 key。 */}
            <span className="text-[11px] whitespace-nowrap text-slate-400">{total}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
