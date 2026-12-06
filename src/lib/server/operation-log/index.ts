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

/**
 * [FORK] 日志里的「系统自动」操作人。
 *
 * 页面自动巡检（开机检查、进逆回购页签补回款）会 POST 写接口，proxy 把它们记成
 * 这个操作人，好让日志页能把「我做的」和「系统自己跑的」分开。
 */
export const AUTOMATION_USERNAME = "系统自动";

/** 默认保留天数：超过这个天数的日志会被自动清理（可用 OPERATION_LOG_RETENTION_DAYS 覆盖）。 */
export const DEFAULT_RETENTION_DAYS = 180;

/** 写入超时：日志不该拖慢任何一个用户请求。 */
const WRITE_TIMEOUT_MS = 2_000;

/** 表还没建好（旧库未 db push）时只提示一次，避免每条请求刷一遍控制台。 */
let tableMissingWarned = false;

/**
 * 账簿 id 校正缓存。
 *
 * proxy 写日志时直接把 cookie 里的 householdId 抄进来，而 cookie 可能是脏的：
 * 新建账簿会把会话切到新账簿，账簿随后被删掉，cookie 却还留着那个已经不存在的
 * id。之后每一次操作都记到一个谁也查不到的账簿名下，日志页看起来就像「停在
 * 昨天」。这里按 60 秒缓存一份合法账簿列表做校正。
 */
const HOUSEHOLD_CACHE_TTL_MS = 60_000;
let knownHouseholds: { ids: string[]; at: number } | null = null;

async function getKnownHouseholdIds(): Promise<string[] | null> {
  const now = Date.now();
  if (knownHouseholds && now - knownHouseholds.at < HOUSEHOLD_CACHE_TTL_MS) {
    return knownHouseholds.ids;
  }
  try {
    const rows = await prisma.household.findMany({
      select: { id: true },
      orderBy: { createdAt: "asc" },
      take: 50,
    });
    knownHouseholds = { ids: rows.map((row) => row.id), at: now };
    return knownHouseholds.ids;
  } catch {
    // 读不到账簿列表就保持原值：宁可日志归属旧值，也不要凭空写成空。
    return knownHouseholds?.ids ?? null;
  }
}

/**
 * 校正日志的账簿归属：
 *   合法值 → 原样保留；
 *   非法值 / 空值，且系统只有一个账簿 → 归属这个唯一账簿（单账簿部署的唯一解）；
 *   非法值 / 空值，且多账簿 → 记为空，页面在单账簿视图里也会带出空归属记录。
 */
async function resolveHouseholdId(householdId: string | null): Promise<string | null> {
  const ids = await getKnownHouseholdIds();
  if (!ids) return householdId;
  if (householdId && ids.includes(householdId)) return householdId;
  if (ids.length === 1) return ids[0];
  return null;
}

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
    resolveHouseholdId(payload.householdId)
      .then((householdId) => prisma.operationLog.create({ data: { ...payload, householdId } }))
      .then(() => undefined),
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

/**
 * 供 proxy 校正会话 cookie 用的对外入口：返回一个真实存在的账簿 id。
 *
 * 会话 cookie 里可能留着已经删掉的账簿 id（新建账簿后会话切过去、账簿再被删），
 * 日志侧 recordOperation 已经能兜住归属，但 cookie 本身也该自愈，否则每个请求
 * 都要校正一次。返回 null 表示无从判断（多账簿又给了脏值），此时调用方不要动 cookie。
 */
export function correctSessionHouseholdId(householdId: string | null): Promise<string | null> {
  return resolveHouseholdId(householdId);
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
  /** manual = 只看人做的；automation = 只看系统自动；空 = 全部 */
  source?: string | null;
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
  const and: Record<string, unknown>[] = [];
  if (!query.allHouseholds) {
    // 账簿上下文之外的记录（外部 API Key、定时任务、校正前的脏归属）householdId
    // 为空。它们照样属于这次部署，单账簿视图必须一起带出来，否则这些操作会
    // 在页面上凭空消失，看起来就像「日志停在昨天」。
    and.push({ OR: [{ householdId: query.householdId }, { householdId: null }] });
  }
  if (from || to) {
    const createdAt: Record<string, Date> = {};
    if (from) createdAt.gte = from;
    if (to) createdAt.lte = to;
    where.createdAt = createdAt;
  }
  if (query.module) where.module = query.module;
  if (query.result) where.result = query.result;
  const source = query.source?.trim();
  if (source === "automation") {
    and.push({ username: AUTOMATION_USERNAME });
  } else if (source === "manual") {
    // 注意 username 可能是 NULL（未记录操作人），`!=` 会把 NULL 行一起丢掉，
    // 所以显式把 NULL 归到「人工」这边，避免统计口径和列表对不上。
    and.push({ OR: [{ username: null }, { username: { not: AUTOMATION_USERNAME } }] });
  }
  const keyword = query.keyword?.trim();
  if (keyword) {
    and.push({
      OR: [
        { action: { contains: keyword } },
        { module: { contains: keyword } },
        { username: { contains: keyword } },
        { path: { contains: keyword } },
        { detail: { contains: keyword } },
      ],
    });
  }
  if (and.length > 0) where.AND = and;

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
  if (options.householdId) {
    // 与查询口径保持一致：单账簿视图把「账簿上下文之外」（householdId 为空）
    // 的记录也显示出来，清理时就得一起清掉，否则点完「清空」页面还有残留。
    where.AND = [{ OR: [{ householdId: options.householdId }, { householdId: null }] }];
  }
  const days = options.olderThanDays;
  if (typeof days === "number" && Number.isFinite(days) && days > 0) {
    where.createdAt = { lt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) };
  }
  const result = await prisma.operationLog.deleteMany({ where });
  return { deleted: result.count };
}
