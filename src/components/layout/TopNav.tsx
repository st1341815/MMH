"use client";

/**
 * 顶部导航（2026-12-27，方案 3「极简顶栏 + 抽屉」）。
 *
 * 与原侧栏的关系：
 *   · 原来侧栏顶部那 6 个固定导航（概览 / 全部收支记录 / 计划任务 / 报表 / 费用报销 / 使用向导）
 *     搬到这条顶栏里，**完全等值**——同样的 i18n key、同样的路由、同样的显示条件
 *     （showAllCashEntries / reimbursementEntryVisible / hideFirstUseGuide 三个开关照旧生效）。
 *   · 账户树不在这里，收进左侧抽屉（NavDrawer 复用 SidebarClient），顶栏只负责跳转。
 *
 * 右区功能按现有能力给，不凭空造：
 *   · 通知铃、语言切换、撤销上一步 —— 原本就在侧栏顶部，原样搬过来。
 *   · 齿轮 → 设置分组下拉（SettingsMenu）。
 *   · 用户菜单仍在抽屉里（SidebarClient 自带），这里只显示头像占位并触发抽屉。
 *   · 设计稿里的「搜索 ⌘K」「日夜主题」在现有项目里没有对应实现，**没有加**——
 *     加一个点了没反应的按钮比不加更糟。
 *
 * 窄屏策略（AI 面板展开时主内容区只剩约 960px）：
 *   顶栏的导航项允许横向滚动、不换行；右区始终不收缩。
 */

import Link, { useLinkStatus } from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useState } from "react";
import {
  LayoutDashboard,
  List,
  CalendarClock,
  Table2,
  ReceiptText,
  Compass,
  PanelLeft,
  PanelLeftClose,

} from "lucide-react";

import { BRAND_NAME } from "@/lib/brand";
import { MmhLogo } from "@/components/MmhLogo";
import { NotificationBell } from "@/components/NotificationBell";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { UndoLastOperationButton } from "@/components/UndoLastOperationButton";
import { useI18n } from "@/lib/i18n";
import { SettingsMenu } from "@/components/layout/SettingsMenu";
import { useFeatureEnabled } from "@/components/FeatureTogglesProvider";
import type { FeatureToggleKey } from "@/lib/feature-toggles-shared";

type TopNavProps = {
  /** 抽屉是否打开（控制菜单键图标与 aria 状态）。 */
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  showAllCashEntries: boolean;
  reimbursementEntryVisible: boolean;
  hideFirstUseGuide: boolean;
  /** 已关闭的功能（来自服务端功能开关），齿轮下拉里不再列出。 */
  disabledFeatures?: FeatureToggleKey[];
  user: { id: string; name: string; role: string } | null;
  /** 「全部收支记录」在 `/` 上靠 `view=allcash` 区分，和侧栏同一套判断。 */
  onAllCashClick: (event: React.MouseEvent<HTMLAnchorElement>, href: string) => void;
};

/** 导航项的加载态指示（点下去立刻给反馈，别等路由）。 */
function NavPending({ active }: { active: boolean }) {
  const { pending } = useLinkStatus();
  if (!pending) return null;
  return (
    <span
      aria-hidden="true"
      className={`ml-1.5 h-1.5 w-1.5 shrink-0 animate-pulse rounded-full ${active ? "bg-blue-500" : "bg-slate-400"}`}
    />
  );
}

export function TopNav({
  drawerOpen,
  onToggleDrawer,
  showAllCashEntries,
  reimbursementEntryVisible,
  hideFirstUseGuide,
  disabledFeatures = [],
  user,
  onAllCashClick,
}: TopNavProps) {
  const rawPathname = usePathname();
  const searchParams = useSearchParams();
  const { t } = useI18n();
  // 计划任务开关（2026-12-27）：关掉后顶栏这个入口整个不渲染，页面也 404。
  const scheduledTasksEnabled = useFeatureEnabled("scheduled-tasks");
  // `usePathname()` / `useSearchParams()` 在 SSR 期间可能拿到 null（没有 navigation
  // context 时），直接调 .startsWith / .get 会抛。这里兜底成空串，等价于「无路由信息」。
  const pathname = rawPathname ?? "";
  const selectedView = searchParams?.get("view") ?? null;
  const [settingsOpen, setSettingsOpen] = useState(false);

  const navCls = (on: boolean) =>
    [
      "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[13px] whitespace-nowrap transition-colors",
      on
        ? "bg-blue-50 font-medium text-blue-700"
        : "text-slate-600 hover:bg-slate-100 hover:text-slate-900",
    ].join(" ");

  const items: Array<{ href: string; label: string; icon: React.ReactNode; active: boolean }> = [];

  items.push({
    href: "/overview",
    label: t("nav.overview"),
    icon: <LayoutDashboard size={16} className="shrink-0" />,
    active: pathname === "/overview",
  });
  if (showAllCashEntries) {
    const allCashActive = pathname === "/" && selectedView === "allcash";
    items.push({
      href: "/?view=allcash",
      label: t("nav.allCashEntriesShort"),
      icon: <List size={16} className="shrink-0" />,
      active: allCashActive,
    });
  }
  if (scheduledTasksEnabled) {
    items.push({
      href: "/regular-invest",
      label: t("nav.scheduledTasks"),
      icon: <CalendarClock size={16} className="shrink-0" />,
      active: pathname.startsWith("/regular-invest"),
    });
  }
  items.push({
    href: "/reports",
    label: t("nav.reports"),
    icon: <Table2 size={16} className="shrink-0" />,
    active: pathname.startsWith("/reports"),
  });
  if (reimbursementEntryVisible) {
    items.push({
      href: "/reimbursements",
      label: t("sidebar.section.reimbursements"),
      icon: <ReceiptText size={16} className="shrink-0" />,
      active: pathname.startsWith("/reimbursements"),
    });
  }
  if (!hideFirstUseGuide) {
    items.push({
      href: "/guide",
      label: t("nav.firstUseGuide"),
      icon: <Compass size={16} className="shrink-0" />,
      active: pathname.startsWith("/guide"),
    });
  }

  return (
    <header className="relative z-40 flex h-14 shrink-0 items-center gap-1 border-b border-slate-200 bg-white px-3">
      {/*
        品牌区同时是「账户抽屉」的开关（2026-12-27 用户反馈）。
        原来这里还有一个独立的汉堡「三」按钮，和抽屉里的「系统设置」入口在视觉上都指向
        「打开/进入某个全局面板」，读起来重复，已按用户要求去掉。
        改成：品牌区本身带一个 PanelLeft 图标作为开关暗示，点 logo 或文字都开抽屉——
        比原来那个纯装饰的 logo 更容易被发现，也没有多一个图标。
      */}
      <button
        type="button"
        onClick={onToggleDrawer}
        aria-label={drawerOpen ? t("common.collapse") : t("common.expand")}
        aria-expanded={drawerOpen}
        title={t("ledgerSwitch.switchLedger")}
        className={`flex shrink-0 items-center gap-2 rounded-lg py-1 pl-1 pr-2 transition-colors ${
          drawerOpen ? "bg-slate-100" : "hover:bg-slate-50"
        }`}
      >
        <span className="flex h-6 w-6 items-center justify-center text-slate-500">
          {drawerOpen ? <PanelLeftClose size={17} /> : <PanelLeft size={17} />}
        </span>
        <MmhLogo size={26} />
        <span className="hidden text-sm font-semibold whitespace-nowrap text-slate-900 sm:inline">{BRAND_NAME}</span>
      </button>

      {/* 主导航：窄了就横向滚动，绝不换行压扁 */}
      <nav className="ml-2 flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {items.map((item) => (
          <Link
            key={item.href}
            href={item.href}
            onClick={item.href === "/?view=allcash" ? (event) => onAllCashClick(event, item.href) : undefined}
            className={navCls(item.active)}
            aria-current={item.active ? "page" : undefined}
          >
            {item.icon}
            <span>{item.label}</span>
            <NavPending active={item.active} />
          </Link>
        ))}
      </nav>

      {/* 右区：不收缩 */}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <UndoLastOperationButton
          compact
          iconSize={15}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:text-slate-300"
        />
        <NotificationBell collapsed />
        <LanguageSwitcher />
        <SettingsMenu open={settingsOpen} onOpenChange={setSettingsOpen} disabledFeatures={disabledFeatures} />
        <button
          type="button"
          onClick={onToggleDrawer}
          title={user?.name || ""}
          aria-label={user?.name || BRAND_NAME}
          className="flex h-8 w-8 items-center justify-center rounded-full bg-slate-100 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-200"
        >
          {(user?.name || "U").slice(0, 1)}
        </button>
      </div>
    </header>
  );
}
