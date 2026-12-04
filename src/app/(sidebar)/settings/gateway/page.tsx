"use client";

import { useCallback, useEffect, useState } from "react";
import { Copy, KeyRound, Loader2, Plus, Trash2 } from "lucide-react";

import {
  SettingsPageHeader,
  useHideSettingDescriptions,
} from "@/components/settings/SettingsPageScaffold";
import { useI18n } from "@/lib/i18n";

// [FORK] 手机网关。Key 在这里签发，但网关本身只暴露手机 API ——
// 7776 要对外反代，网页只跟 MMH 说话，MMH 再用共享令牌调网关管理接口。

type GatewayKey = {
  id: string;
  name: string;
  scope: "read" | "write";
  fingerprint: string;
  createdAt: string | null;
  lastUsedAt: number | null;
  enabled: boolean;
};

function fmtLastUsed(value: number | null) {
  if (!value) return "—";
  const d = new Date(value * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function GatewaySettingsPage() {
  const { t } = useI18n();
  const hideDescriptions = useHideSettingDescriptions();
  const [endpoint, setEndpoint] = useState("");
  const [keys, setKeys] = useState<GatewayKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"read" | "write">("write");
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState("");
  const [copied, setCopied] = useState("");

  useEffect(() => {
    setEndpoint(`${window.location.protocol}//${window.location.hostname}:7776`);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/v1/settings/gateway/keys", { cache: "no-store" });
      const payload = await res.json();
      if (!payload.ok) {
        setError(payload.error || "加载失败");
        setKeys([]);
      } else {
        setKeys(payload.data?.keys ?? []);
      }
    } catch {
      setError("加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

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

  async function create() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/v1/settings/gateway/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim(), scope }),
      });
      const payload = await res.json();
      if (!payload.ok) {
        setError(payload.error || "生成失败");
      } else {
        setIssued(payload.data?.key ?? "");
        setFormOpen(false);
        setName("");
        await load();
      }
    } catch {
      setError("生成失败");
    } finally {
      setBusy(false);
    }
  }

  async function remove(key: GatewayKey) {
    if (!window.confirm(`${t("settings.gateway.revoke")} ${key.name}？`)) return;
    setError("");
    try {
      const res = await fetch(
        `/api/v1/settings/gateway/keys?name=${encodeURIComponent(key.name)}${key.enabled ? "" : "&purge=1"}`,
        { method: "DELETE" },
      );
      const payload = await res.json();
      if (!payload.ok) setError(payload.error || "操作失败");
      await load();
    } catch {
      setError("操作失败");
    }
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
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
            <KeyRound className="h-3.5 w-3.5" />
            {t("settings.gateway.keysTitle")}
          </div>
          <button
            type="button"
            onClick={() => {
              setFormOpen((v) => !v);
              setIssued("");
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-700"
          >
            <Plus className="h-3.5 w-3.5" />
            {t("settings.gateway.generate")}
          </button>
        </div>

        {formOpen ? (
          <div className="mt-3 space-y-2 rounded-xl bg-slate-50 p-3 ring-1 ring-slate-200">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("settings.gateway.namePlaceholder")}
              maxLength={64}
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:border-slate-400"
            />
            <div className="flex flex-wrap items-center gap-2">
              {(["write", "read"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setScope(value)}
                  className={`rounded-lg px-2.5 py-1.5 text-xs ring-1 ${
                    scope === value
                      ? "bg-slate-900 text-white ring-slate-900"
                      : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50"
                  }`}
                >
                  {value === "write" ? t("settings.gateway.scopeWrite") : t("settings.gateway.scopeRead")}
                </button>
              ))}
              <button
                type="button"
                onClick={() => void create()}
                disabled={busy || !name.trim()}
                className="ml-auto inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                {t("settings.gateway.generate")}
              </button>
            </div>
          </div>
        ) : null}

        {issued ? (
          <div className="mt-3 rounded-xl bg-amber-50 p-3 ring-1 ring-amber-200">
            <div className="text-xs font-medium text-amber-800">{t("settings.gateway.keyOnce")}</div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="flex-1 break-all rounded-lg bg-white px-2.5 py-1.5 font-mono text-xs text-slate-800 ring-1 ring-amber-200">
                {issued}
              </code>
              <button
                type="button"
                onClick={() => copy(issued, "issued")}
                className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-white px-2 py-1 text-xs text-amber-800 hover:bg-amber-100"
              >
                <Copy className="h-3 w-3" />
                {copied === "issued" ? t("settings.gateway.copied") : t("settings.gateway.copy")}
              </button>
            </div>
          </div>
        ) : null}

        {error ? (
          <p className="mt-3 rounded-xl bg-rose-50 p-3 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>
        ) : null}

        {loading ? (
          <p className="mt-3 flex items-center gap-2 text-xs text-slate-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("common.loading")}
          </p>
        ) : keys.length === 0 ? (
          <p className="mt-3 text-xs text-slate-400">{t("settings.gateway.empty")}</p>
        ) : (
          <div className="mt-3 space-y-2">
            {keys.map((key) => (
              <div
                key={key.id}
                className="flex flex-wrap items-center gap-2 rounded-xl bg-slate-50 px-3 py-2 ring-1 ring-slate-200"
              >
                <span className="text-sm font-medium text-slate-800">{key.name}</span>
                <span className="rounded bg-white px-1.5 py-0.5 text-[11px] text-slate-500 ring-1 ring-slate-200">
                  {key.scope === "write" ? t("settings.gateway.scopeWrite") : t("settings.gateway.scopeRead")}
                </span>
                <span className="font-mono text-[11px] text-slate-400">{key.fingerprint}</span>
                <span className="text-[11px] text-slate-400">{fmtLastUsed(key.lastUsedAt)}</span>
                <span
                  className={`rounded px-1.5 py-0.5 text-[11px] ring-1 ${
                    key.enabled
                      ? "bg-emerald-50 text-emerald-700 ring-emerald-200"
                      : "bg-slate-100 text-slate-500 ring-slate-200"
                  }`}
                >
                  {key.enabled ? t("settings.gateway.enabled") : t("settings.gateway.revoked")}
                </span>
                <button
                  type="button"
                  onClick={() => void remove(key)}
                  className="ml-auto inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-600 hover:bg-rose-50 hover:text-rose-700"
                >
                  <Trash2 className="h-3 w-3" />
                  {key.enabled ? t("settings.gateway.revoke") : t("common.delete")}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {hideDescriptions ? null : (
        <p className="rounded-2xl bg-slate-50 p-4 text-sm leading-6 text-slate-600 ring-1 ring-slate-200">
          {t("settings.gateway.why")}
        </p>
      )}
    </div>
  );
}
