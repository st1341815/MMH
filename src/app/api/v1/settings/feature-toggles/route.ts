import { NextRequest, NextResponse } from "next/server";

import { getCurrentUser, isAdmin } from "@/lib/server/auth";
import {
  FEATURE_TOGGLES,
  getFeatureToggles,
  setFeatureToggle,
  type FeatureToggleKey,
} from "@/lib/server/feature-toggles";

/**
 * GET  /api/v1/settings/feature-toggles
 *   → { ok, toggles: { ai, mcp, "fund-api", "stock-api" } }
 *
 * PUT  /api/v1/settings/feature-toggles
 *   body: { key: "ai", enabled: false }
 *   → { ok, toggles: {...} }
 *
 * 这是**部署级**开关（改的是这台机器要不要提供该能力），所以写操作要求管理员。
 */

async function requireAdmin(): Promise<{ ok: true } | { ok: false; response: NextResponse }> {
  const user = await getCurrentUser();
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, code: "UNAUTHORIZED", error: "请先登录。" },
        { status: 401 },
      ),
    };
  }
  if (!isAdmin(user)) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, code: "ADMIN_REQUIRED", error: "需要管理员权限才能修改功能开关。" },
        { status: 403 },
      ),
    };
  }
  return { ok: true };
}

export async function GET() {
  const toggles = await getFeatureToggles();
  return NextResponse.json({ ok: true, toggles });
}

export async function PUT(req: NextRequest) {
  const auth = await requireAdmin();
  if (!auth.ok) return auth.response;

  const body = await req.json().catch(() => ({}));
  const { key, enabled } = body as { key?: unknown; enabled?: unknown };

  if (typeof key !== "string" || !FEATURE_TOGGLES.includes(key as FeatureToggleKey)) {
    return NextResponse.json(
      { ok: false, code: "INVALID_FEATURE", error: `未知的功能开关：${String(key)}` },
      { status: 400 },
    );
  }
  if (typeof enabled !== "boolean") {
    return NextResponse.json(
      { ok: false, code: "INVALID_VALUE", error: "enabled 必须是布尔值。" },
      { status: 400 },
    );
  }

  await setFeatureToggle(key as FeatureToggleKey, enabled);
  const toggles = await getFeatureToggles();
  return NextResponse.json({ ok: true, toggles });
}
