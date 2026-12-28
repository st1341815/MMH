import FundQueryApiPage from "./client";
import { requireFeature } from "@/components/settings/FeatureDisabledGuard";

// 功能开关（2026-12-27）：基金 API 在设置首页被关掉后，直接敲地址也要挡住。
// 实际的界面是客户端组件（自己拉列表、管编辑态），所以这里只当一层服务端闸门：
// 关掉时它根本不会被渲染，也就不会发那一串 /api 请求。
export const dynamic = "force-dynamic";

export default async function Page() {
  return requireFeature("fund-api", () => <FundQueryApiPage />);
}
