"use client";

/**
 * [FORK] 备份包体检页面
 *
 * 列出自动备份目录里的每个包：类型、大小、加密与否、属于哪本账簿，
 * 以及最关键的——能不能恢复到当前这套部署。
 *
 * 纯只读。入口：/settings/backup-inspect（未接入设置首页导航，避免改动上游 catalog）。
 */
import { useEffect, useMemo, useState } from "react";

import { withBasePath } from "@/lib/base-path";

type Inspection = {
  name: string;
  sizeBytes: number;
  modifiedAt: string;
  packageType: string;
  container: string;
  encrypted: boolean;
  householdName: string;
  backupScope: string;
  exportedAt: string;
  restorableHere: boolean;
  reason: string;
};

type InspectResponse = {
  ok: boolean;
  directory?: string;
  engine?: string;
  totalBytes?: number;
  restorableCount?: number;
  files?: Inspection[];
  error?: string;
  code?: string;
};

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatTime(iso: string) {
  if (!iso) return "-";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", { hour12: false });
}

function packageTypeLabel(file: Inspection) {
  if (file.container === "sqlite-snapshot") return "整库快照";
  if (file.packageType.includes("sqlite")) return "整库快照";
  if (file.packageType === "unknown") return "未知";
  return "逐行备份";
}

export default function BackupInspectPage() {
  const [data, setData] = useState<InspectResponse | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch(withBasePath("/api/v1/settings/backup/inspect"), { cache: "no-store" })
      .then(async (response) => {
        const json = (await response.json()) as InspectResponse;
        if (cancelled) return;
        if (json.ok) setData(json);
        else setError(json.error ?? `加载失败（HTTP ${response.status}）`);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : "加载失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const files = useMemo(() => data?.files ?? [], [data]);
  const blocked = files.filter((file) => !file.restorableHere).length;

  return (
    <div className="h-full overflow-y-auto bg-slate-100 px-3 py-3">
      <div className="mx-auto max-w-5xl space-y-3 pb-6">
        <section className="rounded-2xl bg-gradient-to-br from-slate-950 to-indigo-700 px-4 py-4 text-white shadow-sm">
          <div className="text-lg font-semibold">备份包体检</div>
          <div className="mt-1 text-xs leading-5 text-indigo-100">
            扫描自动备份目录，标出每个包的类型和能否在当前部署恢复。
          </div>
        </section>

        {loading ? (
          <section className="rounded-2xl bg-white px-4 py-6 text-sm text-slate-500 shadow-sm ring-1 ring-slate-200">
            正在扫描…
          </section>
        ) : null}

        {error ? (
          <section className="rounded-2xl bg-rose-50 px-4 py-4 text-sm text-rose-700 shadow-sm ring-1 ring-rose-200">
            {error}
          </section>
        ) : null}

        {data?.ok ? (
          <section className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
              <div className="text-[11px] text-slate-500">备份包</div>
              <div className="mt-0.5 text-lg font-semibold text-slate-900">{files.length}</div>
            </div>
            <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
              <div className="text-[11px] text-slate-500">可恢复</div>
              <div className="mt-0.5 text-lg font-semibold text-emerald-600">{data.restorableCount ?? 0}</div>
            </div>
            <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
              <div className="text-[11px] text-slate-500">不可恢复</div>
              <div className={`mt-0.5 text-lg font-semibold ${blocked > 0 ? "text-rose-600" : "text-slate-400"}`}>
                {blocked}
              </div>
            </div>
            <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
              <div className="text-[11px] text-slate-500">当前引擎</div>
              <div className="mt-0.5 text-lg font-semibold text-slate-900">{data.engine ?? "-"}</div>
            </div>
          </section>
        ) : null}

        {data?.ok ? (
          <section className="rounded-2xl bg-white shadow-sm ring-1 ring-slate-200">
            <div className="border-b border-slate-100 px-4 py-2.5">
              <div className="text-sm font-semibold text-slate-950">明细</div>
              <div className="mt-0.5 break-all text-[11px] text-slate-500">
                {data.directory} · 共 {formatBytes(data.totalBytes ?? 0)}
              </div>
            </div>

            {files.length === 0 ? (
              <div className="px-4 py-6 text-sm text-slate-500">备份目录里还没有备份包。</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[860px] border-collapse text-sm">
                  <thead>
                    <tr className="bg-slate-50 text-left text-[11px] font-medium text-slate-500">
                      <th className="px-3 py-2">文件</th>
                      <th className="whitespace-nowrap px-3 py-2">大小</th>
                      <th className="whitespace-nowrap px-3 py-2">修改时间</th>
                      <th className="whitespace-nowrap px-3 py-2">类型</th>
                      <th className="whitespace-nowrap px-3 py-2">账簿</th>
                      <th className="whitespace-nowrap px-3 py-2">状态</th>
                      <th className="px-3 py-2">说明</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {files.map((file) => (
                      <tr key={file.name} className="align-top">
                        <td className="max-w-[280px] break-all px-3 py-2 font-mono text-[12px] text-slate-800">
                          {file.name}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-slate-600">{formatBytes(file.sizeBytes)}</td>
                        <td className="whitespace-nowrap px-3 py-2 text-slate-600">{formatTime(file.modifiedAt)}</td>
                        <td className="whitespace-nowrap px-3 py-2">
                          <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-700">
                            {packageTypeLabel(file)}
                          </span>
                          {file.encrypted ? (
                            <span className="ml-1 rounded-md bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-700">
                              加密
                            </span>
                          ) : null}
                        </td>
                        <td className="max-w-[180px] break-all px-3 py-2 text-slate-600">
                          {file.householdName || "-"}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">
                          {file.restorableHere ? (
                            <span className="rounded-md bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700">
                              可恢复
                            </span>
                          ) : (
                            <span className="rounded-md bg-rose-50 px-1.5 py-0.5 text-[11px] font-medium text-rose-700">
                              不可恢复
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-[12px] leading-5 text-slate-600">{file.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        ) : null}

        <p className="px-1 text-[11px] leading-5 text-slate-500">
          说明：整库快照（sqlite-backup）只能恢复到 SQLite 部署；PostgreSQL 部署请用逐行备份包，
          或直接用 pg_restore 导入快照。
        </p>
      </div>
    </div>
  );
}
