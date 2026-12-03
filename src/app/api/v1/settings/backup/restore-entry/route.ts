/**
 * [FORK] 从备份位置直接恢复：体检页上某个包点「恢复」。
 *
 * 和 `POST /api/v1/settings/backup`（浏览器上传一个包再恢复）走的是同一套恢复任务，
 * 差别只在「字节从哪来」：那边来自 multipart 上传，这边从本地目录 / WebDAV / FTP /
 * SMB / S3 读回来，落成同样的临时文件再交给 `startRestoreTask()`。
 *
 * 所以进度、状态、互斥、失败文案全部与上传恢复一致，前端仍然轮询
 * `GET /api/v1/settings/backup?mode=restore-status&id=…`。
 *
 * 权限也一致：管理员 + 敏感操作密码。一旦点了「恢复」，当前账簿的数据会被这个包
 * 覆盖，这是这个应用里最重的写操作，不能因为「包本来就在服务器上」就放宽。
 */
import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";

import { prisma } from "@/lib/db/prisma";
import { getCurrentUser, isAdmin } from "@/lib/server/auth";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { verifySensitiveOperationPassword } from "@/lib/server/sensitive-operation-auth";
import { resolveBackupEntry } from "@/lib/server/backup-entry";
import { BackupFileTooLargeError } from "@/lib/server/backup-target";
import { RESTORE_UPLOAD_LIMIT_BYTES, RESTORE_UPLOAD_LIMIT_LABEL } from "@/lib/backup-upload-limit";
import {
  cleanupRestoreTasks,
  isRestoreRunning,
  restoreFailureMessage,
  startRestoreTask,
  writeRestoreBytesToTemp,
} from "@/lib/server/restore-task";

export const runtime = "nodejs";

type RestoreEntryBody = {
  source: string;
  name: string;
  userPassword: string;
  backupPassphrase: string;
};

function readBody(raw: unknown): RestoreEntryBody {
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    source: String(body.source ?? ""),
    name: String(body.name ?? ""),
    userPassword: String(body.userPassword ?? body.password ?? ""),
    backupPassphrase: String(
      body.backupPassphrase ??
        body.backupPassword ??
        body.encryptionPassphrase ??
        body.encryptionInfo ??
        "",
    ),
  };
}

/**
 * POST /api/v1/settings/backup/restore-entry
 * body: `{ source, name, userPassword, backupPassphrase? }`
 * → 202 `{ ok: true, restoreId, task }`，随后轮询 restore-status。
 */
export async function POST(req: NextRequest) {
  cleanupRestoreTasks();

  const currentUser = await getCurrentUser();
  if (!currentUser) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED", error: "Sign in required." }, { status: 401 });
  }
  if (!isAdmin(currentUser)) {
    return NextResponse.json(
      { ok: false, code: "ADMIN_REQUIRED", error: "Only administrators can restore a backup." },
      { status: 403 },
    );
  }

  const body = readBody(await req.json().catch(() => null));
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

  // 全站互斥：恢复会删写同一批表，一个在跑的时候不能再起第二个。
  if (isRestoreRunning()) {
    return NextResponse.json(
      {
        ok: false,
        code: "RESTORE_ALREADY_RUNNING",
        error: "A restore task is already running. Wait for it to finish and retry.",
      },
      { status: 409 },
    );
  }

  const entry = await resolveBackupEntry(body.source, body.name);
  if (!entry.ok) {
    return NextResponse.json({ ok: false, code: entry.code, error: entry.error }, { status: entry.status });
  }

  const { householdId, user } = await getHouseholdScope();
  const dbUser = user
    ? await prisma.user.findUnique({
        where: { id: user.id },
        select: {
          name: true,
          role: true,
          isSystem: true,
          email: true,
          passwordHash: true,
        },
      })
    : null;

  let packagePath: string;
  try {
    const bytes = await entry.target.read(entry.name, RESTORE_UPLOAD_LIMIT_BYTES);
    packagePath = await writeRestoreBytesToTemp(bytes);
  } catch (error) {
    const message = restoreFailureMessage(error);
    const tooLarge = error instanceof BackupFileTooLargeError;
    console.error("Backup restore from storage failed", error);
    return NextResponse.json(
      {
        ok: false,
        code: tooLarge ? "FILE_TOO_LARGE" : "INVALID_BACKUP_FILE",
        error: tooLarge
          ? `这个包超过 ${RESTORE_UPLOAD_LIMIT_LABEL}，无法在网页上恢复。请下载后用命令行方式恢复。`
          : `读取备份包失败：${message}`,
      },
      { status: tooLarge ? 413 : 400 },
    );
  }

  try {
    const task = startRestoreTask({
      householdId,
      userId: currentUser.id,
      packagePath,
      passphrase: body.backupPassphrase.trim(),
      fallbackAdmin: dbUser,
      origin: "storage",
    });
    return NextResponse.json(
      { ok: true, restoreId: task.id, task, message: "Restore task started." },
      { status: 202 },
    );
  } catch (error) {
    await fs.promises.unlink(packagePath).catch(() => undefined);
    console.error("Backup restore from storage failed", error);
    return NextResponse.json(
      { ok: false, code: "RESTORE_FAILED", error: restoreFailureMessage(error) },
      { status: 500 },
    );
  }
}
