/**
 * 单个备份包的定位：把「界面上那张卡片 + 那一行的文件名」还原成存储目标和文件名。
 *
 * 体检页拿到的只是一个名字，导出 / 删除 / 恢复都要据此真正去读或删。这条链路上
 * 有两个必须守住的东西：
 *   1. 名字只能是**裸文件名**——带路径、带 `..`、带反斜杠的一律拒绝，否则本地目录
 *      目标上就能被拿去读 / 删任意文件；
 *   2. 目标必须由 `resolveBackupSource()` 解析，不能接受客户端传来的路径。体检扫的是
 *      哪本目录，这里就必须是哪本目录。
 */
import {
  BACKUP_FILE_RE,
  resolveBackupSource,
  type BackupSourceKind,
} from "@/lib/server/backup-inspect";
import type { BackupDestination, BackupTarget } from "@/lib/server/backup-target";

export type BackupEntryRef = {
  target: BackupTarget;
  destination: BackupDestination;
  name: string;
};

export type BackupEntryFailure = {
  ok: false;
  code: string;
  error: string;
  status: number;
};

export type BackupEntryResolution = ({ ok: true } & BackupEntryRef) | BackupEntryFailure;

function fail(code: string, error: string, status: number): BackupEntryFailure {
  return { ok: false, code, error, status };
}

/** 裸文件名：没有路径分隔符，也不是 `.` / `..` / 纯空白。 */
export function isPlainBackupFileName(name: string) {
  if (!name || !name.trim() || name.includes("\0")) return false;
  if (name.includes("/") || name.includes("\\")) return false;
  return name !== "." && name !== "..";
}

export async function resolveBackupEntry(
  source: unknown,
  name: unknown,
): Promise<BackupEntryResolution> {
  const kind = String(source ?? "");
  if (kind !== "local" && kind !== "remote") {
    return fail("INVALID_SOURCE", "备份位置参数无效。", 400);
  }
  const fileName = String(name ?? "").trim();
  if (!isPlainBackupFileName(fileName)) {
    return fail("INVALID_FILE_NAME", "备份文件名无效。", 400);
  }
  if (!BACKUP_FILE_RE.test(fileName)) {
    return fail("INVALID_FILE_TYPE", "只能操作 .mmh-backup / .mmhbackup 备份包。", 400);
  }

  const resolved = await resolveBackupSource(kind as BackupSourceKind);
  if (!resolved.ok) {
    return fail(resolved.code, resolved.error, 400);
  }
  return { ok: true, target: resolved.target, destination: resolved.destination, name: fileName };
}
