import { NextRequest, NextResponse } from "next/server";

import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { computeCashflowHeatmap } from "@/lib/server/cashflow-heatmap";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/v1/overview/cashflow-heatmap?year=YYYY
 *
 * 概览「收支热力图」：某一自然年逐日的收入 / 支出（已折算到本位币）。
 * 口径与 `/api/v1/overview/summary` 的 monthIncome / monthExpense 完全一致。
 *
 * Response 200:
 * {
 *   ok: true,
 *   data: {
 *     year: number,
 *     baseCurrency: string,
 *     days: [{ date: "YYYY-MM-DD", income: number, expense: number }],  // 仅非零日
 *     years: number[],        // 可切换的年份（最多 12 个，含当前业务年份）
 *     totalIncome: number,
 *     totalExpense: number,
 *     missingFxCurrencies: string[]
 *   }
 * }
 *
 * Response 400: { ok: false, code: "INVALID_YEAR", error: string }
 * Response 500: { ok: false, code: "INTERNAL_ERROR", error: string }
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await getApiHouseholdScope(req);
    const raw = new URL(req.url).searchParams.get("year");
    const parsed = raw == null || raw.trim() === "" ? NaN : Number(raw);
    const year = Number.isInteger(parsed) && parsed >= 1970 && parsed <= 2999
      ? parsed
      : new Date().getFullYear();
    if (raw != null && raw.trim() !== "" && !(Number.isInteger(parsed) && parsed >= 1970 && parsed <= 2999)) {
      return NextResponse.json({ ok: false, code: "INVALID_YEAR", error: "年份不正确" }, { status: 400 });
    }
    const data = await computeCashflowHeatmap(ctx, year);
    return NextResponse.json({ ok: true, data });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to read cashflow heatmap";
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: message }, { status: 500 });
  }
}
