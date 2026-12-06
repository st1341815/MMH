"use client";

/**
 * [FORK] 操作日志查询页
 *
 * 位置：设置 → 系统与维护 → 操作日志（catalog id: operation-logs），
 * 在「系统更新」上面一项。
 *
 * 数据来自 src/proxy.ts 的写请求闸门：任何会改数据的请求（新增/修改/删除，
 * 含设置页表单提交与外部 API Key 调用）都会落一条记录，这里只负责查。
 * 纯只读页面，唯一的写操作是管理员清理旧日志。
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { withBasePath } from "@/lib/base-path";

type LogItem = {
  id: string;
  createdAt: string;
  module: string;
  action: string;
  method: string;
  path: string;
  query: string | null;
  result: string;
  username: string | null;
  householdId: string | null;
  ip: string | null;
  detail: string | null;
};

type LogPage = {
  ok: boolean;
  code?: string;
  error?: string;
  data?: {
    items: LogItem[];
    total: number;
    page: number;
    pageSize: number;
    pageCount: number;
    modules: { module: string; count: number }[];
    moduleOptions: { module: string; count: number }[];
    retentionDays: number;
    allHouseholds: boolean;
    canPurge: boolean;
  };
};

const PAGE_SIZE_OPTIONS = [20, 30, 50, 100];

/** 与服务端 AUTOMATION_USERNAME 保持一致（这里是 client 组件，不 import 服务端模块） */
const AUTOMATION_LABEL = "系统自动";

const SOURCE_OPTIONS = [
  { value: "manual", label: "我的操作" },
  { value: "automation", label: "系统自动" },
  { value: "", label: "全部来源" },
];

const RESULT_OPTIONS = [
  { value: "", label: "全部结果" },
  { value: "submitted", label: "已提交" },
  { value: "success", label: "成功" },
  { value: "denied", label: "被拦下" },
  { value: "failed", label: "失败" },
];

const RESULT_STYLE: Record<string, string> = {
  submitted: "bg-slate-100 text-slate-700",
  success: "bg-emerald-50 text-emerald-700",
  denied: "bg-amber-50 text-amber-700",
  failed: "bg-rose-50 text-rose-700",
};

const RESULT_LABEL: Record<string, string> = {
  submitted: "已提交",
  success: "成功",
  denied: "被拦下",
  failed: "失败",
};

function formatTime(iso: string) {
  if (!iso) return "-";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", { hour12: false });
}

function todayString(offsetDays = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export default function OperationLogsPage() {
  const [items, setItems] = useState<LogItem[]>([]);
  const [meta, setMeta] = useState<LogPage["data"]>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [from, setFrom] = useState(todayString(-6));
  const [to, setTo] = useState(todayString());
  const [module, setModule] = useState("");
  const [result, setResult] = useState("");
  // 默认只看人做的。页面自动巡检（定投执行 / 货基结转 / 到期回款）混在列表里，
  // 会让人以为自己点了什么没印象的操作。要看自动任务切成「系统自动」或「全部」。
  const [source, setSource] = useState("manual");
  const [keyword, setKeyword] = useState("");
  const [keywordDraft, setKeywordDraft] = useState("");
  const [allHouseholds, setAllHouseholds] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(30);
  const [reloadToken, setReloadToken] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(pageSize),
    });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (module) params.set("module", module);
    if (result) params.set("result", result);
    if (source) params.set("source", source);
    if (keyword) params.set("keyword", keyword);
    if (allHouseholds) params.set("allHouseholds", "1");

    try {
      const response = await fetch(withBasePath(`/api/v1/settings/operation-logs?${params.toString()}`), {
        cache: "no-store",
      });
      const json = (await response.json()) as LogPage;
      if (json.ok && json.data) {
        setItems(json.data.items);
        setMeta(json.data);
      } else {
        setItems([]);
        setMeta(undefined);
        setError(json.error ?? `加载失败（HTTP ${response.status}）`);
      }
    } catch (cause) {
      setItems([]);
      setMeta(undefined);
      setError(cause instanceof Error ? cause.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [allHouseholds, from, keyword, module, page, pageSize, result, source, to]);

  useEffect(() => {
    void load();
  }, [load, reloadToken]);

  // 下拉候选用 moduleOptions（不随模块筛选收窄），表格上方的模块计数用 modules
  const moduleOptions = useMemo(() => meta?.moduleOptions ?? meta?.modules ?? [], [meta]);

  const quickRange = (days: number | "all") => {
    if (days === "all") {
      setFrom("");
      setTo("");
    } else {
      setFrom(todayString(-(days - 1)));
      setTo(todayString());
    }
    setPage(1);
  };

  const exportCsv = () => {
    const header = ["时间", "模块", "动作", "操作人", "结果", "方法", "路径", "来源 IP", "说明"];
    const escape = (value: string | null) => `"${(value ?? "").replace(/"/g, '""')}"`;
    const lines = [header.join(",")];
    for (const item of items) {
      lines.push(
        [
          formatTime(item.createdAt),
          item.module,
          item.action,
          item.username ?? "",
          RESULT_LABEL[item.result] ?? item.result,
          item.method,
          item.path + (item.query ? `?${item.query}` : ""),
          item.ip ?? "",
          item.detail ?? "",
        ]
          .map((cell) => escape(String(cell)))
          .join(","),
      );
    }
    // BOM：Excel 打开中文 CSV 不乱码
    const blob = new Blob([`\uFEFF${lines.join("\r\n")}`], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `操作日志-${todayString()}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const purge = async (mode: "older" | "all") => {
    const message =
      mode === "all"
        ? "确定清空全部操作日志？清空后无法恢复。"
        : "确定清理 90 天以前的操作日志？此操作不可恢复。";
    if (typeof window !== "undefined" && !window.confirm(message)) return;
    setBusy(true);
    try {
      const response = await fetch(withBasePath("/api/v1/settings/operation-logs"), {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mode === "all" ? { all: true } : { olderThanDays: 90 }),
      });
      const json = (await response.json()) as { ok?: boolean; error?: string; data?: { deleted?: number } };
      if (!json.ok) {
        setError(json.error ?? "清理失败");
        return;
      }
      setError("");
      setPage(1);
      setReloadToken((token) => token + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "清理失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-slate-100 px-3 py-3">
      <div className="mx-auto max-w-6xl space-y-3 pb-6">
        <section className="rounded-2xl bg-gradient-to-br from-slate-950 to-sky-700 px-4 py-4 text-white shadow-sm">
          <div className="text-lg font-semibold">操作日志</div>
          <div className="mt-1 text-xs leading-5 text-sky-100">
            记录每一次改动数据的操作：谁、什么时候、在哪个模块做了什么。只记写操作，查询页面不产生日志；
            保留最近 {meta?.retentionDays ?? 180} 天。
          </div>
        </section>

        {/* 筛选 */}
        <section className="rounded-2xl bg-white px-3 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-slate-500">开始日期</span>
              <input
                type="date"
                value={from}
                onChange={(event) => {
                  setFrom(event.target.value);
                  setPage(1);
                }}
                className="h-8 rounded-md border border-slate-200 px-2 text-xs text-slate-800"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-slate-500">结束日期</span>
              <input
                type="date"
                value={to}
                onChange={(event) => {
                  setTo(event.target.value);
                  setPage(1);
                }}
                className="h-8 rounded-md border border-slate-200 px-2 text-xs text-slate-800"
              />
            </label>

            <div className="flex items-end gap-1">
              {[
                { label: "今天", days: 1 as const },
                { label: "近 7 天", days: 7 as const },
                { label: "近 30 天", days: 30 as const },
                { label: "全部", days: "all" as const },
              ].map((option) => (
                <button
                  key={option.label}
                  type="button"
                  onClick={() => quickRange(option.days)}
                  className="h-8 rounded-md border border-slate-200 px-2 text-xs text-slate-600 hover:bg-slate-50"
                >
                  {option.label}
                </button>
              ))}
            </div>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-slate-500">模块</span>
              <select
                value={module}
                onChange={(event) => {
                  setModule(event.target.value);
                  setPage(1);
                }}
                className="h-8 max-w-[150px] rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800"
              >
                <option value="">全部模块</option>
                {moduleOptions.map((option) => (
                  <option key={option.module} value={option.module}>
                    {option.module}（{option.count}）
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-slate-500">结果</span>
              <select
                value={result}
                onChange={(event) => {
                  setResult(event.target.value);
                  setPage(1);
                }}
                className="h-8 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800"
              >
                {RESULT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-slate-500">来源</span>
              <select
                value={source}
                onChange={(event) => {
                  setSource(event.target.value);
                  setPage(1);
                }}
                className="h-8 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800"
              >
                {SOURCE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-slate-500">关键字</span>
              <input
                value={keywordDraft}
                onChange={(event) => setKeywordDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    setKeyword(keywordDraft.trim());
                    setPage(1);
                  }
                }}
                placeholder="动作 / 操作人 / 路径"
                className="h-8 w-40 rounded-md border border-slate-200 px-2 text-xs text-slate-800"
              />
            </label>

            <button
              type="button"
              onClick={() => {
                setKeyword(keywordDraft.trim());
                setPage(1);
              }}
              className="h-8 rounded-md bg-slate-900 px-3 text-xs font-medium text-white hover:bg-slate-800"
            >
              查询
            </button>

            {meta?.canPurge ? (
              <label className="ml-auto flex h-8 items-center gap-1.5 text-xs text-slate-600">
                <input
                  type="checkbox"
                  checked={allHouseholds}
                  onChange={(event) => {
                    setAllHouseholds(event.target.checked);
                    setPage(1);
                  }}
                />
                全部账簿
              </label>
            ) : null}
          </div>
        </section>

        {/* 汇总 */}
        <section className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
            <div className="text-[11px] text-slate-500">符合条件</div>
            <div className="mt-0.5 text-lg font-semibold tabular-nums text-slate-900">{meta?.total ?? 0}</div>
          </div>
          <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
            <div className="text-[11px] text-slate-500">本页</div>
            <div className="mt-0.5 text-lg font-semibold tabular-nums text-slate-900">{items.length}</div>
          </div>
          <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
            <div className="text-[11px] text-slate-500">涉及模块</div>
            <div className="mt-0.5 text-lg font-semibold tabular-nums text-slate-900">{moduleOptions.length}</div>
          </div>
          <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
            <div className="text-[11px] text-slate-500">保留期</div>
            <div className="mt-0.5 text-lg font-semibold tabular-nums text-slate-900">
              {meta?.retentionDays ?? 180} 天
            </div>
          </div>
        </section>

        {error ? (
          <section className="rounded-2xl bg-rose-50 px-4 py-4 text-sm text-rose-700 shadow-sm ring-1 ring-rose-200">
            {error}
          </section>
        ) : null}

        {/* 列表 */}
        <section className="rounded-2xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5">
            <div className="text-sm font-semibold text-slate-950">明细</div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={exportCsv}
                disabled={items.length === 0}
                className="h-7 rounded-md border border-slate-200 px-2 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-40"
              >
                导出本页 CSV
              </button>
              {meta?.canPurge ? (
                <>
                  <button
                    type="button"
                    onClick={() => void purge("older")}
                    disabled={busy}
                    className="h-7 rounded-md border border-slate-200 px-2 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                  >
                    清理 90 天前
                  </button>
                  <button
                    type="button"
                    onClick={() => void purge("all")}
                    disabled={busy}
                    className="h-7 rounded-md border border-rose-200 px-2 text-[11px] text-rose-600 hover:bg-rose-50 disabled:opacity-40"
                  >
                    清空全部
                  </button>
                </>
              ) : null}
            </div>
          </div>

          {loading && items.length === 0 ? (
            <div className="px-4 py-6 text-sm text-slate-500">正在读取…</div>
          ) : items.length === 0 ? (
            <div className="px-4 py-6 text-sm text-slate-500">
              {from || to ? "这段时间里没有记录到操作。" : "还没有操作日志。"}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[900px] border-collapse text-sm">
                <thead>
                  <tr className="bg-slate-50 text-left text-[11px] font-medium text-slate-500">
                    <th className="whitespace-nowrap px-3 py-2">时间</th>
                    <th className="whitespace-nowrap px-3 py-2">模块</th>
                    <th className="px-3 py-2">动作</th>
                    <th className="whitespace-nowrap px-3 py-2">操作人</th>
                    <th className="whitespace-nowrap px-3 py-2">结果</th>
                    <th className="whitespace-nowrap px-3 py-2">方法</th>
                    <th className="px-3 py-2">来源</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((item) => (
                    <tr key={item.id} className="align-top">
                      <td className="whitespace-nowrap px-3 py-2 text-[12px] text-slate-600">
                        {formatTime(item.createdAt)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">
                        <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-700">
                          {item.module}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-[12px] text-slate-800">{item.action}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-[12px] text-slate-600">
                        {item.username === AUTOMATION_LABEL ? (
                          <span className="rounded-md bg-sky-50 px-1.5 py-0.5 text-[11px] font-medium text-sky-700 ring-1 ring-sky-200">
                            {AUTOMATION_LABEL}
                          </span>
                        ) : (
                          (item.username ?? "-")
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">
                        <span
                          className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                            RESULT_STYLE[item.result] ?? "bg-slate-100 text-slate-700"
                          }`}
                        >
                          {RESULT_LABEL[item.result] ?? item.result}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-slate-500">
                        {item.method}
                      </td>
                      <td className="px-3 py-2 text-[11px] leading-5 text-slate-500">
                        <div className="break-all font-mono">
                          {item.path}
                          {item.query ? `?${item.query}` : ""}
                        </div>
                        {item.detail ? <div className="mt-0.5 text-slate-600">{item.detail}</div> : null}
                        {item.ip ? <div className="mt-0.5 text-slate-400">IP {item.ip}</div> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 分页 */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-4 py-2">
            <div className="text-[11px] text-slate-500">
              第 {meta?.page ?? page} / {meta?.pageCount ?? 1} 页 · 共 {meta?.total ?? 0} 条
            </div>
            <div className="flex items-center gap-1">
              <select
                value={pageSize}
                onChange={(event) => {
                  setPageSize(Number(event.target.value));
                  setPage(1);
                }}
                className="h-7 rounded-md border border-slate-200 bg-white px-1 text-[11px] text-slate-600"
              >
                {PAGE_SIZE_OPTIONS.map((size) => (
                  <option key={size} value={size}>
                    每页 {size}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setPage((current) => Math.max(1, current - 1))}
                disabled={page <= 1 || loading}
                className="h-7 rounded-md border border-slate-200 px-2 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-40"
              >
                上一页
              </button>
              <button
                type="button"
                onClick={() => setPage((current) => current + 1)}
                disabled={loading || (meta ? page >= meta.pageCount : true)}
                className="h-7 rounded-md border border-slate-200 px-2 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-40"
              >
                下一页
              </button>
            </div>
          </div>
        </section>

        <p className="px-1 text-[11px] leading-5 text-slate-500">
          说明：日志在服务端统一记录，覆盖记账、账户、导入、设置与外部接口调用；查询类请求（打开页面、翻页、
          预览账单）不会产生日志。只有管理员可以清理日志，普通成员只能查看本账簿的记录。
        </p>
      </div>
    </div>
  );
}
