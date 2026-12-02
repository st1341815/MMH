/**
 * [FORK] 备份包体检
 *
 * 扫描自动备份目录，逐个解析备份包的容器类型、加密状态和账簿归属，
 * 并判断它能不能恢复到当前这套部署。
 *
 * 为什么需要：恢复侧只有两条路——「替换磁盘上的 SQLite 文件」和「逐行导入」。
 * PostgreSQL 部署拿到 sqlite 整库快照会直接失败，而界面上在此之前没有任何
 * 地方能看出「这个包我这儿用不了」，用户只能上传之后撞报错。
 *
 * 只读：不写文件、不改配置、不触发任何备份或恢复。
 */
import { NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";

import { getCurrentUser, isAdmin } from "@/lib/server/auth";
import { decodeBackupPackage } from "@/lib/server/backup-package";
import { defaultAutoBackupDir } from "@/lib/server/backup-target";
import { isSqliteFileDatabase } from "@/lib/server/sqlite-snapshot";

export const runtime = "nodejs";

/** 超过这个大小的包只报文件信息。解析要整包进内存，几百 MB 的包会拖垮进程。 */
const MAX_INSPECT_BYTES = 64 * 1024 * 1024;
const BACKUP_FILE_RE = /\.(mmh-backup|mmhbackup)$/i;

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
  reason: string;
};

function describeRestorability(packageType: string, container: string) {
  const isSnapshot =
    packageType === "encrypted-sqlite-backup"
    || packageType === "sqlite-backup"
    || container === "sqlite-snapshot";
  if (!isSnapshot) {
    return { restorableHere: true, reason: "逐行备份包，任何部署都能恢复" };
  }
  if (isSqliteFileDatabase()) {
    return { restorableHere: true, reason: "SQLite 整库快照，当前是 SQLite 部署，可以恢复" };
  }
  return {
    restorableHere: false,
    reason: "SQLite 整库快照，当前是 PostgreSQL 部署，界面恢复会失败；改用逐行包或 pg_restore",
  };
}

function inspectFile(dir: string, name: string): Inspection | null {
  const fullPath = path.join(dir, name);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  const base: Inspection = {
    name,
    sizeBytes: stat.size,
    modifiedAt: new Date(stat.mtimeMs).toISOString(),
    packageType: "unknown",
    container: "",
    encrypted: false,
    householdName: "",
    backupScope: "",
    exportedAt: "",
    restorableHere: false,
    reason: "未能解析备份包内容",
  };

  if (stat.size === 0) {
    return { ...base, reason: "文件为空" };
  }
  if (stat.size > MAX_INSPECT_BYTES) {
    return { ...base, reason: `文件超过 ${MAX_INSPECT_BYTES / 1024 / 1024}MB，已跳过解析` };
  }

  let payload: Record<string, unknown> | null = null;
  try {
    const bytes = fs.readFileSync(fullPath);
    const decoded = decodeBackupPackage(bytes);
    payload = (decoded as Record<string, unknown> | null) ?? null;
  } catch (error) {
    return { ...base, reason: `解析失败：${error instanceof Error ? error.message : "未知错误"}` };
  }
  if (!payload) return base;

  const packageType = String(payload.packageType ?? "");
  const container = String(payload.container ?? "");
  const scope = (payload.scope as Record<string, unknown> | undefined) ?? {};

  return {
    ...base,
    packageType: packageType || "unknown",
    container,
    encrypted: packageType.startsWith("encrypted-"),
    householdName: String(scope.householdName ?? ""),
    backupScope: String(scope.backupScope ?? ""),
    exportedAt: String(payload.exportedAt ?? ""),
    ...describeRestorability(packageType, container),
  };
}

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json(
      { ok: false, code: "UNAUTHORIZED", error: "Sign in required." },
      { status: 401 },
    );
  }
  if (!isAdmin(user)) {
    return NextResponse.json(
      { ok: false, code: "ADMIN_REQUIRED", error: "Only administrators can inspect backups." },
      { status: 403 },
    );
  }

  const directory = defaultAutoBackupDir();
  let names: string[];
  try {
    names = fs.readdirSync(directory).filter((name) => BACKUP_FILE_RE.test(name));
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        code: "BACKUP_DIR_UNREADABLE",
        error: `读取备份目录失败：${error instanceof Error ? error.message : "未知错误"}`,
        directory,
      },
      { status: 500 },
    );
  }

  const files = names
    .map((name) => inspectFile(directory, name))
    .filter((item): item is Inspection => item !== null)
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));

  return NextResponse.json({
    ok: true,
    directory,
    engine: isSqliteFileDatabase() ? "sqlite" : "postgresql",
    totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
    restorableCount: files.filter((file) => file.restorableHere).length,
    files,
  });
}
