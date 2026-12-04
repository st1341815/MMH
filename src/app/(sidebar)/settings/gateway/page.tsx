"use client";

import { useEffect, useState } from "react";
import { Copy, ExternalLink } from "lucide-react";

import {
  SettingsActionButton,
  SettingsPageHeader,
  useHideSettingDescriptions,
} from "@/components/settings/SettingsPageScaffold";
import { useI18n } from "@/lib/i18n";

// [FORK] 手机网关管理台入口。
//
// 管理台跑在网关的独立端口（默认 7778），只绑内网网卡；这里只做入口，
// 不在 MMH 侧保存网关凭据，也不代理它的接口 —— 少一条通往账本管理面的通道。
//
// 地址是可编辑的：从外网打开 MMH 时 window.location.hostname 是公网域名，
// 拼出来的 7778 地址必然打不开（那个端口没有做映射，也只在回环之外的内网
// 网卡上监听）。所以允许手填内网 IP，并记在 localStorage 里。
const DEFAULT_ADMIN_PORT = process.env.NEXT_PUBLIC_MMH_GATEWAY_ADMIN_PORT ?? "7778";
const STORAGE_KEY = "mmh_gateway_admin_url";

export default function GatewaySettingsPage() {
  const { t } = useI18n();
  const hideDescriptions = useHideSettingDescriptions();
  const [adminUrl, setAdminUrl] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored) {
      setAdminUrl(stored);
      return;
    }
    // 管理台是 http；用 hostname 而不是 origin，避免从 https 页面推出 https 地址。
    setAdminUrl(`http://${window.location.hostname}:${DEFAULT_ADMIN_PORT}/admin`);
  }, []);

  function update(value: string) {
    setAdminUrl(value);
    setSaved(false);
  }

  function persist() {
    const trimmed = adminUrl.trim();
    setAdminUrl(trimmed);
    window.localStorage.setItem(STORAGE_KEY, trimmed);
    setSaved(true);
    window.setTimeout(() => setSaved(false), 2000);
  }

  function resetToDefault() {
    const fallback = `http://${window.location.hostname}:${DEFAULT_ADMIN_PORT}/admin`;
    window.localStorage.removeItem(STORAGE_KEY);
    setAdminUrl(fallback);
    setSaved(false);
  }

  function openConsole() {
    const target = adminUrl.trim();
    if (target) window.open(target, "_blank", "noopener,noreferrer");
  }

  async function copyUrl() {
    const target = adminUrl.trim();
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target);
      setSaved(true);
    } catch {
      // 内网 http 不是安全上下文，clipboard API 不可用，退回 execCommand
      const area = document.createElement("textarea");
      area.value = target;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
        setSaved(true);
      } catch {
        // 复制失败不影响其它操作
      }
      document.body.removeChild(area);
    }
    window.setTimeout(() => setSaved(false), 2000);
  }

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 px-4 py-6">
      <SettingsPageHeader
        title={t("settings.gateway")}
        description={hideDescriptions ? undefined : t("settings.gateway.intro")}
      />

      <section className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <label className="text-xs font-medium text-slate-500" htmlFor="gateway-admin-url">
          {t("settings.gateway.adminLabel")}
        </label>
        <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            id="gateway-admin-url"
            value={adminUrl}
            onChange={(event) => update(event.target.value)}
            onBlur={persist}
            spellCheck={false}
            autoComplete="off"
            className="min-w-0 flex-1 rounded-lg bg-slate-50 px-3 py-2 font-mono text-sm text-slate-800 outline-none ring-1 ring-slate-200 transition focus:bg-white focus:ring-blue-300"
          />
          <div className="flex shrink-0 items-center gap-2">
            <SettingsActionButton
              label={t("settings.gateway.open")}
              variant="view"
              icon={<ExternalLink className="h-3.5 w-3.5" />}
              onClick={openConsole}
            />
            <SettingsActionButton
              label={saved ? t("settings.gateway.copied") : t("settings.gateway.copy")}
              variant="copy"
              icon={<Copy className="h-3.5 w-3.5" />}
              onClick={copyUrl}
            />
          </div>
        </div>
        <button
          type="button"
          onClick={resetToDefault}
          className="mt-2 text-xs text-slate-400 underline-offset-2 transition hover:text-slate-600 hover:underline"
        >
          {t("settings.gateway.reset")}
        </button>
      </section>

      {!hideDescriptions && (
        <section className="space-y-3 rounded-2xl bg-slate-50 p-4 text-sm leading-6 text-slate-600 ring-1 ring-slate-200">
          <p>{t("settings.gateway.why")}</p>
          <p>{t("settings.gateway.forgot")}</p>
        </section>
      )}
    </div>
  );
}
