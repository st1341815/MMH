/**
 * [FORK] 体检页的「导出 / 删除」：对某个已存在的备份包做下载或删除。
 *
 * 与 `POST /api/v1/settings/backup?mode=export` 的区别是那个接口**生成**一个新包，
 * 这里拿到的是**已经躺在备份位置上的那个包**——可能在本地目录，也可能在
 * WebDAV / FTP / SMB / S3 上。文件名由体检接口给出，路径由服务端自己解析
 * （见 backup-entry.ts），客户端不能传路径。
 *
 * 两个动作都要验证当前管理员的操作密码：
 *   - 导出 = 把整本账簿数据交出去，和「生成包」同等敏感；
 *   - 删除 = 不可逆，且删掉的往往正是用户手里唯一的那份历史备份。
 *
 * 只读/破坏面都在 `BackupTarget` 上：`read()` 与 `remove()` 是唯一两个动词。
 */
import { NextRequest, NextResponse } from "next/server";
import { Readable } from "node:stream";

import { getCurrentUser, isAdmin } from "@/lib/server/auth";
import { verifySensitiveOperationPassword } from "@/lib/server/sensitive-operation-auth";
import { attachmentDisposition } from "@/lib/server/attachment-disposition";
import { resolveBackupEntry } from "@/lib/server/backup-entry";
import { BackupFileTooLargeError } from "@/lib/server/backup-target";

export const runtime = "nodejs";

/**
 * 导出上限。
 *
 * 这个接口会把整包读进内存再交给浏览器（各协议的流式读法差异太大，为了一个下载
 * 按钮把五套流都实现一遍不划算）。512MB 与网页恢复的上传上限对齐——比这更大的包
 * 本来就进不了网页恢复流程，提示用户去备份位置直接取更诚实。
 */
const EXPORT_LIMIT_BYTES = 512 * 1024 * 1024;
const EXPORT_LIMIT_LABEL = "512MB";

type FileActionBody = {
  source: string;
  name: string;
  userPassword: string;
};

function readBody(raw: unknown): FileActionBody {
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    source: String(body.source ?? ""),
    name: String(body.name ?? ""),
    userPassword: String(body.userPassword ?? body.password ?? ""),
  };
}

async function guard() {
  const user = await getCurrentUser();
  if (!user) {
    return {
      denied: NextResponse.json(
        { ok: false, code: "UNAUTHORIZED", error: "Sign in required." },
        { status: 401 },
      ),
    };
  }
  if (!isAdmin(user)) {
    return {
      denied: NextResponse.json(
        { ok: false, code: "ADMIN_REQUIRED", error: "Only administrators can manage backup files." },
        { status: 403 },
      ),
    };
  }
  return { denied: null };
}

async function readJson(req: NextRequest) {
  return readBody(await req.json().catch(() => null));
}

/**
 * POST /api/v1/settings/backup/file
 * body: `{ source: "local" | "remote", name, userPassword }`
 * → 返回该包的原始字节（`Content-Disposition: attachment`）。
 */
export async function POST(req: NextRequest) {
  const { denied } = await guard();
  if (denied) return denied;

  const body = await readJson(req);
  const credentialDenied = await verifySensitiveOperationPassword(body.userPassword);
  if (!credentialDenied.ok) {
    return NextResponse.json(
      {
        ok: false,
        code: credentialDenied.code ?? "AUTH_VERIFICATION_FAILED",
        error: credentialDenied.error ?? "Password verification failed.",
      },
      { status: credentialDenied.status ?? 401 },
    );
  }

  const entry = await resolveBackupEntry(body.source, body.name);
  if (!entry.ok) {
    return NextResponse.json({ ok: false, code: entry.code, error: entry.error }, { status: entry.status });
  }

  try {
    const bytes = await entry.target.read(entry.name, EXPORT_LIMIT_BYTES);
    // `Readable.from(buffer)` 而不是直接塞进 Response：让 Next 按流式返回，
    // 不必再复制一份同样的字节到另一个 Buffer 里。
    return new Response(Readable.toWeb(Readable.from(bytes)) as ReadableStream, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": attachmentDisposition(entry.name),
        "Content-Length": String(bytes.length),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "读取备份包失败。";
    const tooLarge = error instanceof BackupFileTooLargeError;
    console.error("Backup file export failed", error);
    return NextResponse.json(
      {
        ok: false,
        code: tooLarge ? "FILE_TOO_LARGE" : "EXPORT_FAILED",
        error: tooLarge
          ? `这个包超过 ${EXPORT_LIMIT_LABEL}，无法在网页上导出。请到备份位置直接取文件。`
          : `读取备份包失败：${message}`,
      },
      { status: tooLarge ? 413 : 500 },
    );
  }
}

/**
 * DELETE /api/v1/settings/backup/file
 * body: `{ source: "local" | "remote", name, userPassword }`
 * → `{ ok: true, source, name }`
 */
export async function DELETE(req: NextRequest) {
  const { denied } = await guard();
  if (denied) return denied;

  const body = await readJson(req);
  const credentialDenied = await verifySensitiveOperationPassword(body.userPassword);
  if (!credentialDenied.ok) {
    return NextResponse.json(
      {
        ok: false,
        code: credentialDenied.code ?? "AUTH_VERIFICATION_FAILED",
        error: credentialDenied.error ?? "Password verification failed.",
      },
      { status: credentialDenied.status ?? 401 },
    );
  }

  const entry = await resolveBackupEntry(body.source, body.name);
  if (!entry.ok) {
    return NextResponse.json({ ok: false, code: entry.code, error: entry.error }, { status: entry.status });
  }

  try {
    await entry.target.remove(entry.name);
    return NextResponse.json({ ok: true, source: body.source, name: entry.name });
  } catch (error) {
    const message = error instanceof Error ? error.message : "删除备份包失败。";
    console.error("Backup file delete failed", error);
    return NextResponse.json(
      { ok: false, code: "DELETE_FAILED", error: `删除备份包失败：${message}` },
      { status: 500 },
    );
  }
}
