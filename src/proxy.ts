import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getApiKeyPolicyDecision } from "@/lib/api-key-policy";
import { verifyAccessKey } from "@/lib/server/access-key-auth";
import {
  extractAccessHostnames,
  isAccessHostnameAllowed,
  normalizeAccessHostname,
  parseAllowedAccessList,
} from "@/lib/access-whitelist";
import {
  HOUSEHOLD_COOKIE,
  USER_ID_COOKIE,
  USERNAME_COOKIE,
  VERIFIED_COOKIE,
  verifyVerifiedSessionValue,
} from "@/lib/server/session-cookies";
import { resolveSessionUser } from "@/lib/server/session-user";
import { FEATURE_LABELS, getDisabledFeatureForApiPath } from "@/lib/server/feature-toggles";
// [FORK] 操作日志：写请求统一落一条记录（设置 → 系统与维护 → 操作日志）
import {
  AUTOMATION_USERNAME,
  correctSessionHouseholdId,
  recordOperation,
  type OperationLogResult,
} from "@/lib/server/operation-log";
import { describeOperation, summarizeQuery } from "@/lib/server/operation-log/route-map";

const CACHE_TTL = 5_000;
const LOOKUP_TIMEOUT_MS = 1_200;

const PUBLIC_PATHS = [
  "/login",
  "/api/health",
  "/api/v1/auth",
  "/api/v1/settings/catalog",
  "/api/v1/settings/system",
  "/_next",
  "/favicon",
  "/manifest",
  "/sw.js",
  "/branding",
];

const READ_ONLY_PREVIEW_PATHS = [
  "/api/v1/statement/parse",
  "/api/v1/fund/import",
  "/api/v1/stocks/import",
];

function isPublicPath(pathname: string) {
  return PUBLIC_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

let allowedOriginsCache: string[] | null = null;
let allowedOriginsCacheTime = 0;
let originCheckEnabledCache: boolean | null = null;
let originCheckEnabledCacheTime = 0;

type SettingState<T> = { ok: true; value: T } | { ok: false };

async function lookupSystemSetting(key: string): Promise<{ ok: true; value: string | null } | { ok: false }> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ ok: false }>((resolve) => {
    timeoutId = setTimeout(() => resolve({ ok: false }), LOOKUP_TIMEOUT_MS);
  });

  try {
    return await Promise.race([
      prisma.systemSetting
        .findUnique({ where: { key }, select: { value: true } })
        .then((row) => ({ ok: true as const, value: row?.value ?? null }))
        .catch(() => ({ ok: false as const })),
      timeout,
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timeoutId = setTimeout(() => resolve(null), timeoutMs);
  });

  try {
    return await Promise.race([operation.catch(() => null), timeout]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

async function getOriginCheckEnabledState(): Promise<SettingState<boolean>> {
  if (originCheckEnabledCache !== null && Date.now() - originCheckEnabledCacheTime < CACHE_TTL) {
    return { ok: true, value: originCheckEnabledCache };
  }

  const row = await lookupSystemSetting("origin_check_enabled");
  if (!row.ok) {
    if (originCheckEnabledCache !== null) return { ok: true, value: originCheckEnabledCache };
    return { ok: false };
  }
  originCheckEnabledCache = row.value === "true";
  originCheckEnabledCacheTime = Date.now();
  return { ok: true, value: originCheckEnabledCache };
}

async function getAllowedOriginsState(): Promise<SettingState<string[]>> {
  if (allowedOriginsCache && Date.now() - allowedOriginsCacheTime < CACHE_TTL) {
    return { ok: true, value: allowedOriginsCache };
  }

  const row = await lookupSystemSetting("allowed_dev_origins");
  if (!row.ok) {
    if (allowedOriginsCache) return { ok: true, value: allowedOriginsCache };
    return { ok: false };
  }

  allowedOriginsCache = parseAllowedAccessList(row.value);

  allowedOriginsCacheTime = Date.now();
  return { ok: true, value: allowedOriginsCache };
}

async function getAllowedOrigins(): Promise<string[]> {
  const state = await getAllowedOriginsState();
  return state.ok ? state.value : [];
}

function splitHeaderValues(value: string | null): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function extractForwardedHostnames(value: string | null): string[] {
  return splitHeaderValues(value)
    .flatMap((entry) => entry.split(";").map((part) => part.trim()))
    .filter((part) => part.toLowerCase().startsWith("host="))
    .map((part) => part.slice("host=".length).replace(/^"|"$/g, ""));
}

function extractRequestHostnames(req: NextRequest): string[] {
  const candidates = [
    ...extractForwardedHostnames(req.headers.get("forwarded")),
    ...splitHeaderValues(req.headers.get("x-forwarded-host")),
  ];
  const host = req.headers.get("host");
  if (host) candidates.push(host);
  candidates.push(req.nextUrl.hostname);
  return Array.from(new Set(candidates.map(normalizeAccessHostname).filter(Boolean)));
}

async function isBrowserApiOriginAllowed(req: NextRequest): Promise<boolean> {
  if (!req.nextUrl.pathname.startsWith("/api/")) return true;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  // A gateway may rewrite Host while the browser still considers the page and
  // API request to be same-origin. Trust the explicit Fetch Metadata signal.
  const fetchSite = req.headers.get("sec-fetch-site")?.toLowerCase();
  if (fetchSite && fetchSite !== "cross-site") return true;
  const originHostname = normalizeAccessHostname(origin);
  if (!originHostname) return false;
  if (extractRequestHostnames(req).includes(originHostname)) return true;
  return isAccessHostnameAllowed(originHostname, await getAllowedOrigins());
}

function getProvidedApiKey(req: NextRequest): string | null {
  const auth = req.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return req.headers.get("x-api-key")?.trim() || null;
}

async function getVerifiedApiKey(key: string) {
  return withTimeout(verifyAccessKey(key), LOOKUP_TIMEOUT_MS);
}

async function getSessionWriteRole(
  req: NextRequest,
  verifiedUserId: string,
): Promise<"readOnly" | "writeable" | "unknown" | "unavailable"> {
  // Resolve through the same helper the app uses for pages and server actions
  // (src/lib/server/session-user.ts). Looking the user up by id alone used to
  // deny every write as soon as the cookie's id no longer existed — while GET
  // pages kept rendering via the name/household fallback, so the UI looked
  // logged in and every save failed with Next's generic
  // "An unexpected response was received from the server."
  const resolution = await resolveSessionUser(
    {
      userId: verifiedUserId,
      username: req.cookies.get(USERNAME_COOKIE)?.value,
      householdId: req.cookies.get(HOUSEHOLD_COOKIE)?.value,
    },
    { totalTimeoutMs: LOOKUP_TIMEOUT_MS },
  );

  if (!resolution.user) {
    // 数据库连不上 / 查询超时不是登录失效：返回 unavailable，让调用方提示稍后重试，
    // 而不是误导用户退出登录（退出登录本身也要查库）。
    return resolution.reason === "lookup-timeout" ? "unavailable" : "unknown";
  }
  return resolution.user.role === "viewer" && resolution.user.isSystem !== true ? "readOnly" : "writeable";
}

/**
 * Denial payload for the write gate.
 *
 * Server actions POST to the page URL, and Next only surfaces the response
 * body as the thrown error when the status is >= 400 **and** the media type is
 * exactly `text/plain` — anything else (JSON included) collapses into
 * "An unexpected response was received from the server." So page requests get a
 * plain-text message the form can show, while /api/ keeps its JSON contract.
 */
function writeDeniedResponse(req: NextRequest, status: number, code: string, message: string) {
  if (req.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ ok: false, code, error: message }, { status });
  }
  return new NextResponse(message, { status, headers: { "content-type": "text/plain" } });
}

/**
 * [FORK] 操作日志：为一次写请求记一条日志。
 *
 * 只处理「写方法 + 需要留痕的路径」（判定在 operation-log/route-map.ts 里）。
 * 记录是 fire-and-forget 的：不 await、不抛错，绝不因为日志拖慢或打断请求。
 * 只在会话已通过登录校验的分支调用，未认证的请求不记录，避免被刷爆日志表。
 */
/**
 * [FORK] 页面里的自动巡检会 POST 写接口：进入页面时的开机检查（定投执行、货基
 * 收益结转、到期回款），以及进逆回购页签补一次回款。它们都带着登录 cookie，
 * 如果不管，日志里就成了「admin 执行定期投资」——用户明明只是在看基金页。
 * 前端给这类请求带上 `x-mmh-automation`，这里换成「系统自动」并把触发场景记进
 * 说明，人工操作不受影响。
 */
const AUTOMATION_SOURCES: Record<string, string> = {
  "startup-check": "进入页面自动巡检",
  "repo-tab-open": "进入逆回购页签补到期回款",
};

/**
 * [FORK] 自动任务的留痕去重。
 *
 * 巡检是「每次加载页面都跑一轮」的：一轮连发三个写接口，用户来回切页面时，六秒
 * 就能写二十条一模一样的「进入页面自动巡检」。这类记录对人没有任何信息量，只会
 * 把真人的操作淹掉。
 *
 * 口径：同一个触发来源 + 同一个路径，每个本地日期只留第一条。真正的执行细节
 * （今天结转了几笔、赎回了几笔）在「执行回执」和定时任务页里，日志只负责证明
 * 「今天系统动过这条链路」。进程重启会重置，最多多出一条，可以接受。
 */
const automationLoggedDay = new Map<string, string>();

function shouldLogAutomation(code: string, pathname: string): boolean {
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
  const key = `${code}:${pathname}`;
  if (automationLoggedDay.get(key) === day) return false;
  if (automationLoggedDay.size > 200) automationLoggedDay.clear();
  automationLoggedDay.set(key, day);
  return true;
}

/** Next 的 server action 表单提交会带 `next-action` 头（大小写由 Headers 归一）。 */
function isServerActionRequest(req: NextRequest): boolean {
  return Boolean(req.headers.get("next-action"));
}

function logWriteRequest(
  req: NextRequest,
  identity: { userId?: string | null; username?: string | null; householdId?: string | null },
  extra?: { result?: OperationLogResult; statusCode?: number | null; detail?: string | null },
) {
  const pathname = req.nextUrl.pathname;
  const serverAction = isServerActionRequest(req);
  const descriptor = describeOperation(req.method, pathname, { serverAction });
  if (!descriptor) return;
  const forwardedFor = req.headers.get("x-forwarded-for") ?? "";
  const ip = forwardedFor.split(",")[0]?.trim() || req.headers.get("x-real-ip") || null;
  const automationCode = req.headers.get("x-mmh-automation");
  const automationLabel = automationCode ? (AUTOMATION_SOURCES[automationCode] ?? "页面自动任务") : null;
  // 自动任务按「来源 + 路径 + 当天」去重：一次巡检的三个接口各留一条，重复加载不再刷屏。
  if (automationCode && automationLabel && !shouldLogAutomation(automationCode, pathname)) return;
  const detail = automationLabel
    ? `${automationLabel}（触发账号 ${identity.username ?? "未知"}）`
    : (extra?.detail ?? null);
  void recordOperation({
    module: descriptor.module,
    action: descriptor.action,
    method: req.method,
    path: pathname,
    query: summarizeQuery(req.nextUrl.search),
    householdId: identity.householdId ?? null,
    userId: identity.userId ?? null,
    username: automationLabel ? AUTOMATION_USERNAME : (identity.username ?? null),
    result: extra?.result ?? "submitted",
    statusCode: extra?.statusCode ?? null,
    ip,
    userAgent: req.headers.get("user-agent"),
    detail,
  });
}

/**
 * [FORK] 会话 cookie 里的账簿 id 自愈。
 *
 * 新建账簿会把会话切到新账簿，账簿随后被删掉时 cookie 还留着那个已经不存在的
 * id。日志归属靠 recordOperation 兜得住，但 cookie 本身也该纠正回来，否则每个
 * 写请求都要再校正一次。查不到真实账簿时不写 cookie，避免把一个有效会话改坏。
 */
async function nextWithCorrectedHousehold(householdId: string | null): Promise<NextResponse> {
  const response = NextResponse.next();
  if (!householdId) return response;
  const corrected = await correctSessionHouseholdId(householdId);
  if (corrected && corrected !== householdId) {
    response.cookies.set(HOUSEHOLD_COOKIE, corrected, {
      path: "/",
      maxAge: 31536000,
      sameSite: "lax",
    });
  }
  return response;
}

function isAllowedReadOnlyMutation(req: NextRequest): boolean {  const { pathname, searchParams } = req.nextUrl;
  if (
    pathname === "/api/v1/auth/logout" ||
    pathname === "/api/v1/auth/verify" ||
    pathname === "/api/v1/auth/password-reset/request" ||
    pathname === "/api/v1/auth/password-reset/confirm"
  ) {
    return true;
  }
  if (pathname === "/api/v1/households/switch") return true;
  if (pathname === "/api/v1/settings/backup") {
    const mode = searchParams.get("mode");
    return mode === "export" || mode === "table-export";
  }
  return READ_ONLY_PREVIEW_PATHS.includes(pathname);
}

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (!(await isBrowserApiOriginAllowed(req))) {
    const deniedOrigin = req.headers.get("origin");
    const deniedOriginHost = deniedOrigin ? normalizeAccessHostname(deniedOrigin) : "";
    console.error(
      "[proxy] Cross-origin API request denied - origin:",
      deniedOrigin,
      "hostnames:",
      extractRequestHostnames(req),
    );
    return NextResponse.json(
      {
        ok: false,
        code: "CROSS_ORIGIN_DENIED",
        error: deniedOriginHost
          ? `跨域请求被拒绝：来源 ${deniedOriginHost} 不在允许列表中。若经网关、反向代理或远程中继访问，请在 系统设置 → 数据库 → 访问白名单 中添加 ${deniedOriginHost}，或改用局域网地址直接访问。`
          : "跨域浏览器 API 请求不被允许：请求缺少有效的来源（Origin）信息。",
      },
      { status: 403 },
    );
  }

  if (isPublicPath(pathname)) {
    return NextResponse.next();
  }

  const originCheck = await getOriginCheckEnabledState();
  if (!originCheck.ok && pathname.startsWith("/api/")) {
    return NextResponse.json(
      { ok: false, code: "ACCESS_SETTINGS_UNAVAILABLE", error: "Access-control settings are temporarily unavailable." },
      { status: 503 },
    );
  }
  if (originCheck.ok && originCheck.value) {
    const allowedState = await getAllowedOriginsState();
    if (!allowedState.ok) {
      return NextResponse.json(
        { ok: false, code: "ACCESS_SETTINGS_UNAVAILABLE", error: "Access allowlist settings are temporarily unavailable." },
        { status: 503 },
      );
    }
    const allowed = allowedState.value;
    const hostnames = extractAccessHostnames(req.headers, req.nextUrl.hostname);
    const hasDisallowedHost =
      hostnames.length === 0 || hostnames.some((hostname) => !isAccessHostnameAllowed(hostname, allowed));
    if (hasDisallowedHost) {
      console.error("[proxy] Access denied - hostnames:", hostnames, "allowed:", allowed);
      return NextResponse.json(
        {
          ok: false,
          code: "ACCESS_HOST_DENIED",
          error: `访问地址未在白名单中：${hostnames.join("、") || "未知来源"}。请在 系统设置 → 数据库 → 访问白名单 中添加该地址。`,
        },
        { status: 403 },
      );
    }
  }

  const cookieUserId = req.cookies.get(USER_ID_COOKIE)?.value?.trim();
  const verified = verifyVerifiedSessionValue(req.cookies.get(VERIFIED_COOKIE)?.value, cookieUserId);
  if (verified.ok) {
    // [FORK] 操作日志的会话快照：用户名与账簿直接取自 cookie，避免为日志多查一次库
    const logIdentity = {
      userId: verified.userId,
      username: req.cookies.get(USERNAME_COOKIE)?.value ?? null,
      householdId: req.cookies.get(HOUSEHOLD_COOKIE)?.value ?? null,
    };
    if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS" && !isAllowedReadOnlyMutation(req)) {
      const role = await getSessionWriteRole(req, verified.userId);
      if (role === "unknown" || role === "unavailable") {
        console.error("[proxy] Write access denied - session user could not be resolved:", {
          pathname,
          method: req.method,
          reason: role,
          hasUserIdCookie: Boolean(cookieUserId),
          hasUsernameCookie: Boolean(req.cookies.get(USERNAME_COOKIE)?.value),
          hasHouseholdCookie: Boolean(req.cookies.get(HOUSEHOLD_COOKIE)?.value),
        });
        if (role === "unavailable") {
          // [FORK] 操作日志同样记录这一条：数据库不可用时的写拦截与登录失效分开记，
          // 排查时能一眼看出是「库挂了」而不是「会话没了」。
          logWriteRequest(req, logIdentity, {
            result: "denied",
            statusCode: 503,
            detail: "数据库暂时无法连接，写操作被拦下",
          });
          return writeDeniedResponse(
            req,
            503,
            "SESSION_LOOKUP_UNAVAILABLE",
            "数据库暂时无法连接，未能确认当前账号的写权限，请稍后重试。",
          );
        }
        logWriteRequest(req, logIdentity, {
          result: "denied",
          statusCode: 401,
          detail: "登录状态已失效，写操作被拦下",
        });
        return writeDeniedResponse(
          req,
          401,
          "SESSION_ROLE_UNAVAILABLE",
          "登录状态已失效，无法确认当前账号的写权限。请退出登录后重新登录再试。",
        );
      }
      if (role === "readOnly") {
        console.error("[proxy] Write access denied - read-only account:", { pathname, method: req.method });
        logWriteRequest(req, logIdentity, {
          result: "denied",
          statusCode: 403,
          detail: "只读账号的写操作被拦下",
        });
        return writeDeniedResponse(req, 403, "READ_ONLY", "当前账号为只读账号，无法修改数据。");
      }
    }
    logWriteRequest(req, logIdentity);
    // [FORK] 功能开关拦截（2026-12-27）：AI / MCP / 基金 API / 股票行情 API 在设置里被关掉后，
    // 对应接口直接 403——只藏入口不算关，收藏了网址照样能用。
    //
    // 放在这里（会话已验证、写权限已确认之后）：让「未登录」优先于「功能已关闭」，
    // 用户该看到的是登录提示，不是功能提示。
    //
    // 例外：开关自己的接口永远放行。否则关掉之后就无法再打开，只能改库。
    if (pathname !== "/api/v1/settings/feature-toggles") {
      const disabledFeature = await getDisabledFeatureForApiPath(pathname);
      if (disabledFeature) {
        return NextResponse.json(
          {
            ok: false,
            code: "FEATURE_DISABLED",
            error: `${FEATURE_LABELS[disabledFeature]} 已在「系统设置」中关闭，需要时请重新开启。`,
          },
          { status: 403 },
        );
      }
    }
    return nextWithCorrectedHousehold(logIdentity.householdId);
  }

  if (pathname.startsWith("/api/")) {
    const apiKey = getProvidedApiKey(req);
    const verifiedKey = apiKey ? await getVerifiedApiKey(apiKey) : null;
    if (verifiedKey) {
      const policy = getApiKeyPolicyDecision(pathname, req.method, verifiedKey.scope);
      if (!policy.ok) {
        return NextResponse.json(
          { ok: false, code: policy.code ?? "API_KEY_SCOPE_DENIED", error: policy.error ?? "API key access is not allowed for this endpoint." },
          { status: 403 },
        );
      }
      // [FORK] 外部 API Key / MCP 的写操作同样留痕
      logWriteRequest(req, {
        userId: null,
        username: "外部 API Key",
        householdId: req.cookies.get(HOUSEHOLD_COOKIE)?.value ?? null,
      });
      return NextResponse.next();
    }
    return NextResponse.json(
      {
        ok: false,
        code: apiKey ? "INVALID_API_KEY" : "UNAUTHORIZED",
        error: apiKey ? "API Key 无效" : "未登录",
      },
      { status: 401 },
    );
  }

  const loginUrl = req.nextUrl.clone();
  loginUrl.pathname = "/login";
  loginUrl.searchParams.delete("error");
  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
