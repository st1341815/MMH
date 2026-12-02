// [FORK] 费用明细图表（每月 × 一级支出分类）
//
// 需求：一张图看清「钱每个月都花到哪了」——横轴月份，每条线一个一级支出分类。
//
// 实现取巧但口径最稳：**不重写一遍统计逻辑**，而是直接复用
// `getIncomeExpenseReport`（groupBy=month），再把它已经算好的
// `expense.rows` 拍平成「一级分类 × 每月金额」。
//
// 为什么不自己查 txRecord：
//   收支报表里那些非显然的补正（保险支出的经济结果、垫付/报销抵扣、
//   投资收益的经济结果、钱包货基收益拆分、多币种换算、资金到账日归期……）
//   全在 income-expense-report.ts 里，任何一处漏掉，明细图就会和收支表对不上。
//   复用之后两张表天然是同一个口径，用户来回切换不会看到两个数。
//
// `expense.rows` 里父节点的 values 已经在聚合阶段递归累加过子分类
// （见 income-expense-report.ts 的 `while (parentId)` 循环），
// 所以取 `depth === 0` 的行就是该一级分类的完整月度合计，无需再求和。

import { getIncomeExpenseReport } from "@/lib/server/income-expense-report";
import type { HouseholdContext } from "@/lib/server/household-scope";
import { getServerT } from "@/lib/server/i18n";

/** 图表里最多画几条线；多出来的并进「其他」，否则颜色和图例都会糊。 */
const MAX_SERIES = 8;

/** 「其他」系列的固定 key（前端图例开关、CSV 都靠它）。 */
export const EXPENSE_BREAKDOWN_OTHER_KEY = "__other_expense_categories__";

/** 未分类行的固定 key，与 income-expense-report.ts 内部保持一致。 */
const UNCATEGORIZED_EXPENSE_KEY = "__uncategorized_expense__";

export type ExpenseBreakdownSeries = {
  key: string;
  name: string;
  total: number;
  /** 与 `months` 等长，索引对齐。 */
  values: number[];
};

export type ExpenseBreakdownReport = {
  baseCurrency: string;
  /** 期间内缺汇率、按 1:1 折算的币种；非空时页面要给出提示。 */
  missingFxCurrencies: string[];
  /** 实际生效的期间（YYYY-MM-DD），服务端会做 start <= end 归一化。 */
  start: string;
  end: string;
  /** 横轴：YYYY-MM，升序。 */
  months: string[];
  series: ExpenseBreakdownSeries[];
  /** 期间内的支出总额（= 各系列 total 之和）。 */
  grandTotal: number;
  /** 被并进「其他」的分类个数，0 表示没有截断。 */
  mergedCategoryCount: number;
};

export async function loadExpenseBreakdownReport(
  ctx: HouseholdContext,
  params: {
    start: string;
    end: string;
    /** null / 空数组 = 全部账户范围。 */
    accountIds?: string[] | null;
    maxSeries?: number;
  },
): Promise<ExpenseBreakdownReport> {
  const t = await getServerT();
  const report = await getIncomeExpenseReport(ctx, {
    start: params.start,
    end: params.end,
    groupBy: "month",
    accountIds:
      params.accountIds && params.accountIds.length > 0 ? params.accountIds : undefined,
  });

  const months = report.columns.map((column) => column.key);
  const monthCount = months.length;

  const rootRows = report.expense.rows.filter((row) => row.depth === 0);
  const allSeries: ExpenseBreakdownSeries[] = rootRows.map((row) => ({
    key: row.key,
    name: row.name,
    total: row.total,
    values: months.map((_, index) => row.values[index] ?? 0),
  }));

  // 普通分类按金额降序（图例顺序 = 视觉权重），未分类永远排最后：
  // 它不是一个真实的业务分类，混在中间会误导「哪个类花得最多」。
  const uncategorized = allSeries.filter((item) => item.key === UNCATEGORIZED_EXPENSE_KEY);
  const business = allSeries
    .filter((item) => item.key !== UNCATEGORIZED_EXPENSE_KEY && item.total !== 0)
    .sort((a, b) => b.total - a.total);

  const limit = Math.max(1, params.maxSeries ?? MAX_SERIES);
  const kept = business.slice(0, limit);
  const rest = business.slice(limit);

  let series = kept;
  if (rest.length > 0) {
    series = [
      ...kept,
      {
        key: EXPENSE_BREAKDOWN_OTHER_KEY,
        name: t("reports.expenseBreakdown.other", { count: rest.length }),
        total: rest.reduce((sum, item) => sum + item.total, 0),
        values: Array.from({ length: monthCount }, (_, index) =>
          rest.reduce((sum, item) => sum + (item.values[index] ?? 0), 0),
        ),
      },
    ];
  }
  series = [...series, ...uncategorized];

  // 用报表自带的 section 合计，而不是把 series 加起来：上面的截断/过滤
  // 只会丢「total === 0」的分类，理论差额为 0，但合计以报表为准更稳。
  const grandTotal = report.expense.total;

  return {
    baseCurrency: report.baseCurrency,
    missingFxCurrencies: report.missingFxCurrencies,
    start: report.start,
    end: report.end,
    months,
    series,
    grandTotal,
    mergedCategoryCount: rest.length,
  };
}

/** 期间内一条支出都没有（连未分类也没有）。 */
export function isEmptyExpenseBreakdown(report: ExpenseBreakdownReport) {
  return report.series.length === 0 || report.grandTotal === 0;
}
