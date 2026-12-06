import { NextRequest, NextResponse } from "next/server";

import { getCurrentUser, isAdmin } from "@/lib/server/auth";
import { getHouseholdScope } from "@/lib/server/household-scope";
import {
  purgeOperationLogs,
  queryOperationLogs,
} from "@/lib/server/operation-log";

export const runtime = "nodejs";

/**
 * [FORK] 操作日志查询接口
 *
 * GET  /api/v1/settings/operation-logs
 *   查询参数：page / pageSize / from / to / module / result / keyword / allHouseholds
 *   权限：登录即可。普通用户只能看本账簿；管理员可用 allHouseholds=1 跨账簿。
 *
 * DELETE /api/v1/settings/operation-logs
 *   Body: { olderThanDays?: number, all?: boolean }
 *   权限：仅管理员。用于手动清理旧日志（保留期外的日志平时自动清理）。
 */

function requireSignedIn(user: Awaited<ReturnType<typeof getCurrentUser>>) {
  if (!user) return { ok: false as const, code: "UNAUTHORIZED" as const, error: "未登录", status: 401 };
  return { ok: true as const };
}

export async function GET(req: NextRequest) {
  const currentUser = await getCurrentUser();
  const auth = requireSignedIn(currentUser);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  }

  const { householdId } = await getHouseholdScope();
  const searchParams = req.nextUrl.searchParams;
  const allHouseholds = searchParams.get("allHouseholds") === "1" && isAdmin(currentUser);

  try {
    const data = await queryOperationLogs({
      page: Number(searchParams.get("page") ?? 1),
      pageSize: Number(searchParams.get("pageSize") ?? 30),
      from: searchParams.get("from"),
      to: searchParams.get("to"),
      module: searchParams.get("module"),
      result: searchParams.get("result"),
      keyword: searchParams.get("keyword"),
      source: searchParams.get("source"),
      householdId,
      allHouseholds,
    });
    return NextResponse.json({
      ok: true,
      data: { ...data, allHouseholds, canPurge: isAdmin(currentUser) },
    });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "P2021") {
      // 旧库还没建表（镜像先更新、db push 未跑完）：给页面一句人话而不是 500。
      return NextResponse.json(
        { ok: false, code: "LOG_TABLE_MISSING", error: "操作日志表还不存在，重启应用完成建表后再试。" },
        { status: 503 },
      );
    }
    console.error("[operation-log] 查询失败：", error);
    return NextResponse.json(
      { ok: false, error: "读取操作日志失败，请稍后重试。" },
      { status: 500 },
    );
  }
}

export async function DELETE(req: NextRequest) {
  const currentUser = await getCurrentUser();
  const auth = requireSignedIn(currentUser);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  }
  if (!isAdmin(currentUser)) {
    return NextResponse.json({ ok: false, code: "FORBIDDEN", error: "需要管理员权限" }, { status: 403 });
  }

  let body: { olderThanDays?: unknown; all?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    body = {};
  }

  const all = body.all === true;
  const olderThanDays = Number(body.olderThanDays);
  if (!all && (!Number.isFinite(olderThanDays) || olderThanDays <= 0)) {
    return NextResponse.json(
      { ok: false, code: "INVALID_DAYS", error: "请提供要清理的天数，或勾选清空全部。" },
      { status: 400 },
    );
  }

  try {
    const { deleted } = await purgeOperationLogs({
      olderThanDays: all ? null : Math.floor(olderThanDays),
      // 清空全部日志是服务器级维护动作，跨账簿执行；按天数清理也跨账簿，
      // 否则同一台机器上其余账簿的旧日志永远清不掉。
      householdId: null,
    });
    return NextResponse.json({ ok: true, data: { deleted, all } });
  } catch (error) {
    console.error("[operation-log] 清理失败：", error);
    return NextResponse.json(
      { ok: false, error: "清理操作日志失败，请稍后重试。" },
      { status: 500 },
    );
  }
}
