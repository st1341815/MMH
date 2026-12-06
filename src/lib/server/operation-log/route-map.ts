/**
 * [FORK] 操作日志 · 路由 → 模块/动作 映射
 *
 * 让日志列表不出现一堆 `POST /api/v1/entries/delete`，而是「明细流水 · 删除流水」。
 * 这层只做纯字符串判断，不碰数据库，proxy 与页面都能安全 import。
 *
 * 两个判定：
 *   describeOperation() —— 这条请求要不要记、记成什么
 *   summarizeQuery()    —— 查询串脱敏后留一小段，便于定位到具体对象
 */

export type OperationDescriptor = { module: string; action: string };

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const METHOD_VERB: Record<string, string> = {
  POST: "提交",
  PUT: "修改",
  PATCH: "更新",
  DELETE: "删除",
};

/**
 * 用 POST 但只读的接口：预览、解析、刷新行情、连通性测试。
 * 不列进来会让日志被「刷新净值」这类后台请求淹掉。
 */
const READ_ONLY_PATHS: string[] = [
  "/api/v1/statement/parse",
  "/api/v1/statement/parse-pdf",
  "/api/v1/statement/import/duplicates",
  "/api/v1/ai/chat",
  "/api/v1/ai/test",
  "/api/v1/ai/import",
  "/api/v1/email/imap/list",
  "/api/v1/email/imap/mailboxes",
  "/api/v1/email/imap/test",
  "/api/v1/fund/refresh",
  "/api/v1/fund/refresh-pending",
  "/api/v1/fund/preload-nav",
  "/api/v1/fund/nav/missing",
  "/api/v1/fund/resolve-by-names",
  "/api/v1/fund/position",
  "/api/v1/fund/sync-position",
  "/api/v1/stocks/prices/refresh",
  "/api/v1/stocks/prices/refresh-daily",
  "/api/v1/stocks/prices/missing",
  "/api/v1/precious-metals/prices/refresh",
  "/api/v1/settings/revalidate",
  "/api/v1/settings/resend/test",
  "/api/v1/settings/fund-query-api/test",
  "/api/v1/settings/stock-quote-api/test",
  "/api/v1/fx-rates",
  "/api/v1/ping",
];

function matchesAny(pathname: string, list: string[]): boolean {
  return list.some((item) => pathname === item || pathname.startsWith(`${item}/`));
}

/** 模块：按顺序匹配，先具体后笼统。 */
const MODULE_RULES: { test: RegExp; module: string }[] = [
  { test: /^\/api\/v1\/entries(\/|$)/, module: "明细流水" },
  { test: /^\/api\/v1\/transactions(\/|$)/, module: "明细流水" },
  { test: /^\/api\/v1\/record(\/|$)/, module: "智能记账" },
  { test: /^\/api\/v1\/accounts(\/|$)/, module: "账户" },
  { test: /^\/api\/v1\/account-group(\/|$)/, module: "账户分组" },
  { test: /^\/api\/v1\/category(\/|$)/, module: "分类" },
  { test: /^\/api\/v1\/tags(\/|$)/, module: "标签" },
  { test: /^\/api\/v1\/counterparty(\/|$)/, module: "往来对象" },
  { test: /^\/api\/v1\/institution(\/|$)/, module: "机构" },
  { test: /^\/api\/v1\/households(\/|$)/, module: "账簿" },
  { test: /^\/api\/v1\/statement(\/|$)/, module: "账单导入" },
  { test: /^\/api\/v1\/import(\/|$)/, module: "数据导入" },
  { test: /^\/api\/v1\/fund(\/|$)/, module: "基金" },
  { test: /^\/api\/v1\/stocks(\/|$)/, module: "股票" },
  { test: /^\/api\/v1\/insurance/, module: "保险" },
  { test: /^\/api\/v1\/wealth/, module: "理财" },
  { test: /^\/api\/v1\/bond/, module: "债券" },
  { test: /^\/api\/v1\/deposit/, module: "存款" },
  { test: /^\/api\/v1\/repo/, module: "逆回购" },
  { test: /^\/api\/v1\/precious-metals/, module: "贵金属" },
  { test: /^\/api\/v1\/properties/, module: "房产" },
  { test: /^\/api\/v1\/(liability|loan-|debt)/, module: "负债" },
  { test: /^\/api\/v1\/regular-invest/, module: "定期投资" },
  { test: /^\/api\/v1\/(fx-rates|fx-conversions)/, module: "汇率" },
  { test: /^\/api\/v1\/bill/, module: "信用卡账单" },
  { test: /^\/api\/v1\/reimburse/, module: "报销" },
  { test: /^\/api\/v1\/business-transactions/, module: "业务交易" },
  { test: /^\/api\/v1\/currency-requests/, module: "币种申请" },
  { test: /^\/api\/v1\/ai(\/|$)/, module: "AI" },
  { test: /^\/api\/v1\/email(\/|$)/, module: "邮箱" },
  { test: /^\/api\/v1\/settings\/users/, module: "用户管理" },
  { test: /^\/api\/v1\/settings\/email-accounts/, module: "邮箱账户" },
  { test: /^\/api\/v1\/settings\/ai-config/, module: "AI 配置" },
  { test: /^\/api\/v1\/settings\/backup/, module: "备份与恢复" },
  { test: /^\/api\/v1\/settings\/system-update/, module: "系统更新" },
  { test: /^\/api\/v1\/settings\/operation-logs/, module: "操作日志" },
  { test: /^\/api\/v1\/settings\/scheduled-tasks/, module: "定时任务" },
  { test: /^\/api\/v1\/settings\/access-keys/, module: "外部接口密钥" },
  { test: /^\/api\/v1\/settings\/fund-query-api/, module: "基金接口" },
  { test: /^\/api\/v1\/settings\/stock-quote-api/, module: "股票接口" },
  { test: /^\/api\/v1\/settings\/(display|app-preferences|color-scheme)/, module: "个性化设置" },
  { test: /^\/api\/v1\/settings\/feedback/, module: "意见建议" },
  { test: /^\/api\/v1\/settings(\/|$)/, module: "系统设置" },
  { test: /^\/api\/v1\/db(\/|$)/, module: "数据库" },
  { test: /^\/api\/v1\/cleanup(\/|$)/, module: "数据清理" },
  { test: /^\/api\/v1\/undo(\/|$)/, module: "撤销" },
  { test: /^\/api\/v1\/mcp(\/|$)/, module: "MCP" },
  { test: /^\/api\/v1\/attachments(\/|$)/, module: "附件" },
  { test: /^\/api\/v1\/sponsor(\/|$)/, module: "赞助" },
  { test: /^\/api\/v1\/auth(\/|$)/, module: "登录" },
  { test: /^\/api\/v1\/init(\/|$)/, module: "初始化" },
  { test: /^\/api\/desktop(\/|$)/, module: "桌面端" },
];

/** 动作：先按具体子路径覆盖，再退回「方法 + 模块」。 */
const ACTION_RULES: { test: RegExp; method?: string; action: string }[] = [
  { test: /^\/api\/v1\/entries\/delete$/, action: "删除流水" },
  { test: /^\/api\/v1\/entries\/batch-edit$/, action: "批量编辑流水" },
  { test: /^\/api\/v1\/entries\/batch-update$/, action: "批量修改流水" },
  { test: /^\/api\/v1\/entries\/purge$/, action: "彻底删除流水" },
  { test: /^\/api\/v1\/entries\/reconcile-state$/, action: "重置对账状态" },
  { test: /^\/api\/v1\/entries\/reconcile$/, action: "流水对账" },
  { test: /^\/api\/v1\/transactions\/reorder$/, action: "调整明细排序" },
  { test: /^\/api\/v1\/transactions\/detail$/, action: "维护明细记录" },
  { test: /^\/api\/v1\/accounts\/merge$/, action: "合并账户" },
  { test: /^\/api\/v1\/accounts\/recalc-balances$/, action: "重算账户余额" },
  { test: /^\/api\/v1\/accounts\/balance-reconcile$/, action: "账户余额核对" },
  { test: /^\/api\/v1\/accounts\/[^/]+\/currency-child$/, action: "新建多币种子账户" },
  { test: /^\/api\/v1\/accounts\/[^/]+\/multi-currency$/, action: "设置账户货币" },
  { test: /^\/api\/v1\/accounts\/linked-funds$/, action: "维护账户绑定货基" },
  { test: /^\/api\/v1\/statement\/import$/, action: "导入信用卡账单" },
  { test: /^\/api\/v1\/statement\/imported-mail$/, action: "整理已导入邮件" },
  { test: /^\/api\/v1\/statement\/mail-auto-import\/jobs/, action: "处理待导入邮件账单" },
  { test: /^\/api\/v1\/statement\/mail-auto-import\/schedules/, action: "设置账单自动导入计划" },
  { test: /^\/api\/v1\/import\/caizhi\/convert$/, action: "转换「彩之」备份" },
  { test: /^\/api\/v1\/settings\/backup$/, action: "备份或恢复数据" },
  { test: /^\/api\/v1\/settings\/system-update$/, action: "检查或执行系统更新" },
  { test: /^\/api\/v1\/settings\/operation-logs$/, method: "DELETE", action: "清理操作日志" },
  { test: /^\/api\/v1\/settings\/users\/add-mmah/, action: "接入 MMH 账号" },
  { test: /^\/api\/v1\/settings\/users\/register/, action: "注册新用户" },
  { test: /^\/api\/v1\/settings\/users\/bind-fnid$/, action: "绑定飞牛账号" },
  { test: /^\/api\/v1\/settings\/users\/unbind-mmh$/, action: "解绑 MMH 账号" },
  { test: /^\/api\/v1\/households\/switch$/, action: "切换账簿" },
  { test: /^\/api\/v1\/auth\/logout$/, action: "退出登录" },
  { test: /^\/api\/v1\/auth\/verify$/, action: "登录" },
  { test: /^\/api\/v1\/undo$/, action: "撤销上一次操作" },
  { test: /^\/api\/v1\/undo\/register$/, action: "登记可撤销操作" },
  { test: /^\/api\/v1\/cleanup\//, action: "清理历史数据" },
  { test: /^\/api\/v1\/db\/data$/, action: "编辑数据表" },
  { test: /^\/api\/v1\/fund\/import$/, action: "导入基金交易" },
  { test: /^\/api\/v1\/stocks\/import$/, action: "导入股票交易" },
  { test: /^\/api\/v1\/regular-invest\/(execute|batch-execute|auto-execute)$/, action: "执行定期投资" },
  // 自动通道单独给一句人话：光看「POST」分不出是用户点的还是页面自己跑的。
  { test: /^\/api\/v1\/repo\/auto-redeem$/, action: "自动赎回逆回购" },
  { test: /^\/api\/v1\/fund\/money-income\/accrue$/, action: "结转货基收益" },
  { test: /^\/api\/v1\/attachments$/, method: "DELETE", action: "删除附件" },
  { test: /^\/api\/v1\/attachments$/, action: "上传附件" },
];

/**
 * 页面路由 → 模块：业务页的 server action 表单直接 POST 到当前页面地址。
 *
 * 这类请求 pathname 是 `/` / `/accounts` / `/reimbursements` 这种页面地址，正则
 * 匹配不到 `/api/v1/*`。以前只列了设置页，于是首页记账（`createTransaction`）这类
 * 最主力的写操作一条都留不下来 —— 明细流水日志里只有 API 通道的编辑/删除/排序，
 * 看不到任何「新增」。这里把带 server action 的业务页面补齐。
 */
const PAGE_MODULES: { test: RegExp; module: string }[] = [
  { test: /^\/transactions(\/|$)/, module: "明细流水" },
  { test: /^\/accounts(\/|$)/, module: "账户" },
  { test: /^\/insurance(\/|$)/, module: "保险" },
  { test: /^\/liabilities(\/|$)/, module: "负债" },
  { test: /^\/reimbursements(\/|$)/, module: "报销" },
  { test: /^\/regular-invest(\/|$)/, module: "定期投资" },
  { test: /^\/funds(\/|$)/, module: "基金" },
  { test: /^\/settings\/family-members/, module: "家庭成员" },
  { test: /^\/settings\/counterparties/, module: "往来对象" },
  { test: /^\/settings\/institutions/, module: "机构" },
  { test: /^\/settings\/accounts/, module: "账户" },
  { test: /^\/settings\/categories/, module: "分类" },
  { test: /^\/settings\/tags/, module: "标签" },
  { test: /^\/settings\/users/, module: "用户管理" },
  { test: /^\/settings\/ledgers/, module: "账簿" },
  { test: /^\/settings\/operation-logs/, module: "操作日志" },
  { test: /^\/settings(\/|$)/, module: "系统设置" },
  // 首页：记账、编辑投资、存款到期续存、报销单等大部分 server action 都挂在这里
  { test: /^\/$/, module: "明细流水" },
];

/**
 * 子路径部署（MMH_BASE_PATH）时 proxy 看到的路径可能带前缀。带前缀会让
 * `/^\/$/`、`/^\/accounts/` 这些页面规则和 `/^\/api\/v1/` 全部失效，日志会静默
 * 变空——这种失联极难查，所以这里先归一化一次。前缀为空时是恒等变换。
 */
const BASE_PATH = (process.env.NEXT_PUBLIC_MMH_BASE_PATH || process.env.MMH_BASE_PATH || "")
  .trim()
  .replace(/\/+$/, "");

function stripBasePath(pathname: string): string {
  if (!BASE_PATH) return pathname;
  if (pathname === BASE_PATH) return "/";
  if (pathname.startsWith(`${BASE_PATH}/`)) return pathname.slice(BASE_PATH.length);
  return pathname;
}

/**
 * 判定一次请求是否要留痕，以及记成哪个模块/动作。
 * 返回 null = 不记录（读方法、只读 POST、静态资源、内部导航）。
 *
 * `serverAction`：这个请求是不是 Next 的 server action 表单提交（proxy 按
 * `next-action` 头判定）。业务页的写操作几乎都走这条通道，pathname 是页面地址，
 * 只有认出来才不会漏记；同时它也能挡掉「非表单的杂项 POST 到页面地址」。
 */
export function describeOperation(
  method: string,
  rawPathname: string,
  options?: { serverAction?: boolean },
): OperationDescriptor | null {
  const verb = method.toUpperCase();
  const pathname = stripBasePath(rawPathname);
  if (!WRITE_METHODS.has(verb)) return null;
  if (!pathname || pathname.startsWith("/_next")) return null;
  if (pathname.startsWith("/api/") && matchesAny(pathname, READ_ONLY_PATHS)) return null;

  const actionOverride = ACTION_RULES.find(
    (rule) => rule.test.test(pathname) && (!rule.method || rule.method === verb),
  );

  // 业务页的 server action：表单直接 POST 到页面地址
  if (!pathname.startsWith("/api/")) {
    if (!options?.serverAction) return null;
    const pageRule = PAGE_MODULES.find((rule) => rule.test.test(pathname));
    if (!pageRule) return null;
    return { module: pageRule.module, action: actionOverride?.action ?? "提交页面表单" };
  }

  const moduleRule = MODULE_RULES.find((rule) => rule.test.test(pathname));
  // 变量不能叫 module：Next 的 lint 规则禁止给 `module` 赋值
  const moduleName = moduleRule?.module ?? "其他操作";
  // 没有专门规则时只写动词：表格里模块与动作是两列，重复模块名反而更难扫
  const action = actionOverride?.action ?? METHOD_VERB[verb] ?? "操作";
  return { module: moduleName, action };
}

/** 查询串里不该进日志的参数名（小写子串匹配）。 */
const SENSITIVE_KEYWORDS = [
  "password",
  "passwd",
  "pwd",
  "token",
  "secret",
  "apikey",
  "api_key",
  "authorization",
  "credential",
  "code",
  "signature",
];

/**
 * 脱敏 + 截断后的查询串，用于在日志里指认具体对象（如 `?accountId=xxx`）。
 * 返回不带前导 `?` 的文本，没内容时返回 null。
 */
export function summarizeQuery(search: string): string | null {
  const raw = (search ?? "").replace(/^\?/, "");
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const parts: string[] = [];
  for (const [key, value] of params) {
    if (parts.length >= 6) break;
    const lower = key.toLowerCase();
    if (SENSITIVE_KEYWORDS.some((word) => lower.includes(word))) {
      parts.push(`${key}=***`);
      continue;
    }
    const text = value.length > 60 ? `${value.slice(0, 60)}…` : value;
    parts.push(`${key}=${text}`);
  }
  const summary = parts.join("&");
  return summary ? summary.slice(0, 240) : null;
}
