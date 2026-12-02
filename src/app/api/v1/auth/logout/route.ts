import { NextRequest, NextResponse } from "next/server";
import {
  HOUSEHOLD_COOKIE,
  SESSION_COOKIES,
  USERNAME_COOKIE,
  USER_ID_COOKIE,
  expiredSessionCookieOptions,
} from "@/lib/server/session-cookies";
// [FORK] 操作日志：退出登录留痕（/api/v1/auth 在 PUBLIC_PATHS 里，proxy 不会记录）
import { recordOperation } from "@/lib/server/operation-log";

export async function POST(req: NextRequest) {
  const response = NextResponse.json({ ok: true });
  const options = expiredSessionCookieOptions(req);

  const logoutIp = (req.headers.get("x-forwarded-for") ?? "").split(",")[0]?.trim() || req.headers.get("x-real-ip");
  void recordOperation({
    module: "登录",
    action: "退出登录",
    method: "POST",
    path: req.nextUrl.pathname,
    householdId: req.cookies.get(HOUSEHOLD_COOKIE)?.value ?? null,
    userId: req.cookies.get(USER_ID_COOKIE)?.value ?? null,
    username: req.cookies.get(USERNAME_COOKIE)?.value ?? null,
    result: "success",
    ip: logoutIp || null,
    userAgent: req.headers.get("user-agent"),
  });

  for (const name of SESSION_COOKIES) {
    response.cookies.set(name, "", options);
  }

  return response;
}
