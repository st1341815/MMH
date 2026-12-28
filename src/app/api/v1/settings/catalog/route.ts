import { NextResponse } from "next/server";

import {
  getSettingsCatalogForSurface,
  getSettingsCatalogWithoutHiddenItems,
  omitDisabledFeatureGroups,
  type SettingsSurface,
} from "@/lib/settings/catalog";
import { getFeatureToggles } from "@/lib/server/feature-toggles";

/**
 * GET /api/v1/settings/catalog?surface=web|android
 *
 * Returns the shared settings catalog used by Web and Android.
 * Hidden entries are stripped on every branch, including the surface-less
 * fallback.
 *
 * 功能开关关掉的项（AI 模型 / MCP 接入说明 / 基金 API / 股票行情 API）同样在这里
 * 剔除（2026-12-27）：设置左侧导航是客户端拉这份目录渲染的，不滤就会漏出来。
 *
 * Success: { ok: true, data: SettingsCatalog }
 * Failure: { ok: false, error: string }
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const surface = url.searchParams.get("surface");
  const featureToggles = await getFeatureToggles();

  if (!surface) {
    const catalog = getSettingsCatalogWithoutHiddenItems();
    return NextResponse.json({
      ok: true,
      data: { ...catalog, groups: omitDisabledFeatureGroups(catalog.groups, featureToggles) },
    });
  }

  if (surface !== "web" && surface !== "android") {
    return NextResponse.json({ ok: false, code: "INVALID_SURFACE", error: "surface must be web or android" }, { status: 400 });
  }

  const catalog = getSettingsCatalogForSurface(surface as SettingsSurface);
  return NextResponse.json({
    ok: true,
    data: { ...catalog, groups: omitDisabledFeatureGroups(catalog.groups, featureToggles) },
  });
}
