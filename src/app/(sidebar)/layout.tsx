import { Sidebar, getTopNavVisibility } from "@/components/layout/Sidebar";
import { AIPanel } from "@/components/layout/AIPanel";
import { BackgroundTaskStatusBar } from "@/components/BackgroundTaskStatusBar";
import { EntryConversionFallbackWatcher } from "@/components/EntryConversionFallbackWatcher";
import { FirstUseGuide } from "@/components/FirstUseGuide";
import { StatementMailAutoImportHost } from "@/components/StatementMailAutoImportHost";
import { MobileNavigation } from "@/components/layout/MobileNavigation";
import { MobilePullToRefresh } from "@/components/layout/MobilePullToRefresh";
import { MobileRouteSkeleton } from "@/components/mobile/MobileRouteSkeleton";
import { ViewSwitchOverlay } from "@/components/ViewSwitchOverlay";
import { TopNavShell } from "@/components/layout/TopNavShell";
import { FeatureTogglesProvider } from "@/components/FeatureTogglesProvider";
import { FEATURE_TOGGLES } from "@/lib/feature-toggles-shared";
import { getFeatureToggles } from "@/lib/server/feature-toggles";
import { DRAWER_SIDEBAR_CLASS } from "@/components/layout/NavDrawer";
import { getCurrentUser } from "@/lib/server/auth";
import { getDeviceKind } from "@/lib/server/device-kind";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Suspense } from "react";

export const dynamic = "force-dynamic";

export default async function SidebarLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const currentUser = await getCurrentUser();
  if (!currentUser) redirect("/login");
  const cookieStore = await cookies();
  const aiPanelCollapsed = (() => {
    const value = cookieStore.get("mmh_ai_panel_collapsed")?.value;
    return value === "1" || value === "true";
  })();
  // 外壳形态跟设备走，不跟窗口宽度走：手机上永远是「底部导航 + 全屏内容」，
  // 桌面浏览器把窗口拉窄也还是「顶栏 + 内容」，不会突然换成移动版。
  const deviceKind = await getDeviceKind();
  const isMobileDevice = deviceKind === "mobile";

  // 桌面端（2026-12-27 方案 3）：顶部导航 + 账户抽屉，取代原来的常驻侧栏。
  // 移动端形态**完全不动**：底部导航 + FAB + 拉刷新，与改动前一致。
  const topNavVisibility = isMobileDevice
    ? { showAllCashEntries: false, reimbursementEntryVisible: false, hideFirstUseGuide: false }
    : await getTopNavVisibility();

  // 功能开关：关掉的功能在顶栏齿轮下拉、设置目录、各页入口与页面本身都不再出现
  // （2026-12-27 二次改：从「占位提示」升级为「直接隐藏」）。
  // 移动端同样要藏入口（底部导航/投资页签/通知），所以两种设备都查。
  const featureToggles = await getFeatureToggles();
  const disabledFeatures = FEATURE_TOGGLES.filter((key) => !featureToggles[key]);

  return (
    <FeatureTogglesProvider value={featureToggles}>
    <div className="flex h-dvh overflow-x-hidden overflow-y-hidden" data-device={deviceKind}>
      <BackgroundTaskStatusBar />
      {/* 「转换」兜底：编辑窗里也能发起转换，而它可能挂在没有明细 Provider 的页面上
          （报表、计划投资等）。明细页自己的 Watcher 会先认领并负责提示，这里只补漏。 */}
      <EntryConversionFallbackWatcher />
      {/* 邮箱账单「下期自动导入」：通知栏点「打开导入」后在这里弹导入预览。 */}
      <StatementMailAutoImportHost />
      {/* 主区：桌面端 = 顶栏 + 内容（账户树收进抽屉）；移动端 = 纯内容，底部导航另挂。 */}
      <main
        className={
          isMobileDevice
            ? "relative flex h-dvh min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-hidden bg-background pb-[calc(5.75rem+env(safe-area-inset-bottom))] pt-[env(safe-area-inset-top)]"
            : "relative flex h-dvh min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-hidden bg-background"
        }
      >
        {/* `{children}` 必须自己套一层 Suspense：本 layout 是 force-dynamic 且 await 了
            cookies()/getDeviceKind()/getCurrentUser()，按 Next 文档「Navigation blocks until
            the layout finishes rendering」—— 没有这层边界时 (sidebar)/loading.tsx 的骨架
            根本不会显示，跨路径导航会一直停在旧页面（见 loading.md 的 Good to know）。
            fallback 只在移动端给卡片骨架：桌面端顶栏/AIPanel 已各自有 Suspense，
            再叠一层整页骨架反而会盖住已经渲染好的外壳。 */}
        <Suspense fallback={isMobileDevice ? <MobileRouteSkeleton variant="overview" /> : null}>
          {isMobileDevice ? (
            <FirstUseGuide>{children}</FirstUseGuide>
          ) : (
            /* 桌面端：顶栏外壳包裹内容。账户树作为 drawerContent 从服务端传下去，
               客户端只负责抽屉开合（见 TopNavShell 的注释）。 */
            <TopNavShell
              user={currentUser}
              showAllCashEntries={topNavVisibility.showAllCashEntries}
              reimbursementEntryVisible={topNavVisibility.reimbursementEntryVisible}
              hideFirstUseGuide={topNavVisibility.hideFirstUseGuide}
              disabledFeatures={disabledFeatures}
              drawerContent={
                <Suspense
                  fallback={
                    <div className={DRAWER_SIDEBAR_CLASS} aria-hidden="true" />
                  }
                >
                  <Sidebar containerClassName={DRAWER_SIDEBAR_CLASS} />
                </Suspense>
              }
            >
              <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                <FirstUseGuide>{children}</FirstUseGuide>
              </div>
            </TopNavShell>
          )}
        </Suspense>
        {/* 切账户 / 切视图是「同路由只换 query」的软导航，没有 loading.tsx 兜底：
            旧页面会一直挂到新数据回来。盖一层内容区遮罩，别让旧视图的加载文案
            被当成新视图的数字。 */}
        <ViewSwitchOverlay />
      </main>
      {/* AI 面板：功能开关关掉「AI 模型」时整块不渲染（2026-12-27）。
          只藏入口不藏面板的话，面板还在那儿，点一下发 /api/v1/ai/chat 才报 403，
          体验上像坏了，不如直接不出现。 */}
      {isMobileDevice || !featureToggles.ai ? null : (
        <div className="hidden h-dvh shrink-0 xl:block">
          <AIPanel initialCollapsed={aiPanelCollapsed} />
        </div>
      )}
      {isMobileDevice ? (
        <Suspense fallback={null}>
          <MobilePullToRefresh />
          <MobileNavigation />
        </Suspense>
      ) : null}
    </div>
    </FeatureTogglesProvider>
  );
}
