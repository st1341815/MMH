"use client";

/**
 * 账户抽屉（方案 3「极简顶栏 + 抽屉」）。
 *
 * 为什么是**覆盖式**而不是挤压式：
 *   挤压要把主内容区宽度重算一遍，表格、图表、概览卡片会跟着重排；
 *   我们的页面普遍是宽表格 + 图表，抽屉一开一关就是一次布局抖动。
 *   覆盖式不动主布局，只叠一层 + 遮罩，代价是打开时看不到右侧内容——
 *   但抽屉本来就是「我要先找账户」的临时动作，看一眼就关，这个代价可以接受。
 *
 * 内容复用：直接渲染服务端的 `<Sidebar />`，即原来那套完整侧栏
 * （账户树 + 余额 + 分组切换 + 拼音筛选 + 账簿切换 + 用户菜单）。
 * 不重写一份账户树——那是 2000 多行逻辑，复制一份就等着两边不同步。
 *
 * 视觉上要盖掉「常驻侧栏」的那层壳：
 *   · `h-dvh`：原生侧栏是 `h-screen`，抽屉里同样是满高，但要跟着 dvh 走（移动端地址栏）。
 *   · `w-full`：宽度由抽屉容器决定，不用 w-72。
 *   · 去掉右边框（抽屉自己一条边界就够）。
 */

import { useEffect, useRef } from "react";

type NavDrawerProps = {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
};

export function NavDrawer({ open, onClose, children }: NavDrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    // 抽屉打开时锁住外层滚动，避免背景跟着滚。
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex" role="dialog" aria-modal="true">
      {/* 遮罩：点一下就关 */}
      <button
        type="button"
        aria-label="关闭"
        onClick={onClose}
        className="absolute inset-0 cursor-default bg-slate-900/20 backdrop-blur-[1px]"
        tabIndex={-1}
      />
      <div
        ref={panelRef}
        className="relative h-dvh w-72 max-w-[86vw] shrink-0 overflow-hidden border-r border-slate-200 bg-white shadow-2xl"
      >
        {children}
      </div>
    </div>
  );
}

/** 抽屉里渲染账户树时用的容器类名：铺满抽屉、去掉右侧边框与圆角（原生侧栏那层壳不要）。 */
export const DRAWER_SIDEBAR_CLASS =
  "flex h-full w-full flex-col overflow-hidden bg-white";
