'use client';

/**
 * 报表切换条（2026-12-27 建立，2026-12-28 改胶囊模式）。
 *
 * 常驻平铺的页签条：全部选项一眼可见、一次点击直达，没有展开 / 收起状态，
 * 也没有遮罩浮层；挂在顶部导航栏正下方的 `page-header` 里。
 * 窄屏放不下时整行折到第二行（每个页签 `whitespace-nowrap` 不拆字），
 * 不横向滚动、不隐藏。
 *
 * 2026-12-28 用户要求：样式统一成**胶囊**，和「收支记录」页头那条账号胶囊一致，
 * 所以类名走 `capsuleNavItemClass()`（见 `capsuleNav.ts`），不要在这里另写一套。
 * 页头里的 page-title 也同日去掉，页签条自己就是页头唯一的文本。
 *
 * 导航仍是 Next.js `<Link>`（`scroll={false}`）：切报表只换 query，页面滚动位置不动。
 */

import Link from "next/link";

import { capsuleNavItemClass } from "@/components/capsuleNav";

export interface ReportItem {
  value: string;
  label: string;
  href: string;
}

interface ReportSelectorProps {
  currentType: string;
  items: ReportItem[];
}

export function ReportSelector({ currentType, items }: ReportSelectorProps) {
  return (
    <nav
      aria-label="报表切换"
      className="flex min-w-0 flex-1 flex-wrap items-center gap-1"
    >
      {items.map((item) => {
        const active = item.value === currentType;
        return (
          <Link
            key={item.value}
            href={item.href}
            scroll={false}
            aria-current={active ? "page" : undefined}
            className={capsuleNavItemClass(active)}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
