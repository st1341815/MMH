"use client";

/**
 * [FORK] 备份包体检页面
 *
 * 列出每个备份位置里的包：类型、大小、加密与否、属于哪本账簿，以及最关键的
 * ——能不能恢复到当前这套部署。
 *
 * 2026-12-02 起支持远程目标：自动备份配了 WebDAV / FTP / SMB / S3 时，
 * 同一个页面会把那边也扫一遍，本地和远程分成两张卡片，各自统计各自的问题。
 *
 * 纯只读。入口：设置 → 系统与维护 → 备份包体检（catalog id: backup-inspect）。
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
  parsed: boolean;
  reason: string;
};

type InspectionSource = {
  kind: "local" | "remote";
  destination: string;
  location: string;
  ok: boolean;
  error: string | null;
  files: Inspection[];
  totalBytes: number;
  restorableCount: number;
  unparsedCount: number;
};

type InspectScope = "all" | "local" | "remote";

type InspectResponse = {
  ok: boolean;
  engine?: string;
  scope?: string;
  sources?: InspectionSource[];
  error?: string;
  code?: string;
};

const SCOPE_OPTIONS: { value: InspectScope; label: string }[] = [
  { value: "all", label: "全部位置" },
  { value: "local", label: "仅本地" },
  { value: "remote", label: "仅远程" },
];

function destinationLabel(destination: string) {
  switch (destination) {
    case "s3":
      return "S3 / 对象存储";
    case "webdav":
      return "WebDAV";
    case "ftp":
      return "FTP";
    case "smb":
      return "SMB";
    default:
      return "本地目录";
  }
}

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
  if (!file.parsed) return "未解析";
  if (file.container === "sqlite-snapshot") return "整库快照";
  if (file.packageType.includes("sqlite")) return "整库快照";
  if (file.packageType === "unknown") return "未知";
  return "逐行备份";
}

function SourceCard({ source }: { source: InspectionSource }) {
  // 未解析的包不进「不可恢复」：不是恢复不了，是还没看（远程只解析最近几个）。
  // 把它们算进分母会让人以为远程的包大半坏了。
  const unrestorable = source.files.filter((file) => file.parsed && !file.restorableHere).length;
  return (
    <section className="rounded-2xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 px-4 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-950">
            {source.kind === "remote" ? destinationLabel(source.destination) : "本地目录"}
            <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-normal text-slate-600">
              {source.files.length} 个包 · {formatBytes(source.totalBytes)}
            </span>
            {source.unparsedCount > 0 ? (
              <span className="rounded-md bg-amber-50 px-1.5 py-0.5 text-[11px] font-normal text-amber-700">
                {source.unparsedCount} 个只报了文件信息
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 break-all text-[11px] text-slate-500">{source.location}</div>
        </div>
        {source.ok ? (
          <div className="flex shrink-0 items-center gap-2 text-[11px]">
            <span className="text-emerald-700">可恢复 {source.restorableCount}</span>
            <span className="text-slate-400">/</span>
            <span className={unrestorable > 0 ? "text-rose-600" : "text-slate-400"}>
              不可恢复 {unrestorable}
            </span>
          </div>
        ) : null}
      </div>

      {!source.ok ? (
        <div className="px-4 py-4 text-[12px] leading-5 text-rose-700">{source.error}</div>
      ) : source.files.length === 0 ? (
        <div className="px-4 py-5 text-sm text-slate-500">这个位置还没有备份包。</div>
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
              {source.files.map((file) => (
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
                    {!file.parsed ? (
                      <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                        未解析
                      </span>
                    ) : file.restorableHere ? (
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
  );
}

export default function BackupInspectPage() {
  const [scope, setScope] = useState<InspectScope>("all");
  const [data, setData] = useState<InspectResponse | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    fetch(withBasePath(`/api/v1/settings/backup/inspect?target=${scope}`), { cache: "no-store" })
      .then(async (response) => {
        const json = (await response.json()) as InspectResponse;
        if (cancelled) return;
        if (json.ok) {
          setData(json);
        } else {
          setData(null);
          setError(json.error ?? `加载失败（HTTP ${response.status}）`);
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setData(null);
          setError(cause instanceof Error ? cause.message : "加载失败");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [scope]);

  const sources = useMemo(() => data?.sources ?? [], [data]);
  const files = useMemo(() => sources.flatMap((source) => source.files), [sources]);
  const restorable = files.filter((file) => file.restorableHere).length;
  // 未解析的包既不算可恢复也不算不可恢复：多半只是超过解析上限或读失败，
  // 把它们混进「不可恢复」会让红字失去意义。
  const blocked = files.filter((file) => file.parsed && !file.restorableHere).length;
  const unparsed = files.filter((file) => !file.parsed).length;
  const failedSources = sources.filter((source) => !source.ok);

  return (
    <div className="h-full overflow-y-auto bg-slate-100 px-3 py-3">
      <div className="mx-auto max-w-5xl space-y-3 pb-6">
        <section className="rounded-2xl bg-gradient-to-br from-slate-950 to-indigo-700 px-4 py-4 text-white shadow-sm">
          <div className="text-lg font-semibold">备份包体检</div>
          <div className="mt-1 text-xs leading-5 text-indigo-100">
            扫描本地备份目录，以及自动备份配置指向的远程位置（WebDAV / FTP / SMB / S3），
            标出每个包的类型和能否在当前部署恢复。
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            {SCOPE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setScope(option.value)}
                className={`rounded-lg px-2.5 py-1 text-[11px] transition ${
                  scope === option.value
                    ? "bg-white text-slate-900"
                    : "bg-white/10 text-indigo-50 hover:bg-white/20"
                }`}
              >
                {option.label}
              </button>
            ))}
            {data?.engine ? (
              <span className="ml-1 text-[11px] text-indigo-200">当前引擎：{data.engine}</span>
            ) : null}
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
              <div className="mt-0.5 text-lg font-semibold text-emerald-600">{restorable}</div>
            </div>
            <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
              <div className="text-[11px] text-slate-500">不可恢复</div>
              <div className={`mt-0.5 text-lg font-semibold ${blocked > 0 ? "text-rose-600" : "text-slate-400"}`}>
                {blocked}
              </div>
            </div>
            <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
              <div className="text-[11px] text-slate-500">未解析</div>
              <div className={`mt-0.5 text-lg font-semibold ${unparsed > 0 ? "text-amber-600" : "text-slate-400"}`}>
                {unparsed}
              </div>
            </div>
          </section>
        ) : null}

        {data?.ok && sources.length === 0 ? (
          <section className="rounded-2xl bg-white px-4 py-6 text-sm text-slate-500 shadow-sm ring-1 ring-slate-200">
            当前自动备份目标是本地目录，没有远程备份可扫。
          </section>
        ) : null}

        {failedSources.length > 0 ? (
          <section className="rounded-2xl bg-amber-50 px-4 py-3 text-[12px] leading-5 text-amber-800 shadow-sm ring-1 ring-amber-200">
            有 {failedSources.length} 个备份位置没能读取，原因见下方对应卡片。
            {failedSources.some((source) => source.kind === "remote")
              ? " 远程位置失败通常是地址、凭据或网络问题，可以在 设置 → 系统与维护 → 自动备份 里点「测试连接」复核。"
              : ""}
          </section>
        ) : null}

        {sources.map((source) => (
          <SourceCard key={`${source.kind}-${source.destination}-${source.location}`} source={source} />
        ))}
      </div>
    </div>
  );
}
