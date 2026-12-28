import { prisma } from "@/lib/db/prisma";
import { decrypt, getOrCreateMasterKey, isEncrypted } from "@/lib/auth/encrypt";
import AISettingsClient, { type InitialAiChannel } from "./client";
import { requireFeature } from "@/components/settings/FeatureDisabledGuard";

export const dynamic = "force-dynamic";

async function loadInitialAiConfig(): Promise<{
  channels: InitialAiChannel[];
  activeModelId: string | null;
}> {
  const [channels, activeModel] = await Promise.all([
    prisma.aiChannel.findMany({
      orderBy: { createdAt: "asc" },
      include: { AiModel: { orderBy: { createdAt: "asc" } } },
    }),
    prisma.aiModel.findFirst({ where: { active: true }, select: { id: true } }),
  ]);

  const masterKey = await getOrCreateMasterKey();
  return {
    activeModelId: activeModel?.id ?? null,
    channels: channels.map((channel) => ({
      id: channel.id,
      name: channel.name,
      channelType: channel.channelType,
      baseUrl: channel.baseUrl,
      apiKey: channel.apiKey && isEncrypted(channel.apiKey) ? decrypt(channel.apiKey, masterKey) : channel.apiKey ?? "",
      AiModel: channel.AiModel.map((model) => ({
        id: model.id,
        name: model.name,
        model: model.model,
        vision: model.vision,
        apiMode: model.apiMode,
        active: model.active,
      })),
    })),
  };
}

export default async function AISettingsPage() {
  // 功能开关（2026-12-27）：AI 模型在设置首页被关掉后，这里直接敲地址也要挡住。
  // 传函数而不是节点——关掉时连数据都不去查。
  return requireFeature("ai", () => <AISettingsContent />);
}

async function AISettingsContent() {
  const initial = await loadInitialAiConfig().catch(() => ({ channels: [], activeModelId: null }));

  return (
    <AISettingsClient
      initialChannels={initial.channels}
      initialActiveModelId={initial.activeModelId}
    />
  );
}
