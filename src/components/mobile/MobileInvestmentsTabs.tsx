"use client";

import Link from "next/link";

import { useI18n } from "@/lib/i18n";
import { useFeatureEnabled } from "@/components/FeatureTogglesProvider";

/**
 * 移动端投资区三个页签的唯一来源：投资总览 / 其他 / 定投计划。
 *
 * 三个页面（/investments、/other、/regular-invest）必须显示同一组页签，
 * 否则从某一页切走之后就没有入口再回到第三页（用户反馈：切到「其他」后
 * 「定投计划」不见了）。所以这里写死三页，只用 active 标记当前页。
 *
 * 功能开关（2026-12-27）：「计划任务」关掉后「定投计划」页签整个不出现，
 * 列数跟着变（剩两个仍要均分），否则会留一格空位。
 */
export type MobileInvestmentsTabKey = "overview" | "other" | "regular";

const TAB_ITEMS: Array<{ key: MobileInvestmentsTabKey; href: string; labelKey: string; feature?: "scheduled-tasks" }> = [
  { key: "overview", href: "/investments", labelKey: "overview.investmentOverview" },
  { key: "other", href: "/other", labelKey: "investments.otherTitle" },
  {
    key: "regular",
    href: "/regular-invest",
    labelKey: "mobileInvestments.regularInvest",
    feature: "scheduled-tasks",
  },
];

export function MobileInvestmentsTabs({ active }: { active: MobileInvestmentsTabKey }) {
  const { t } = useI18n();
  const scheduledTasksEnabled = useFeatureEnabled("scheduled-tasks");
  const items = TAB_ITEMS.filter((item) => item.feature !== "scheduled-tasks" || scheduledTasksEnabled);
  return (
    <div
      className="grid border-b border-slate-200 bg-slate-50/96 px-2"
      style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
    >
      {items.map((item) => {
        const isActive = item.key === active;
        return (
          <Link
            key={item.key}
            href={item.href}
            aria-current={isActive ? "page" : undefined}
            className={`flex h-11 items-center justify-center border-b-2 text-xs font-semibold ${isActive ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500"}`}
          >
            {t(item.labelKey)}
          </Link>
        );
      })}
    </div>
  );
}
