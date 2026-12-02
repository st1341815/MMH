"use client";

/**
 * [FORK] 费用明细图表 · 多系列折线
 *
 * 一张图上画「每个一级支出分类每月金额」：横轴是月份，每个分类一条线。
 * 分类多时服务端已经截断到 8 条 + 「其他」，这里的图例还能点着开关单条线，
 * 免得 8 条线糊成一团。
 */
import { useMemo, useState } from "react";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import { formatMoney } from "@/lib/format";
import { useI18n } from "@/lib/i18n";

export type ExpenseBreakdownChartSeries = {
  key: string;
  name: string;
  total: number;
  values: number[];
};

/**
 * 8 条线的配色：色相拉开、明度接近，打印/色弱也能分。
 * 「未分类」「其他」在末尾，尽量用中性色，避免抢主分类的视觉重量。
 */
const SERIES_COLORS = [
  "#2563eb",
  "#dc2626",
  "#0d9488",
  "#d97706",
  "#7c3aed",
  "#db2777",
  "#65a30d",
  "#0891b2",
  "#94a3b8",
  "#a16207",
];

function colorFor(index: number) {
  return SERIES_COLORS[index % SERIES_COLORS.length];
}

type ChartRow = { month: string; [seriesKey: string]: number | string };

function formatAxisAmount(value: number) {
  const abs = Math.abs(value);
  if (abs >= 100_000_000) return `${(value / 100_000_000).toFixed(1)}亿`;
  if (abs >= 10_000) return `${(value / 10_000).toFixed(abs >= 100_000 ? 0 : 1)}万`;
  return formatMoney(value);
}

function ExpenseTooltip({ active, payload, label }: any) {
  const { t } = useI18n();
  if (!active || !payload?.length) return null;
  const rows = [...payload].sort((a: any, b: any) => Number(b.value ?? 0) - Number(a.value ?? 0));
  const total = rows.reduce((sum: number, item: any) => sum + Number(item.value ?? 0), 0);
  return (
    <div className="max-w-[260px] rounded-lg border border-slate-200 bg-white p-3 text-xs shadow-lg">
      <div className="mb-1 font-medium text-slate-700">{label}</div>
      {rows.map((item: any) => (
        <div key={item.dataKey} className="flex items-center gap-2">
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: item.color }} />
          <span className="truncate text-slate-500">{item.name}</span>
          <span className="ml-auto shrink-0 font-medium tabular-nums text-slate-700">
            {formatMoney(Number(item.value ?? 0))}
          </span>
        </div>
      ))}
      <div className="mt-1 flex items-center justify-between border-t border-slate-100 pt-1 text-slate-600">
        <span>{t("reports.expenseBreakdown.monthTotal")}</span>
        <span className="font-semibold tabular-nums">{formatMoney(total)}</span>
      </div>
    </div>
  );
}

export function ExpenseBreakdownChart({
  months,
  series,
  height = 320,
}: {
  months: string[];
  series: ExpenseBreakdownChartSeries[];
  height?: number;
}) {
  const { t } = useI18n();
  const [hiddenKeys, setHiddenKeys] = useState<string[]>([]);

  const rows = useMemo<ChartRow[]>(() => {
    return months.map((month, index) => {
      const row: ChartRow = { month };
      for (const item of series) {
        row[item.key] = item.values[index] ?? 0;
      }
      return row;
    });
  }, [months, series]);

  // 跨度超过 14 个月时横轴只写 YY/MM，否则写 MM；跨年刻度靠 `YYYY-MM` 的前缀区分。
  const shortTicks = months.length > 14;
  const tickFormatter = (value: string) => {
    const text = String(value ?? "");
    if (!/^\d{4}-\d{2}$/.test(text)) return text;
    return shortTicks ? text.slice(2) : text.slice(5);
  };

  const toggle = (key: string) => {
    setHiddenKeys((current) =>
      current.includes(key) ? current.filter((item) => item !== key) : [...current, key],
    );
  };

  return (
    <div className="w-full" style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={rows} margin={{ top: 8, right: 12, bottom: 4, left: 4 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
          <XAxis
            dataKey="month"
            tick={{ fontSize: 11, fill: "#64748b" }}
            tickFormatter={tickFormatter}
            tickLine={false}
            axisLine={{ stroke: "#e2e8f0" }}
            minTickGap={8}
          />
          <YAxis
            tick={{ fontSize: 11, fill: "#64748b" }}
            tickFormatter={formatAxisAmount}
            tickLine={false}
            axisLine={false}
            width={64}
          />
          <Tooltip content={<ExpenseTooltip />} />
          <Legend
            wrapperStyle={{ fontSize: 12, paddingTop: 8 }}
            iconType="circle"
            iconSize={8}
            onClick={(entry: any) => toggle(String(entry?.dataKey ?? ""))}
            formatter={(value: string, entry: any) => {
              const key = String(entry?.dataKey ?? "");
              const hidden = hiddenKeys.includes(key);
              return (
                <span
                  style={{
                    color: hidden ? "#cbd5e1" : "#475569",
                    textDecoration: hidden ? "line-through" : "none",
                    cursor: "pointer",
                  }}
                >
                  {value}
                </span>
              );
            }}
          />
          {series.map((item, index) => (
            <Line
              key={item.key}
              type="monotone"
              dataKey={item.key}
              name={item.name}
              stroke={colorFor(index)}
              strokeWidth={2}
              dot={months.length <= 24 ? { r: 2.5, strokeWidth: 0, fill: colorFor(index) } : false}
              activeDot={{ r: 4 }}
              hide={hiddenKeys.includes(item.key)}
              connectNulls
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
      <div className="sr-only">{t("reports.expenseBreakdown.chartHint")}</div>
    </div>
  );
}

export default ExpenseBreakdownChart;
