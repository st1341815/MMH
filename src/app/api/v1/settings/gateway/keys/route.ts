import { NextRequest, NextResponse } from "next/server";

import { getCurrentUser, isAdmin } from "@/lib/server/auth";

export const runtime = "nodejs";

/**
 * [FORK] 手机网关 Key 管理（代理到网关的管理接口）
 *
 * GET    /api/v1/settings/gateway/keys           列出所有 Key
 * POST   /api/v1/settings/gateway/keys           签发新 Key，明文只返回一次
 *        Body: { name: string, scope: "read" | "write" }
 * DELETE /api/v1/settings/gateway/keys?name=xxx[&purge=1]
 *
 * 权限：仅管理员。网关 Key 是全局的（不分账簿），普通用户不该看到别人的设备。
 *
 * 为什么走服务端代理而不是浏览器直连：网关管理接口用共享令牌鉴权，
 * 令牌一旦下发到浏览器就等于公开。浏览器只跟 MMH 说话，MMH 用会话鉴权。
 */

const GATEWAY_URL = (process.env.MMH_GATEWAY_URL || "http://gateway:7776").replace(/\/+$/, "");
const GATEWAY_TOKEN = process.env.MMH_GATEWAY_ADMIN_TOKEN || "";

type GatewayReply = {
  ok: boolean;
  status: number;
  data?: unknown;
  code?: string;
  error?: string;
};

async function callGateway(path: string, init?: RequestInit): Promise<GatewayReply> {
  if (!GATEWAY_TOKEN) {
    return {
      ok: false,
      status: 503,
      code: "GATEWAY_NOT_CONFIGURED",
      error: "网关管理令牌未配置（MMH_GATEWAY_ADMIN_TOKEN）",
    };
  }

  try {
    const res = await fetch(`${GATEWAY_URL}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        "X-Gateway-Admin-Token": GATEWAY_TOKEN,
        ...((init?.headers as Record<string, string> | undefined) ?? {}),
      },
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      ok: res.ok && payload.ok !== false,
      status: res.status,
      data: payload.data,
      code: payload.code as string | undefined,
      error: payload.error as string | undefined,
    };
  } catch {
    return {
      ok: false,
      status: 502,
      code: "GATEWAY_UNREACHABLE",
      error: "连不上网关服务（mmh-gateway 容器是否在运行？）",
    };
  }
}

async function requireAdmin() {
  const user = await getCurrentUser();
  if (!user) {
    return {
      user: null,
      deny: NextResponse.json({ ok: false, code: "UNAUTHORIZED", error: "未登录" }, { status: 401 }),
    };
  }
  if (!isAdmin(user)) {
    return {
      user: null,
      deny: NextResponse.json({ ok: false, code: "FORBIDDEN", error: "只有管理员能管理网关 Key" }, { status: 403 }),
    };
  }
  return { user, deny: null };
}

function fail(reply: GatewayReply) {
  return NextResponse.json(
    { ok: false, code: reply.code ?? "GATEWAY_ERROR", error: reply.error ?? "网关返回错误" },
    { status: reply.status >= 400 && reply.status < 600 ? reply.status : 502 },
  );
}

export async function GET() {
  const { deny } = await requireAdmin();
  if (deny) return deny;

  const reply = await callGateway("/admin/v1/keys");
  if (!reply.ok) return fail(reply);
  return NextResponse.json({ ok: true, data: reply.data });
}

export async function POST(req: NextRequest) {
  const { deny } = await requireAdmin();
  if (deny) return deny;

  let body: { name?: unknown; scope?: unknown };
  try {
    body = (await req.json()) as { name?: unknown; scope?: unknown };
  } catch {
    return NextResponse.json({ ok: false, code: "BAD_BODY", error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const name = String(body.name ?? "").trim();
  const scope = String(body.scope ?? "write").trim();
  if (!name) {
    return NextResponse.json({ ok: false, code: "NAME_REQUIRED", error: "请填写设备名称" }, { status: 400 });
  }
  if (name.length > 64) {
    return NextResponse.json({ ok: false, code: "NAME_TOO_LONG", error: "名称最多 64 个字符" }, { status: 400 });
  }
  if (scope !== "read" && scope !== "write") {
    return NextResponse.json({ ok: false, code: "INVALID_SCOPE", error: "权限只能是只读或读写" }, { status: 400 });
  }

  const reply = await callGateway("/admin/v1/keys", {
    method: "POST",
    body: JSON.stringify({ name, scope }),
  });
  if (!reply.ok) return fail(reply);
  return NextResponse.json({ ok: true, data: reply.data }, { status: 201 });
}

export async function DELETE(req: NextRequest) {
  const { deny } = await requireAdmin();
  if (deny) return deny;

  const name = (req.nextUrl.searchParams.get("name") ?? "").trim();
  const purge = req.nextUrl.searchParams.get("purge") === "1";
  if (!name) {
    return NextResponse.json({ ok: false, code: "NAME_REQUIRED", error: "缺少设备名称" }, { status: 400 });
  }

  const path = `/admin/v1/keys/${encodeURIComponent(name)}${purge ? "?purge=1" : ""}`;
  const reply = await callGateway(path, { method: "DELETE" });
  if (!reply.ok) return fail(reply);
  return NextResponse.json({ ok: true, data: reply.data });
}
