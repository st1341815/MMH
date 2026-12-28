import { notFound } from "next/navigation";

import { getFeatureToggles, type FeatureToggleKey } from "@/lib/server/feature-toggles";

/**
 * 功能关闭时的页面守卫（2026-12-27，2026-12-27 二次改：页面也隐藏）。
 *
 * 用户要求：关掉「AI 模型 / MCP 接入说明 / 基金 API / 股票行情 API / 计划任务」后，
 * 关联页面也**不再显示**——原先给的是「该功能已关闭」的占位页，仍然算一个页面；
 * 现在直接 notFound()，与「这个功能不存在」一致。想再打开就去
 * 设置 → 个性化设置 → 功能开关（那里始终留着开关，否则关了找不回来）。
 *
 * 用法（注意 children 是**函数**，不是节点）：
 *   return requireFeature("ai", () => <AISettingsContent />);
 *
 * 为什么必须是函数：如果传 `<Content />`，JSX 在调用前就被创建了，它的数据加载
 * （以及可能的有副作用查询）照样会跑，守卫等于没挡住。传函数才能做到「关掉就不加载」。
 */
export async function requireFeature(feature: FeatureToggleKey, render: () => React.ReactNode) {
  const toggles = await getFeatureToggles();
  if (!toggles[feature]) notFound();
  return render();
}
