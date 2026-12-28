import { AccountKind, TransactionType } from "@prisma/client";

import { isLegacyDepositAccount, isPureInvestmentAccount } from "@/lib/account-kind-utils";
import { normalizeCurrency } from "@/lib/currency";
import { toNumber, todayDateBusinessYmd } from "@/lib/date-utils";
import { prisma } from "@/lib/db/prisma";
import { resolveHouseholdTimeZone } from "@/lib/server/business-time-zone";
import type { HouseholdContext } from "@/lib/server/household-scope";
import { buildFxConverter } from "@/lib/server/overview-summary";
import { getIncomeExpenseStatisticAmount } from "@/lib/transaction-statistics";

/** 概览「收支热力图」的一天：金额已折算到本位币，正数恒表示流入 / 流出。 */
export type CashflowHeatmapDay = {
  /** YYYY-MM-DD（账簿业务时区的自然日）。 */
  date: string;
  income: number;
  expense: number;
};

export type CashflowHeatmapResult = {
  year: number;
  baseCurrency: string;
  /** 只有当天有收入或支出时才出现；客户端把缺失的日期当作 0。 */
  days: CashflowHeatmapDay[];
  /** 可切换的年份（含当前业务年份，最多 12 个）。 */
  years: number[];
  totalIncome: number;
  totalExpense: number;
  missingFxCurrencies: string[];
};

const round2 = (value: number) => Math.round(value * 100) / 100;
const MAX_YEARS = 12;

/**
 * 概览「收支热力图」的数据源：某一自然年内逐日的收入 / 支出。
 *
 * 口径**逐条对齐** `computeOverviewSummary` 里的「本月收入 / 支出」与「近 12 个月收支」
 * （overview-summary.ts）：同一批账户（资金类 + 往来款 + 历史存款账户，排除投资 / 信用卡 /
 * 贷款 / 保险）、同一套 income / expense / transfer 判定、同一个 `getIncomeExpenseStatisticAmount`、
 * 同一个本位币折算。两边数字必须能对上 —— 热力图全年合计就该等于 12 个月柱形图的总和。
 *
 * 上限与月度口径一致：当年只统计到「今天」（未来记账的预约流水不算已发生）。
 */
export async function computeCashflowHeatmap(
  ctx: HouseholdContext,
  year: number,
): Promise<CashflowHeatmapResult> {
  const { hidFilter } = ctx;
  const businessToday = todayDateBusinessYmd(await resolveHouseholdTimeZone(ctx.hidFilter.householdId));
  const todayYear = Number(businessToday.slice(0, 4));
  const [capYear, capMonth, capDay] = businessToday.split("-").map(Number);
  const businessTomorrow = new Date(Date.UTC(capYear, capMonth - 1, capDay + 1));

  const yearStart = new Date(Date.UTC(year, 0, 1));
  const yearEnd = new Date(Date.UTC(year + 1, 0, 1));
  // 当年截到今天（与月度口径一致）；往年整年。
  const queryEnd = year === todayYear && businessTomorrow < yearEnd ? businessTomorrow : yearEnd;

  const accounts = await prisma.account.findMany({
    where: { isActive: true, isPlaceholder: { not: true }, ...hidFilter },
    select: { id: true, kind: true, currency: true, investProductType: true, fixedAssetType: true },
  });

  const fx = await buildFxConverter(
    ctx.householdId,
    accounts.map((account) => account.currency),
  );

  // 与月度收支统计同一批账户（见 overview-summary.ts 的 monthlyStatAccounts）：
  // 排除纯投资账户 / 信用卡 / 贷款 / 保险；历史存款账户单列进来（它们本来被
  // isLegacyDepositAccount 排除在 dailyBaseAccounts 之外）。
  const statAccounts = [
    ...accounts.filter(
      (account) =>
        !isPureInvestmentAccount(account) &&
        !isLegacyDepositAccount(account) &&
        account.kind !== AccountKind.bank_credit &&
        account.kind !== AccountKind.loan &&
        account.kind !== AccountKind.insurance,
    ),
    ...accounts.filter(isLegacyDepositAccount),
  ];
  const statAccountIds = statAccounts.map((account) => account.id);
  const statAccountIdSet = new Set(statAccountIds);
  const currencyByAccountId = new Map(
    statAccounts.map((account) => [account.id, normalizeCurrency(account.currency)]),
  );

  const byDate = new Map<string, CashflowHeatmapDay>();

  if (statAccountIds.length > 0 && queryEnd > yearStart) {
    const entries = await prisma.txRecord.findMany({
      where: {
        deletedAt: null,
        ...hidFilter,
        date: { gte: yearStart, lt: queryEnd },
        OR: [
          { accountId: { in: statAccountIds } },
          { toAccountId: { in: statAccountIds } },
        ],
      },
      select: { type: true, amount: true, accountId: true, toAccountId: true, date: true },
    });

    for (const entry of entries) {
      const amount = toNumber(entry.amount);
      const isToStat = statAccountIdSet.has(entry.toAccountId ?? "");
      const isFromStat = statAccountIdSet.has(entry.accountId);
      const convertFor = (value: number, accountId: string | null | undefined) =>
        fx.convertForTotal(value, currencyByAccountId.get(accountId ?? ""));

      let income = 0;
      let expense = 0;
      if (entry.type === TransactionType.income) {
        // 收入记录的收款账户写在 accountId（toAccountId 只有转账 / 投资才有值）。
        const statAccountId = isFromStat ? entry.accountId : isToStat ? entry.toAccountId : null;
        if (statAccountId) {
          income = convertFor(getIncomeExpenseStatisticAmount(entry.type, amount), statAccountId);
        }
      } else if (entry.type === TransactionType.expense && isFromStat) {
        expense = convertFor(getIncomeExpenseStatisticAmount(entry.type, amount), entry.accountId);
      } else if (entry.type === TransactionType.transfer) {
        if (isToStat && !isFromStat) income = Math.abs(convertFor(amount, entry.toAccountId));
        if (isFromStat && !isToStat) expense = Math.abs(convertFor(amount, entry.accountId));
      }
      if (income === 0 && expense === 0) continue;

      const dateKey = entry.date.toISOString().slice(0, 10);
      const row = byDate.get(dateKey) ?? { date: dateKey, income: 0, expense: 0 };
      row.income += income;
      row.expense += expense;
      byDate.set(dateKey, row);
    }
  }

  const days = Array.from(byDate.values())
    .map((row) => ({ date: row.date, income: round2(row.income), expense: round2(row.expense) }))
    .sort((a, b) => a.date.localeCompare(b.date));

  // 可选年份：库里有流水的年份区间 ∪ 当前业务年份；最早那一年之前再留一年，
  // 这样「上一年」按钮永远点得动，也能切到没有数据的年份看空态。
  const bounds = await prisma.txRecord.aggregate({
    where: { deletedAt: null, ...hidFilter },
    _min: { date: true },
    _max: { date: true },
  });
  // ⚠️ 不能把「正在查看的 year」算进上下界：那样每点一次「上一年」窗口就往下漂一年。
  const minYear = Math.max(1970, Math.min(
    bounds._min.date ? bounds._min.date.getUTCFullYear() : todayYear,
    todayYear,
  ) - 1);
  const maxYear = Math.max(
    bounds._max.date ? bounds._max.date.getUTCFullYear() : todayYear,
    todayYear,
  );
  let years: number[] = [];
  for (let cursor = minYear; cursor <= maxYear; cursor += 1) years.push(cursor);
  if (years.length > MAX_YEARS) {
    // 年份太多时保留最近的 12 个，且一定包含当前查看的这一年。
    const start = Math.max(minYear, maxYear - MAX_YEARS + 1);
    years = [];
    for (let cursor = start; cursor <= maxYear; cursor += 1) years.push(cursor);
    if (!years.includes(year)) years = [...years, year].sort((a, b) => a - b);
  }

  return {
    year,
    baseCurrency: fx.baseCurrency,
    days,
    years,
    totalIncome: round2(days.reduce((sum, day) => sum + day.income, 0)),
    totalExpense: round2(days.reduce((sum, day) => sum + day.expense, 0)),
    missingFxCurrencies: fx.missingCurrencies,
  };
}
