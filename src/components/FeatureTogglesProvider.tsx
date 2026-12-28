"use client";

/**
 * 功能开关的客户端上下文（2026-12-27 二次改）。
 *
 * 服务端在 `(sidebar)/layout.tsx` 里查一次 `getFeatureToggles()`，整体塞进来。
 * 客户端组件（顶栏/抽屉/通知铃/记账入口/设置导航…）按 key 直接判断要不要渲染
 * 某入口，不必每处再单独接一个 prop。
 *
 * 开关在「个性化设置 → 功能开关」里改完后会 `router.refresh()`：layout 重新渲染，
 * 这个 value 跟着换新，所有消费方同一拍更新。
 *
 * 默认值取「全开」：组件在没有 Provider 的孤岛（如单元渲染、错误边界）里也不会
 * 因为读不到上下文就把入口藏掉。
 */

import { createContext, useContext } from "react";

import {
  ALL_FEATURE_TOGGLES_ON,
  type FeatureToggleKey,
  type FeatureToggleState,
} from "@/lib/feature-toggles-shared";

const FeatureTogglesContext = createContext<FeatureToggleState>(ALL_FEATURE_TOGGLES_ON);

export function FeatureTogglesProvider({
  value,
  children,
}: {
  value: FeatureToggleState;
  children: React.ReactNode;
}) {
  return <FeatureTogglesContext.Provider value={value}>{children}</FeatureTogglesContext.Provider>;
}

export function useFeatureToggles(): FeatureToggleState {
  return useContext(FeatureTogglesContext);
}

/** 单个开关是否开着。关掉 = 对应入口/按钮/页面都不渲染。 */
export function useFeatureEnabled(key: FeatureToggleKey): boolean {
  return useContext(FeatureTogglesContext)[key];
}
