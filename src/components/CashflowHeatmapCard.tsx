"use client";

import { ChevronLeft, ChevronRight, Flame } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";

import { formatCurrencyMoney } from "@/lib/format";
import { useI18n } from "@/lib/i18n";

type Granularity = "day" | "week" | "month";
type Metric = "income" | "expense";

type HeatmapDay = { date: string; income: number; expense: number };

type HeatmapPayload = {
  year: number;
  baseCurrency: string;
  /** 只有非零的日期才会出现。 */
  days: HeatmapDay[];
  years: number[];
  totalIncome: number;
  totalExpense: number;
  missingFxCurrencies?: string[];
};

type Bucket = {
  key: string;
  label: string;
  /** 悬停 / 点击时显示的日期或时间段。 */
  tip: string;
  income: number;
  expense: number;
};

type HoverState = { key: string; x: number; y: number };

const GRANULARITIES: Granularity[] = ["day", "week", "month"];
const METRICS: Metric[] = ["income", "expense"];

/**
 * 收入 / 支出各一套色系（2026-12-28 用户：两个维度分开看，模块顶部切换）。
 * 0 档是中性灰 —— 「没有数据 / 金额为零」有明确样式。
 */
const INCOME_LEVELS = ["bg-slate-100", "bg-emerald-200", "bg-emerald-300", "bg-emerald-400", "bg-emerald-500"];
const EXPENSE_LEVELS = ["bg-slate-100", "bg-rose-200", "bg-rose-300", "bg-rose-400", "bg-rose-500"];

const WEEKDAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

const pad2 = (value: number) => String(value).padStart(2, "0");
const ymd = (date: Date) =>
  `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;

/** 周一为一周之首（中文习惯），返回 0..6。 */
const mondayFirstDow = (date: Date) => (date.getUTCDay() + 6) % 7;

/** 颜色档位分界：按「非零值」的 40 / 70 / 90 分位切 4 档，颜色深浅才有区分度。 */
function buildThresholds(values: number[]) {
  // 用绝对值：某天净额可能是负的（当天退款多于支出），它仍然是一条有数据的记录。
  const positive = values.map((value) => Math.abs(value)).filter((value) => value > 0).sort((a, b) => a - b);
  if (positive.length === 0) return null;
  const pick = (quantile: number) =>
    positive[Math.min(positive.length - 1, Math.floor(quantile * positive.length))];
  return [pick(0.4), pick(0.7), pick(0.9)];
}

function levelOf(rawValue: number, thresholds: number[] | null) {
  const value = Math.abs(rawValue);
  if (!(value > 0) || !thresholds) return 0;
  if (value <= thresholds[0]) return 1;
  if (value <= thresholds[1]) return 2;
  if (value <= thresholds[2]) return 3;
  return 4;
}

/**
 * 概览「收支热力图」：一年范围，天 / 周 / 月三种粒度，**收入与支出分两个视图**，
 * 顶部按钮切换（收入 = emerald 绿系，支出 = rose 红系，颜色越深金额越大）。
 * 悬停或点击格子看时间段与收支金额，可切换年份；含加载中 / 加载失败 / 无数据三态。
 *
 * 宽度随模块自适应：天粒度按列等分铺满卡片（列宽不足 8px 时才横向滚动），
 * 周 / 月粒度用 auto-fit 栅格自动铺满。
 *
 * 数据来自 `/api/v1/overview/cashflow-heatmap`，口径与概览「本月收入 / 支出」一致。
 */
export function CashflowHeatmapCard({
  defaultYear,
  baseCurrency = "CNY",
  variant = "panel",
}: {
  defaultYear: number;
  baseCurrency?: string;
  /** panel：桌面面板（配 .panel-surface）；mobile：移动端圆角卡。 */
  variant?: "panel" | "mobile";
}) {
  const { t, language } = useI18n();
  const [year, setYear] = useState(defaultYear);
  const [granularity, setGranularity] = useState<Granularity>("day");
  const [metric, setMetric] = useState<Metric>("income");
  const [payload, setPayload] = useState<HeatmapPayload | null>(null);
  const [status, setStatus] = useState<"loading" | "error" | "ready">("loading");
  const [reloadToken, setReloadToken] = useState(0);
  const [hover, setHover] = useState<HoverState | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setHover(null);
    setPinned(null);
    fetch(`/api/v1/overview/cashflow-heatmap?year=${year}`, { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!response.ok || !body?.ok) throw new Error(body?.error ?? "request failed");
        return body.data as HeatmapPayload;
      })
      .then((data) => {
        if (cancelled) return;
        setPayload(data);
        setStatus("ready");
      })
      .catch(() => {
        if (cancelled) return;
        setPayload(null);
        setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [year, reloadToken]);

  const currency = payload?.baseCurrency ?? baseCurrency;
  const money = useCallback((value: number) => formatCurrencyMoney(value, currency), [currency]);
  const monthName = useCallback(
    (month: number) =>
      new Intl.DateTimeFormat(language, { month: "short" }).format(new Date(2000, month - 1, 1)),
    [language],
  );
  const weekdayName = useCallback(
    (index: number) => t(`investmentProfitReport.weekday.${WEEKDAY_KEYS[index]}`),
    [t],
  );

  const dayMap = useMemo(() => {
    const map = new Map<string, HeatmapDay>();
    for (const day of payload?.days ?? []) map.set(day.date, day);
    return map;
  }, [payload]);

  const buckets = useMemo<Bucket[]>(() => {
    if (!payload) return [];
    const targetYear = payload.year;
    const isLeap = (targetYear % 4 === 0 && targetYear % 100 !== 0) || targetYear % 400 === 0;
    const totalDays = isLeap ? 366 : 365;

    if (granularity === "day") {
      const list: Bucket[] = [];
      for (let index = 0; index < totalDays; index += 1) {
        const cursor = new Date(Date.UTC(targetYear, 0, 1 + index));
        const key = ymd(cursor);
        const point = dayMap.get(key);
        list.push({
          key,
          label: String(cursor.getUTCDate()),
          tip: `${key} ${weekdayName(mondayFirstDow(cursor))}`,
          income: point?.income ?? 0,
          expense: point?.expense ?? 0,
        });
      }
      return list;
    }

    if (granularity === "week") {
      // 按「周一」归并：跨年周（如 2026-12-28 ~ 2027-01-03）只累计落在本年的那几天，
      // 标签里把起止日期都写出来，不会把两个年份混成一周。
      const byWeek = new Map<string, { start: Date; income: number; expense: number }>();
      for (let index = 0; index < totalDays; index += 1) {
        const cursor = new Date(Date.UTC(targetYear, 0, 1 + index));
        const monday = new Date(cursor);
        monday.setUTCDate(cursor.getUTCDate() - mondayFirstDow(cursor));
        const key = ymd(monday);
        const point = dayMap.get(ymd(cursor));
        const row = byWeek.get(key) ?? { start: monday, income: 0, expense: 0 };
        row.income += point?.income ?? 0;
        row.expense += point?.expense ?? 0;
        byWeek.set(key, row);
      }
      return Array.from(byWeek.values())
        .sort((a, b) => a.start.getTime() - b.start.getTime())
        .map((row) => {
          const end = new Date(row.start);
          end.setUTCDate(row.start.getUTCDate() + 6);
          const startKey = ymd(row.start);
          const endKey = ymd(end);
          return {
            key: startKey,
            label: `${row.start.getUTCMonth() + 1}/${row.start.getUTCDate()}`,
            tip: `${startKey} ~ ${endKey}`,
            income: row.income,
            expense: row.expense,
          };
        });
    }

    // 月：月份天数按实际（闰年 2 月 29 天）逐日累加。
    const list: Bucket[] = [];
    for (let month = 1; month <= 12; month += 1) {
      const prefix = `${targetYear}-${pad2(month)}`;
      const daysInMonth = new Date(Date.UTC(targetYear, month, 0)).getUTCDate();
      let income = 0;
      let expense = 0;
      for (let day = 1; day <= daysInMonth; day += 1) {
        const point = dayMap.get(`${prefix}-${pad2(day)}`);
        income += point?.income ?? 0;
        expense += point?.expense ?? 0;
      }
      list.push({
        key: prefix,
        label: monthName(month),
        tip: new Intl.DateTimeFormat(language, { year: "numeric", month: "long" }).format(
          new Date(targetYear, month - 1, 1),
        ),
        income,
        expense,
      });
    }
    return list;
  }, [payload, granularity, dayMap, monthName, weekdayName, language]);

  const incomeThresholds = useMemo(() => buildThresholds(buckets.map((item) => item.income)), [buckets]);
  const expenseThresholds = useMemo(() => buildThresholds(buckets.map((item) => item.expense)), [buckets]);

  // 天粒度：7 行（周一…周日）× N 列的日历网格，首尾不足一周的位置留空。
  const dayColumns = useMemo(() => {
    if (granularity !== "day" || !payload) return [];
    const lead = mondayFirstDow(new Date(Date.UTC(payload.year, 0, 1)));
    const cells: Array<Bucket | null> = Array.from({ length: lead }, () => null);
    cells.push(...buckets);
    while (cells.length % 7 !== 0) cells.push(null);
    const columns: Array<Array<Bucket | null>> = [];
    for (let index = 0; index < cells.length; index += 7) columns.push(cells.slice(index, index + 7));
    return columns;
  }, [buckets, granularity, payload]);

  const dayMonthLabels = useMemo(
    () =>
      dayColumns.map((column) => {
        const firstOfMonth = column.find((cell) => cell && cell.label === "1");
        return firstOfMonth ? monthName(Number(firstOfMonth.key.slice(5, 7))) : "";
      }),
    [dayColumns, monthName],
  );

  const hoverBucket = hover ? buckets.find((item) => item.key === hover.key) ?? null : null;
  const pinnedBucket = pinned ? buckets.find((item) => item.key === pinned) ?? null : null;

  const years = payload?.years ?? [];
  const minYear = years.length > 0 ? years[0] : year - 1;
  const maxYear = years.length > 0 ? years[years.length - 1] : year + 1;
  const canPrev = year > minYear;
  const canNext = year < maxYear;

  const metricValue = (bucket: Bucket) => (metric === "income" ? bucket.income : bucket.expense);
  const activePalette = metric === "income" ? INCOME_LEVELS : EXPENSE_LEVELS;
  const activeThresholds = metric === "income" ? incomeThresholds : expenseThresholds;

  const renderCell = (bucket: Bucket, className: string) => {
    const level = levelOf(metricValue(bucket), activeThresholds);
    const isActive = pinned === bucket.key || hover?.key === bucket.key;
    return (
      <button
        key={bucket.key}
        type="button"
        aria-label={`${bucket.tip} · ${t("overview.heatmap.income")} ${money(bucket.income)} · ${t("overview.heatmap.expense")} ${money(bucket.expense)}`}
        aria-pressed={pinned === bucket.key}
        onClick={() => setPinned((previous) => (previous === bucket.key ? null : bucket.key))}
        onMouseEnter={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setHover({ key: bucket.key, x: rect.left + rect.width / 2, y: rect.top });
        }}
        onMouseLeave={() => setHover((previous) => (previous?.key === bucket.key ? null : previous))}
        className={`block w-full cursor-pointer rounded-[3px] transition-shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${className} ${
          activePalette[level]
        } ${isActive ? "ring-2 ring-blue-400 ring-offset-1" : ""}`}
      />
    );
  };

  const headerClass =
    variant === "mobile"
      ? "flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3 py-2.5"
      : "panel-header flex-wrap gap-2";
  const bodyClass = variant === "mobile" ? "px-3 py-3" : "px-4 py-4";

  const metricButtonClass = (item: Metric) => {
    if (metric === item) {
      return `rounded-md px-2.5 py-1 text-xs font-medium text-white shadow-sm ${
        item === "income" ? "bg-emerald-500" : "bg-rose-500"
      }`;
    }
    return "rounded-md px-2.5 py-1 text-xs font-medium text-slate-500 transition-colors hover:bg-white hover:text-slate-700";
  };

  return (
    <div className="min-w-0">
      <div className={headerClass}>
        <div className="flex min-w-0 items-center gap-2 text-sm font-semibold text-slate-800">
          <Flame className="h-4 w-4 shrink-0 text-orange-500" />
          <span className="truncate">{t("overview.heatmap.title")}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* 收入 / 支出：两个视图，切换看（2026-12-28 用户要求） */}
          <div className="flex items-center gap-0.5 rounded-lg border border-slate-200 bg-slate-50 p-0.5">
            {METRICS.map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={metric === item}
                onClick={() => {
                  setMetric(item);
                  setPinned(null);
                  setHover(null);
                }}
                className={metricButtonClass(item)}
              >
                {t(`overview.heatmap.${item}`)}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-0.5 rounded-lg border border-slate-200 bg-slate-50 p-0.5">
            {GRANULARITIES.map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={granularity === item}
                onClick={() => {
                  setGranularity(item);
                  setPinned(null);
                  setHover(null);
                }}
                className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                  granularity === item
                    ? "bg-blue-500 text-white shadow-sm"
                    : "text-slate-500 hover:bg-white hover:text-slate-700"
                }`}
              >
                {t(`overview.heatmap.granularity.${item}`)}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label={t("overview.heatmap.prevYear")}
              disabled={!canPrev}
              onClick={() => setYear((value) => value - 1)}
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <span className="min-w-[38px] text-center text-xs font-semibold tabular-nums text-slate-700">{year}</span>
            <button
              type="button"
              aria-label={t("overview.heatmap.nextYear")}
              disabled={!canNext}
              onClick={() => setYear((value) => value + 1)}
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>

      <div className={bodyClass}>
        {status === "loading" ? (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-[3px]">
              {Array.from({ length: 60 }, (_, index) => (
                <span key={index} className="h-3 w-3 animate-pulse rounded-[3px] bg-slate-100" />
              ))}
            </div>
            <div className="text-[11px] text-slate-400">{t("overview.heatmap.loading")}</div>
          </div>
        ) : status === "error" ? (
          <div className="flex flex-col items-center gap-2 py-8 text-sm text-slate-500">
            <span>{t("overview.heatmap.loadError")}</span>
            <button
              type="button"
              onClick={() => setReloadToken((value) => value + 1)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50"
            >
              {t("overview.heatmap.retry")}
            </button>
          </div>
        ) : !payload || payload.days.length === 0 ? (
          <div className="flex flex-col items-center gap-1.5 py-8 text-sm text-slate-400">
            <Flame className="h-5 w-5 text-slate-300" />
            <span>{t("overview.heatmap.empty")}</span>
          </div>
        ) : (
          <>
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                {pinnedBucket ? (
                  <>
                    <span className="font-semibold text-slate-700">{pinnedBucket.tip}</span>
                    <span
                      className={`tabular-nums ${
                        metric === "income" ? "font-semibold text-emerald-600" : "text-emerald-600"
                      }`}
                    >
                      {t("overview.heatmap.income")} {money(pinnedBucket.income)}
                    </span>
                    <span
                      className={`tabular-nums ${
                        metric === "expense" ? "font-semibold text-rose-600" : "text-rose-600"
                      }`}
                    >
                      {t("overview.heatmap.expense")} {money(pinnedBucket.expense)}
                    </span>
                  </>
                ) : (
                  <span className="text-slate-500">
                    {metric === "income" ? t("overview.heatmap.yearIncome") : t("overview.heatmap.yearExpense")}{" "}
                    <span
                      className={`font-semibold tabular-nums ${
                        metric === "income" ? "text-emerald-600" : "text-rose-600"
                      }`}
                    >
                      {money(metric === "income" ? payload.totalIncome : payload.totalExpense)}
                    </span>
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-slate-500">
                <span className="flex items-center gap-1.5">
                  <span className="font-medium text-slate-600">
                    {t(`overview.heatmap.${metric}`)}
                  </span>
                  {activePalette.slice(1).map((className) => (
                    <span key={className} className={`h-2.5 w-2.5 rounded-[2px] ${className}`} />
                  ))}
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-[2px] bg-slate-100 ring-1 ring-inset ring-slate-200" />
                  {t("overview.heatmap.noData")}
                </span>
              </div>
            </div>

            {payload.missingFxCurrencies && payload.missingFxCurrencies.length > 0 ? (
              <div className="mb-2 text-[11px] text-amber-600">
                {t("overview.missingFxRateDetail", { currencies: payload.missingFxCurrencies.join("、") })}
              </div>
            ) : null}

            {granularity === "day" ? (
              // 天粒度：列宽等分铺满卡片；窄到每列不足 8px（手机）才横向滚动。
              <div className="overflow-x-auto pb-1">
                <div
                  className="grid gap-[2px]"
                  style={{ gridTemplateColumns: `14px repeat(${dayColumns.length}, minmax(8px, 1fr))` }}
                >
                  <span />
                  {dayMonthLabels.map((label, index) => (
                    <span key={`m${index}`} className="relative h-3.5 min-w-0">
                      {label ? (
                        <span className="absolute left-0 top-0 whitespace-nowrap text-[10px] leading-none text-slate-400">
                          {label}
                        </span>
                      ) : null}
                    </span>
                  ))}
                  {WEEKDAY_KEYS.map((weekday, rowIndex) => (
                    <Fragment key={weekday}>
                      <span className="flex items-center justify-end pr-0.5 text-[10px] leading-none text-slate-400">
                        {rowIndex % 2 === 0 ? weekdayName(rowIndex) : ""}
                      </span>
                      {dayColumns.map((column, columnIndex) => {
                        const cell = column[rowIndex];
                        return cell ? (
                          renderCell(cell, "aspect-square")
                        ) : (
                          <span key={`e${rowIndex}-${columnIndex}`} className="aspect-square w-full" />
                        );
                      })}
                    </Fragment>
                  ))}
                </div>
              </div>
            ) : (
              <div
                className="grid gap-1.5"
                style={{
                  gridTemplateColumns: `repeat(auto-fit, minmax(${granularity === "week" ? 44 : 56}px, 1fr))`,
                }}
              >
                {buckets.map((bucket) => (
                  <div key={bucket.key} className="flex min-w-0 flex-col gap-1">
                    {renderCell(bucket, "h-8")}
                    <span className="truncate text-[10px] leading-none text-slate-400">{bucket.label}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="mt-2 text-[11px] text-slate-400">{t("overview.heatmap.hint")}</div>

            {hover && hoverBucket ? (
              <div
                className="pointer-events-none fixed z-50 -translate-x-1/2 -translate-y-full rounded-lg bg-slate-900/95 px-2.5 py-1.5 text-[11px] leading-tight text-white shadow-lg"
                style={{ left: hover.x, top: hover.y - 6 }}
              >
                <div className="font-medium">{hoverBucket.tip}</div>
                <div
                  className={`mt-0.5 tabular-nums text-emerald-300 ${
                    metric === "income" ? "font-semibold" : "opacity-70"
                  }`}
                >
                  {t("overview.heatmap.income")} {money(hoverBucket.income)}
                </div>
                <div
                  className={`tabular-nums text-rose-300 ${metric === "expense" ? "font-semibold" : "opacity-70"}`}
                >
                  {t("overview.heatmap.expense")} {money(hoverBucket.expense)}
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
