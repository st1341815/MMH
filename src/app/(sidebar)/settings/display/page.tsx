import { getFeatureToggles } from "@/lib/server/feature-toggles";
import DisplaySettingsClient from "./client";

/**
 * 个性化设置（/settings/display）。
 *
 * 2026-12-27：拆出这层服务端组件只为把「功能开关」的真值当 props 交给客户端——
 * 页面主体是 `"use client"`（几十个偏好项都在里面直接调接口），自己在 useEffect 里
 * 拉开关的话，首屏会先按「全开」画一遍再翻面（4 个开关明显闪一下）。
 * 读取失败时 `getFeatureToggles` 本身按全开兜底，不会把功能显示成关。
 */
export const dynamic = "force-dynamic";

export default async function DisplaySettingsPage() {
  const initialFeatureToggles = await getFeatureToggles();
  return <DisplaySettingsClient initialFeatureToggles={initialFeatureToggles} />;
}
