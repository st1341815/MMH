/**
 * [FORK] 操作日志 · 服务层
 *
 * 职责三件事：
 *   1. recordOperation()  —— 写一条日志。任何异常都被吞掉，日志失败绝不影响主流程。
 *   2. queryOperationLogs() —— 分页 + 筛选查询，附带模块计数与保留期提示。
 *   3. purgeOperationLogs() —— 按天数或全量清理。
 *
 * 写入方在 src/proxy.ts 的写请求闸门（自动，覆盖全部写接口），少量需要更准
 * 语义的地方（例如登录成功）可以自己 import 这里手工补一条。
 */
import { prisma } from "@/lib/db/prisma";

export type OperationLogResult = "submitted" | "denied" | "failed" | "success";

export type RecordOperationInput = {
  module: string;
  action: string;
  method: string;
  path: string;
  query?: string | null;
  householdId?: string | null;
  userId?: string | null;
  username?: string | null;
  result?: OperationLogResult;
  statusCode?: number | null;
  durationMs?: number | null;
  ip?: string | null;
  userAgent?: string | null;
  detail?: string | null;
};

/** 默认保留天数：超过这个天数的日志会被自动清理（可用 OPERATION_LOG_RETENTION_DAYS 覆盖）。 */
export const DEFAULT_RETENTION_DAYS = 180;

/** 写入超时：日志不该拖慢任何一个用户请求。 */
const WRITE_TIMEOUT_MS = 2_000;

/** 表还没建好（旧库未 db push）时只提示一次，避免每条请求刷一遍控制台。 */
let tableMissingWarned = false;

/** 自动清理的节流：最多每 10 分钟检查一次，且只在写入时顺带触发。 */
let lastAutoPurgeAt = 0;
const AUTO_PURGE_INTERVAL_MS = 10 * 60 * 1000;
let autoPurgeRunning = false;

export function getRetentionDays(): number {
  const configured = Number(process.env.OPERATION_LOG_RETENTION_DAYS);
  if (Number.isFinite(configured) && configured > 0) return Math.floor(configured);
  return DEFAULT_RETENTION_DAYS;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T | null>;
}

function trimOrNull(value: string | null | undefined, limit: number): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.length > limit ? text.slice(0, limit) : text;
}

/**
 * 写一条操作日志。
 *
 * 调用方**不需要** await：内部自带超时和异常兜底，返回的 Promise 永远 resolve。
 */
export function recordOperation(input: RecordOperationInput): Promise<void> {
  const payload = {
    module: trimOrNull(input.module, 40) ?? "其他操作",
    action: trimOrNull(input.action, 60) ?? "操作",
    method: trimOrNull(input.method, 10) ?? "POST",
    path: trimOrNull(input.path, 400) ?? "/",
    query: trimOrNull(input.query, 240),
    householdId: trimOrNull(input.householdId, 64),
    userId: trimOrNull(input.userId, 64),
    username: trimOrNull(input.username, 120),
    result: input.result ?? "submitted",
    statusCode: input.statusCode ?? null,
    durationMs: input.durationMs ?? null,
    ip: trimOrNull(input.ip, 80),
    userAgent: trimOrNull(input.userAgent, 300),
    detail: trimOrNull(input.detail, 2_000),
  };

  return withTimeout(
    prisma.operationLog.create({ data: payload }).then(() => undefined),
    WRITE_TIMEOUT_MS,
  )
    .then(() => {
      maybeAutoPurge();
    })
    .catch((error: unknown) => {
      const code = (error as { code?: string } | null)?.code;
      if (code === "P2021" || code === "P1001") {
        if (!tableMissingWarned) {
          tableMissingWarned = true;
          console.warn("[operation-log] 操作日志表不可用，已跳过记录：", code);
        }
        return;
      }
      console.warn("[operation-log] 写入失败：", error instanceof Error ? error.message : error);
    });
}

/** 写入时顺带触发保留期清理（节流 + 单飞，失败静默）。 */
function maybeAutoPurge() {
  const now = Date.now();
  if (autoPurgeRunning || now - lastAutoPurgeAt < AUTO_PURGE_INTERVAL_MS) return;
  lastAutoPurgeAt = now;
  autoPurgeRunning = true;
  const cutoff = new Date(now - getRetentionDays() * 24 * 60 * 60 * 1000);
  void withTimeout(
    prisma.operationLog.deleteMany({ where: { createdAt: { lt: cutoff } } }).then(() => undefined),
    5_000,
  )
    .catch(() => undefined)
    .finally(() => {
      autoPurgeRunning = false;
    });
}

export type OperationLogQuery = {
  page?: number;
  pageSize?: number;
  /** ISO 时间或 yyyy-MM-dd */
  from?: string | null;
  to?: string | null;
  module?: string | null;
  result?: string | null;
  keyword?: string | null;
  /** 非空时只看这个账簿 */
  householdId: string;
  /** 管理员的「全部账簿」开关 */
  allHouseholds?: boolean;
};

export type OperationLogItem = {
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

export type OperationLogPage = {
  items: OperationLogItem[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  /** 当前筛选结果按模块计数（降序，最多 12 项） */
  modules: { module: string; count: number }[];
  /** 模块下拉的候选（不受模块筛选影响，最多 60 项） */
  moduleOptions: { module: string; count: number }[];
  /** 全库总量与最早一条，用来提示保留期 */
  retentionDays: number;
};

function parseDateBoundary(value: string | null | undefined, endOfDay: boolean): Date | null {
  if (!value) return null;
  const text = value.trim();
  if (!text) return null;
  // yyyy-MM-dd 按本地日界补齐，ISO 串原样解析
  const date = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? new Date(`${text}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}`)
    : new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function queryOperationLogs(query: OperationLogQuery): Promise<OperationLogPage> {
  const page = Math.max(1, Math.floor(query.page ?? 1));
  const pageSize = Math.min(200, Math.max(10, Math.floor(query.pageSize ?? 30)));
  const from = parseDateBoundary(query.from, false);
  const to = parseDateBoundary(query.to, true);

  const where: Record<string, unknown> = {};
  if (!query.allHouseholds) where.householdId = query.householdId;
  if (from || to) {
    const createdAt: Record<string, Date> = {};
    if (from) createdAt.gte = from;
    if (to) createdAt.lte = to;
    where.createdAt = createdAt;
  }
  if (query.module) where.module = query.module;
  if (query.result) where.result = query.result;
  const keyword = query.keyword?.trim();
  if (keyword) {
    where.OR = [
      { action: { contains: keyword } },
      { module: { contains: keyword } },
      { username: { contains: keyword } },
      { path: { contains: keyword } },
      { detail: { contains: keyword } },
    ];
  }

  // 模块下拉不能跟着「模块」筛选自己收窄：筛了「账户」以后下拉里只剩账户，
  // 用户就没法切到别的模块了。所以再算一份不含 module 条件的分组给下拉用。
  const whereForModuleOptions = { ...where };
  delete (whereForModuleOptions as { module?: unknown }).module;

  const [total, rows, grouped, groupedForOptions] = await Promise.all([
    prisma.operationLog.count({ where }),
    prisma.operationLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        createdAt: true,
        module: true,
        action: true,
        method: true,
        path: true,
        query: true,
        result: true,
        username: true,
        householdId: true,
        ip: true,
        detail: true,
      },
    }),
    prisma.operationLog.groupBy({
      by: ["module"],
      where,
      _count: { _all: true },
      orderBy: { _count: { module: "desc" } },
      take: 12,
    }),
    prisma.operationLog.groupBy({
      by: ["module"],
      where: whereForModuleOptions,
      _count: { _all: true },
      orderBy: { _count: { module: "desc" } },
      take: 60,
    }),
  ]);

  return {
    items: rows.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    })),
    total,
    page,
    pageSize,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
    modules: grouped.map((entry) => ({ module: entry.module, count: entry._count._all })),
    moduleOptions: groupedForOptions.map((entry) => ({
      module: entry.module,
      count: entry._count._all,
    })),
    retentionDays: getRetentionDays(),
  };
}

export type PurgeResult = { deleted: number };

/** 清理日志：olderThanDays 为空表示清空全部；householdId 为空表示跨账簿。 */
export async function purgeOperationLogs(options: {
  olderThanDays?: number | null;
  householdId?: string | null;
}): Promise<PurgeResult> {
  const where: Record<string, unknown> = {};
  if (options.householdId) where.householdId = options.householdId;
  const days = options.olderThanDays;
  if (typeof days === "number" && Number.isFinite(days) && days > 0) {
    where.createdAt = { lt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) };
  }
  const result = await prisma.operationLog.deleteMany({ where });
  return { deleted: result.count };
}
