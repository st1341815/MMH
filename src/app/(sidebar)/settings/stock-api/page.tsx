import StockApiSettingsPage from "./client";
import { requireFeature } from "@/components/settings/FeatureDisabledGuard";

// 功能开关（2026-12-27）：股票行情 API 在设置首页被关掉后，直接敲地址也要挡住。
// 界面本身是客户端组件，这里只加一层服务端闸门：关掉时不渲染，也就不会去拉行情配置。
export const dynamic = "force-dynamic";

export default async function Page() {
  return requireFeature("stock-api", () => <StockApiSettingsPage />);
}
