"use client";

import { useEffect, useState } from "react";
import { Copy } from "lucide-react";

import {
  SettingsPageHeader,
  useHideSettingDescriptions,
} from "@/components/settings/SettingsPageScaffold";
import { useI18n } from "@/lib/i18n";

// [FORK] 手机网关。管理功能刻意不放在网页上：7776 要对外反代给手机用，
// 在这条链路上开管理入口等于把账本管理面暴露到公网。
const GATEWAY_DIR =
  "/vol1/@appshare/octop-native/data/.octop/agents/ZJRYZS/generated/mmh-memo/gateway";

const COMMANDS = [
  { id: "add", label: "签发", cmd: "python3 gw.py -c config.json key add --name <名称> --scope write" },
  { id: "list", label: "列表", cmd: "python3 gw.py -c config.json key list" },
  { id: "revoke", label: "吊销", cmd: "python3 gw.py -c config.json key revoke --name <名称>" },
  { id: "delete", label: "删除", cmd: "python3 gw.py -c config.json key revoke --name <名称> --purge" },
];

export default function GatewaySettingsPage() {
  const { t } = useI18n();
  const hideDescriptions = useHideSettingDescriptions();
  const [endpoint, setEndpoint] = useState("");
  const [copied, setCopied] = useState("");

  useEffect(() => {
    setEndpoint(`${window.location.protocol}//${window.location.hostname}:7776`);
  }, []);

  async function copy(text: string, id: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
      } catch {
        /* 复制失败不阻断 */
      }
      document.body.removeChild(ta);
    }
    setCopied(id);
    window.setTimeout(() => setCopied(""), 1500);
  }

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 px-4 py-6">
      <SettingsPageHeader
        title={t("settings.gateway")}
        description={hideDescriptions ? undefined : t("settings.gateway.intro")}
      />

      <section className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div className="text-xs font-medium text-slate-500">{t("settings.gateway.endpoint")}</div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <code className="flex-1 truncate rounded-lg bg-slate-50 px-3 py-2 font-mono text-sm text-slate-800 ring-1 ring-slate-200">
            {endpoint || "…"}
          </code>
          <button
            type="button"
            onClick={() => copy(endpoint, "endpoint")}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
          >
            <Copy className="h-3.5 w-3.5" />
            {copied === "endpoint" ? t("settings.gateway.copied") : t("settings.gateway.copy")}
          </button>
        </div>
      </section>

      <section className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div className="text-xs font-medium text-slate-500">{t("settings.gateway.commands")}</div>
        <p className="mt-1 break-all font-mono text-xs text-slate-400">cd {GATEWAY_DIR}</p>
        <div className="mt-3 space-y-2">
          {COMMANDS.map((item) => (
            <div key={item.id} className="flex flex-wrap items-center gap-2">
              <span className="w-10 shrink-0 text-xs text-slate-500">{item.label}</span>
              <code className="flex-1 overflow-x-auto whitespace-nowrap rounded-lg bg-slate-50 px-2.5 py-1.5 font-mono text-xs text-slate-800 ring-1 ring-slate-200">
                {item.cmd}
              </code>
              <button
                type="button"
                onClick={() => copy(item.cmd, item.id)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
              >
                <Copy className="h-3 w-3" />
                {copied === item.id ? t("settings.gateway.copied") : t("settings.gateway.copy")}
              </button>
            </div>
          ))}
        </div>
      </section>

      {hideDescriptions ? null : (
        <p className="rounded-2xl bg-slate-50 p-4 text-sm leading-6 text-slate-600 ring-1 ring-slate-200">
          {t("settings.gateway.why")}
        </p>
      )}
    </div>
  );
}
