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
 * 2026-12-03 起不再只是只读：每行可以「恢复 / 导出 / 删除」。恢复走的是和
 * 「上传备份包恢复」同一套后台任务（互斥、进度、失败文案都一致），导出把包
 * 直接下载到本机，删除从备份位置抹掉。三个动作都要当前管理员的密码——
 * 导出等于把整本账簿交出去，删除不可逆，恢复会覆盖现有数据。
 *
 * 入口：设置 → 系统与维护 → 备份包体检（catalog id: backup-inspect）。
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

type BackupFileAction = {
  kind: "restore" | "export" | "delete";
  source: InspectionSource;
  file: Inspection;
};

type RestoreTaskView = {
  id: string;
  status: "queued" | "running" | "success" | "error";
  progress: { stage: string; percent: number; label: string; detail: string };
  error?: string | null;
};

const ACTION_TONES: Record<BackupFileAction["kind"], string> = {
  restore: "text-emerald-700 ring-emerald-200 hover:bg-emerald-50",
  export: "text-slate-700 ring-slate-200 hover:bg-slate-50",
  delete: "text-rose-700 ring-rose-200 hover:bg-rose-50",
};

function ActionButton({
  tone,
  disabled,
  title,
  onClick,
  children,
}: {
  tone: BackupFileAction["kind"];
  disabled?: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={`whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] ring-1 transition disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent ${ACTION_TONES[tone]}`}
    >
      {children}
    </button>
  );
}

const ACTION_COPY: Record<
  BackupFileAction["kind"],
  { title: string; submit: string; confirm: string }
> = {
  restore: {
    title: "恢复这个备份包",
    submit: "开始恢复",
    confirm: "恢复会用这个包覆盖当前账簿的数据：现在账上的记录会被包里的内容替换，恢复过程不能中断。",
  },
  export: {
    title: "导出这个备份包",
    submit: "下载",
    confirm: "包会下载到本机。包里有整本账簿的数据，注意存放位置。",
  },
  delete: {
    title: "删除这个备份包",
    submit: "永久删除",
    confirm: "文件会从备份位置直接删掉，不可撤销。如果这是你唯一的历史备份，删除后就追不回来了。",
  },
};

/**
 * 三个动作共用一个弹窗：都要管理员密码，差别只在动作、警告文案和成功后的处理。
 * 恢复会接上后台任务并轮询进度——和「数据库」页的上传恢复是同一个任务机制，
 * 所以两边的进度条与失败文案必然一致。
 */
function ActionDialog({
  action,
  onClose,
  onDone,
}: {
  action: BackupFileAction;
  onClose: () => void;
  onDone: () => void;
}) {
  const { kind, source, file } = action;
  const [password, setPassword] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [task, setTask] = useState<RestoreTaskView | null>(null);
  const [downloaded, setDownloaded] = useState(false);

  const copy = ACTION_COPY[kind];
  const running = task !== null && (task.status === "queued" || task.status === "running");
  const finished = task?.status === "success";
  const failed = task?.status === "error";

  // 轮询恢复进度：任务在服务端跑，页面只负责画进度条。
  useEffect(() => {
    if (!task || (task.status !== "queued" && task.status !== "running")) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const res = await fetch(
          withBasePath(`/api/v1/settings/backup?mode=restore-status&id=${encodeURIComponent(task.id)}`),
          { cache: "no-store" },
        );
        const json = (await res.json().catch(() => null)) as { ok?: boolean; task?: RestoreTaskView } | null;
        if (cancelled || !json?.ok || !json.task) return;
        setTask(json.task);
      } catch {
        // 单次轮询失败不算失败：数据库正在被恢复事务占着，下一拍再问。
      }
    }, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [task]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!password.trim() || busy || running) return;
    setBusy(true);
    setError("");
    try {
      if (kind === "delete") {
        const res = await fetch(withBasePath("/api/v1/settings/backup/file"), {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source: source.kind, name: file.name, userPassword: password }),
        });
        const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
        if (!res.ok || !json?.ok) throw new Error(json?.error ?? `删除失败（HTTP ${res.status}）`);
        onDone();
        onClose();
        return;
      }

      if (kind === "export") {
        const res = await fetch(withBasePath("/api/v1/settings/backup/file"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source: source.kind, name: file.name, userPassword: password }),
        });
        if (!res.ok) {
          const json = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(json?.error ?? `导出失败（HTTP ${res.status}）`);
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = file.name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        setDownloaded(true);
        return;
      }

      const res = await fetch(withBasePath("/api/v1/settings/backup/restore-entry"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: source.kind,
          name: file.name,
          userPassword: password,
          backupPassphrase: file.encrypted ? passphrase : "",
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | { ok?: boolean; task?: RestoreTaskView; error?: string }
        | null;
      if (!res.ok || !json?.ok || !json.task) {
        throw new Error(json?.error ?? `恢复失败（HTTP ${res.status}）`);
      }
      setTask(json.task);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 px-3 py-6"
      // 点遮罩关掉（任务在服务端跑，关了也不影响）；正在提交时别关，否则看不到报错。
      onClick={() => {
        if (!busy && !running) onClose();
      }}
    >
      <form
        onSubmit={submit}
        onClick={(event) => event.stopPropagation()}
        className="w-full max-w-md rounded-2xl bg-white p-4 shadow-xl ring-1 ring-slate-200"
      >
        <div className="text-base font-semibold text-slate-950">{copy.title}</div>
        <div className="mt-1 break-all font-mono text-[12px] text-slate-600">{file.name}</div>
        <div className="mt-2 flex flex-wrap items-center gap-1 text-[11px] text-slate-500">
          <span className="rounded bg-slate-100 px-1.5 py-0.5">{packageTypeLabel(file)}</span>
          <span>{formatBytes(file.sizeBytes)}</span>
          <span>{formatTime(file.modifiedAt)}</span>
          <span>{file.householdName || "账簿未知"}</span>
          {file.encrypted ? (
            <span className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-700">加密</span>
          ) : null}
        </div>

        <p
          className={`mt-3 rounded-xl px-3 py-2 text-[12px] leading-5 ${
            kind === "restore" || kind === "delete"
              ? "bg-rose-50 text-rose-800 ring-1 ring-rose-100"
              : "bg-slate-50 text-slate-700 ring-1 ring-slate-100"
          }`}
        >
          {copy.confirm}
        </p>

        {finished ? (
          <div className="mt-3 rounded-xl bg-emerald-50 px-3 py-2 text-[12px] leading-5 text-emerald-800 ring-1 ring-emerald-100">
            恢复完成。数据已经换成这个包里的内容，刷新页面即可看到。
          </div>
        ) : null}

        {failed ? (
          <div className="mt-3 rounded-xl bg-rose-50 px-3 py-2 text-[12px] leading-5 text-rose-800 ring-1 ring-rose-100">
            {task?.error || task?.progress.detail || "恢复失败"}
          </div>
        ) : null}

        {task && !failed ? (
          <div className="mt-3">
            <div className="flex items-center justify-between text-[11px] text-slate-500">
              <span className="whitespace-nowrap">{task.progress.label}</span>
              <span>{task.progress.percent}%</span>
            </div>
            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className="h-full rounded-full bg-emerald-500 transition-all"
                style={{ width: `${Math.max(2, Math.min(100, task.progress.percent))}%` }}
              />
            </div>
            <div className="mt-1 text-[11px] leading-4 text-slate-500">{task.progress.detail}</div>
          </div>
        ) : null}

        {downloaded ? (
          <div className="mt-3 rounded-xl bg-emerald-50 px-3 py-2 text-[12px] leading-5 text-emerald-800 ring-1 ring-emerald-100">
            已开始下载。
          </div>
        ) : null}

        {!finished ? (
          <label className="mt-3 block">
            <span className="text-[11px] font-medium text-slate-600">
              {kind === "export" ? "账户密码（确认是你本人）" : "账户密码"}
            </span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              placeholder="当前登录账户的密码"
              className="mt-1 w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-sm outline-none focus:border-slate-400"
            />
          </label>
        ) : null}

        {kind === "restore" && file.encrypted && !finished ? (
          <label className="mt-2 block">
            <span className="text-[11px] font-medium text-slate-600">备份密码</span>
            <input
              type="password"
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
              autoComplete="off"
              placeholder="这个包导出时设置的密码"
              className="mt-1 w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-sm outline-none focus:border-slate-400"
            />
          </label>
        ) : null}

        {error ? (
          <div className="mt-2 rounded-lg bg-rose-50 px-2.5 py-1.5 text-[12px] leading-5 text-rose-700">
            {error}
          </div>
        ) : null}

        <div className="mt-4 flex items-center justify-end gap-2">
          {finished ? (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-lg bg-slate-900 px-3 py-1.5 text-sm text-white transition hover:bg-slate-800"
            >
              刷新页面
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg px-3 py-1.5 text-sm text-slate-600 transition hover:bg-slate-100"
              >
                {downloaded ? "关闭" : "取消"}
              </button>
              <button
                type="submit"
                disabled={
                  busy ||
                  running ||
                  password.trim().length === 0 ||
                  // 加密包没填备份密码就提交，只会白跑一趟解密失败。
                  (kind === "restore" && file.encrypted && passphrase.trim().length === 0)
                }
                className={`rounded-lg px-3 py-1.5 text-sm text-white transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  kind === "delete" ? "bg-rose-600 hover:bg-rose-500" : "bg-slate-900 hover:bg-slate-800"
                }`}
              >
                {running ? "进行中…" : busy ? "处理中…" : copy.submit}
              </button>
            </>
          )}
        </div>
      </form>
    </div>
  );
}

function SourceCard({
  source,
  onAction,
}: {
  source: InspectionSource;
  onAction: (action: BackupFileAction) => void;
}) {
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
          <table className="w-full min-w-[1000px] border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-[11px] font-medium text-slate-500">
                <th className="px-3 py-2">文件</th>
                <th className="whitespace-nowrap px-3 py-2">大小</th>
                <th className="whitespace-nowrap px-3 py-2">修改时间</th>
                <th className="whitespace-nowrap px-3 py-2">类型</th>
                <th className="whitespace-nowrap px-3 py-2">账簿</th>
                <th className="whitespace-nowrap px-3 py-2">状态</th>
                <th className="px-3 py-2">说明</th>
                <th className="w-[1%] whitespace-nowrap px-3 py-2">操作</th>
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
                  <td className="whitespace-nowrap px-3 py-2">
                    <div className="flex items-center justify-end gap-1">
                      <ActionButton
                        tone="restore"
                        disabled={!file.restorableHere}
                        title={
                          file.restorableHere
                            ? "用这个包覆盖当前账簿的数据"
                            : "这个包在当前部署上无法恢复（看「说明」列）"
                        }
                        onClick={() => onAction({ kind: "restore", source, file })}
                      >
                        恢复
                      </ActionButton>
                      <ActionButton
                        tone="export"
                        title="把这个包下载到本机"
                        onClick={() => onAction({ kind: "export", source, file })}
                      >
                        导出
                      </ActionButton>
                      <ActionButton
                        tone="delete"
                        title="从备份位置删除这个包（不可撤销）"
                        onClick={() => onAction({ kind: "delete", source, file })}
                      >
                        删除
                      </ActionButton>
                    </div>
                  </td>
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
  const [action, setAction] = useState<BackupFileAction | null>(null);
  // 删除 / 恢复之后要重新扫一遍；改 scope 与这个计数器走同一条加载路径。
  const [reloadToken, setReloadToken] = useState(0);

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
  }, [scope, reloadToken]);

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
          <SourceCard
            key={`${source.kind}-${source.destination}-${source.location}`}
            source={source}
            onAction={setAction}
          />
        ))}

        {action ? (
          <ActionDialog
            action={action}
            onClose={() => setAction(null)}
            onDone={() => setReloadToken((value) => value + 1)}
          />
        ) : null}
      </div>
    </div>
  );
}
