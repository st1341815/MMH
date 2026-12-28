"use client";

/**
 * 顶栏 + 抽屉的外壳（2026-12-27，方案 3）。
 *
 * 这层客户端组件只干一件事：**管理抽屉的开合状态**，并把它同时交给 TopNav（菜单键图标、
 * aria-expanded）和 NavDrawer（是否渲染）。
 *
 * 为什么要有这一层：`(sidebar)/layout.tsx` 是服务端组件，而抽屉开合是纯客户端状态。
 * 账户树本身是服务端算的（余额、汇率折算），所以它作为 `children` 从 layout 传进来，
 * 由这里包进抽屉——服务端只管「算」，客户端只管「开/关」，两边不打架。
 */

import { useCallback, useState } from "react";
import { useSearchParams, useRouter } from "next/navigation";

import { TopNav } from "@/components/layout/TopNav";
import { NavDrawer } from "@/components/layout/NavDrawer";
import { withoutBasePath } from "@/lib/base-path";
import { hasCompletedDetailCacheForScope } from "@/lib/client/detail-all-store";
import { ALL_CASH_DETAIL_SCOPE_ID } from "@/lib/all-cash-entries";
import type { FeatureToggleKey } from "@/lib/feature-toggles-shared";

type TopNavShellProps = {
  user: { id: string; name: string; role: string } | null;
  showAllCashEntries: boolean;
  reimbursementEntryVisible: boolean;
  hideFirstUseGuide: boolean;
  /** 已关闭的功能（服务端功能开关），透传给顶栏齿轮下拉。 */
  disabledFeatures?: FeatureToggleKey[];
  /** 服务端渲染好的账户树（`<Sidebar />`）。 */
  drawerContent: React.ReactNode;
  children: React.ReactNode;
};

export function TopNavShell({
  user,
  showAllCashEntries,
  reimbursementEntryVisible,
  hideFirstUseGuide,
  disabledFeatures,
  drawerContent,
  children,
}: TopNavShellProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const router = useRouter();
  const searchParams = useSearchParams();
  const selectedView = searchParams.get("view");

  const toggleDrawer = useCallback(() => setDrawerOpen((open) => !open), []);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  // 「全部收支记录」的软导航：和侧栏原来那段完全一致——
  // 已经预取过明细缓存时，带上 `_detailCache=1` 走 push（不触发整页 loading）；
  // 否则按普通链接跳转。
  const handleAllCashClick = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>, href: string) => {
      if (
        event.defaultPrevented
        || event.button !== 0
        || event.metaKey
        || event.ctrlKey
        || event.shiftKey
        || event.altKey
        || selectedView === "allcash"
      ) return;
      if (!hasCompletedDetailCacheForScope(ALL_CASH_DETAIL_SCOPE_ID)) return;
      const target = new URL(href, window.location.href);
      target.searchParams.set("_detailCache", "1");
      event.preventDefault();
      router.push(withoutBasePath(`${target.pathname}${target.search}${target.hash}`), { scroll: false });
    },
    [router, selectedView],
  );

  return (
    <div className="flex h-dvh flex-col overflow-hidden">
      <TopNav
        drawerOpen={drawerOpen}
        onToggleDrawer={toggleDrawer}
        showAllCashEntries={showAllCashEntries}
        reimbursementEntryVisible={reimbursementEntryVisible}
        hideFirstUseGuide={hideFirstUseGuide}
        disabledFeatures={disabledFeatures}
        user={user}
        onAllCashClick={handleAllCashClick}
      />
      {/* 抽屉：账户树整块复用原有侧栏，覆盖式叠在内容上，不动主布局 */}
      <NavDrawer open={drawerOpen} onClose={closeDrawer}>
        {drawerContent}
      </NavDrawer>
      {children}
    </div>
  );
}
