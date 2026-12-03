/**
 * [FORK] 备份包体检 · 扫描与解析
 *
 * 从 API 路由里抽出来，是因为「体检」需要扫的不止一个地方：
 *   - 本地自动备份目录（当前生效的本地路径，或远程模式下的历史遗留目录）
 *   - 自动备份配置指向的远程目标（WebDAV / FTP / SMB / S3 兼容对象存储）
 *
 * 两条路都走同一个 `BackupTarget` 抽象：`list()` 列文件、`read()` 取字节，
 * 解析逻辑只有一份，所以本地包和远程包得出的结论一定是同一套口径。
 *
 * 只读：不写文件、不改配置、不触发任何备份或恢复。
 */
import { loadAutoBackupConfig } from "@/lib/server/auto-backup";
import { decodeBackupPackage } from "@/lib/server/backup-package";
import {
  BackupFileTooLargeError,
  DEFAULT_REMOTE_BACKUP_SETTINGS,
  createBackupTarget,
  defaultAutoBackupDir,
  type BackupDestination,
  type BackupFileInfo,
  type BackupTarget,
} from "@/lib/server/backup-target";
import { isSqliteFileDatabase } from "@/lib/server/sqlite-snapshot";

/** 超过这个大小的包只报文件信息。解析要整包进内存，几百 MB 的包会拖垮进程。 */
export const MAX_INSPECT_BYTES = 64 * 1024 * 1024;
export const BACKUP_FILE_RE = /\.(mmh-backup|mmhbackup)$/i;

export type BackupInspection = {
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
  /** 只有 read() 拿到完整字节并解析成功时才是 true。 */
  parsed: boolean;
  reason: string;
};

export type BackupInspectionSource = {
  kind: "local" | "remote";
  /** 远程来源的具体协议；本地固定 "local"。 */
  destination: BackupDestination;
  location: string;
  ok: boolean;
  error: string | null;
  files: BackupInspection[];
  totalBytes: number;
  restorableCount: number;
  /** 超过解析上限、读失败或解析不出内容的包数（只统计了元信息）。 */
  unparsedCount: number;
};

export type BackupInspectResult = {
  engine: "sqlite" | "postgresql";
  scope: BackupInspectScope;
  sources: BackupInspectionSource[];
};

export type BackupInspectScope = "all" | "local" | "remote";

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

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "未知错误";
}

/**
 * 远程目标一次体检的读取上限。
 *
 * 保留策略可能留着 30 个包，每个几十 MB——点一次「体检」就把整桶拉下来，
 * 既慢又费流量，S3 还要按请求计费。所以远程只深解析最近 10 个、且总读取
 * 不超过 192MB，剩下的照常列出来（名字/大小/时间），标注「只列了文件信息」。
 * 本地不设限：磁盘上的文件本来就在那儿，没有传输成本。
 */
const REMOTE_DEEP_LIMIT = 10;
const REMOTE_BYTE_BUDGET = 192 * 1024 * 1024;

function shallowEntry(
  entry: { name: string; mtimeMs: number; sizeBytes?: number },
  reason: string,
): BackupInspection {
  return {
    name: entry.name,
    sizeBytes: entry.sizeBytes ?? 0,
    modifiedAt: entry.mtimeMs > 0 ? new Date(entry.mtimeMs).toISOString() : "",
    packageType: "unknown",
    container: "",
    encrypted: false,
    householdName: "",
    backupScope: "",
    exportedAt: "",
    restorableHere: false,
    parsed: false,
    reason,
  };
}

/**
 * 解析单个包。读不到内容不抛错——体检的价值恰恰在于「哪些包有问题」，
 * 一个坏包不该让整页变红。
 */
async function inspectEntry(
  target: BackupTarget,
  entry: { name: string; mtimeMs: number; sizeBytes?: number },
): Promise<BackupInspection> {
  const base: BackupInspection = {
    name: entry.name,
    sizeBytes: 0,
    modifiedAt: entry.mtimeMs > 0 ? new Date(entry.mtimeMs).toISOString() : "",
    packageType: "unknown",
    container: "",
    encrypted: false,
    householdName: "",
    backupScope: "",
    exportedAt: "",
    restorableHere: false,
    parsed: false,
    reason: "未能解析备份包内容",
  };

  let bytes: Buffer;
  try {
    bytes = await target.read(entry.name, MAX_INSPECT_BYTES);
  } catch (error) {
    if (error instanceof BackupFileTooLargeError) {
      return {
        ...base,
        sizeBytes: error.sizeBytes ?? 0,
        reason: `文件超过 ${MAX_INSPECT_BYTES / 1024 / 1024}MB，已跳过解析`,
      };
    }
    return { ...base, reason: `读取失败：${errorMessage(error)}` };
  }

  // 大小口径统一：优先用 list 拿到的大小，读出来的字节数只作兜底。
  // 这样「解析过的包」和「只列了信息的包」在 totalBytes 里是同一把尺子。
  const sizeBytes = entry.sizeBytes ?? bytes.length;
  if (bytes.length === 0) return { ...base, reason: "文件为空" };

  let payload: Record<string, unknown> | null = null;
  try {
    payload = (decodeBackupPackage(bytes) as Record<string, unknown> | null) ?? null;
  } catch (error) {
    return { ...base, sizeBytes, reason: `解析失败：${errorMessage(error)}` };
  }
  if (!payload) return { ...base, sizeBytes };

  const packageType = String(payload.packageType ?? "");
  const container = String(payload.container ?? "");
  const scope = (payload.scope as Record<string, unknown> | undefined) ?? {};

  return {
    ...base,
    sizeBytes,
    packageType: packageType || "unknown",
    container,
    encrypted: packageType.startsWith("encrypted-"),
    householdName: String(scope.householdName ?? ""),
    backupScope: String(scope.backupScope ?? ""),
    exportedAt: String(payload.exportedAt ?? ""),
    parsed: Boolean(packageType),
    ...describeRestorability(packageType, container),
  };
}

/**
 * 扫一个目标。连接/列目录失败会变成 ok:false 的来源，不抛给调用方。
 *
 * 导出只为验证脚本（scripts/verify-backup-inspect-budget.ts）能拿假目标
 * 直接喂进来——远程预算那套逻辑没有真实服务就没法跑端到端。
 */
export async function inspectTarget(
  target: BackupTarget,
  kind: "local" | "remote",
  destination: BackupDestination,
): Promise<BackupInspectionSource> {
  const base: BackupInspectionSource = {
    kind,
    destination,
    location: target.location,
    ok: false,
    error: null,
    files: [],
    totalBytes: 0,
    restorableCount: 0,
    unparsedCount: 0,
  };

  let entries: BackupFileInfo[];
  try {
    const listed = await target.list();
    entries = listed.filter((item) => BACKUP_FILE_RE.test(item.name));
  } catch (error) {
    // 本地目录不存在是常见状态（从没跑过本地备份 / 用了远程目标），
    // 直接把 ENOENT 抛给用户看不懂，这里给一句人话。
    // 注意：不能用 error.code 判断 —— target 层的 guarded() 会把 errno 重写成
    // BACKUP_PATH_NOT_WRITABLE，原始 ENOENT 只留在 message 里。
    const raw = errorMessage(error);
    const message = /ENOENT/.test(raw)
      ? `目录不存在（还没有跑过写往这里的备份）：${base.location}`
      : `读取备份位置失败：${raw}`;
    return { ...base, error: message };
  }

  // 逐个读，不并发打满：远程目标是同一个连接/同一个限速策略，
  // 十个包同时拉只会互相拖慢，还会把内存顶上去。
  // 顺序按 mtime 从新到旧——远程只深解析前 N 个，这个顺序决定谁被真正解析。
  const files: BackupInspection[] = [];
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let budget = kind === "remote" ? REMOTE_BYTE_BUDGET : Number.POSITIVE_INFINITY;
  let deepCount = 0;
  for (const entry of entries) {
    if (kind === "remote") {
      if (deepCount >= REMOTE_DEEP_LIMIT) {
        files.push(
          shallowEntry(entry, `只列了文件信息（每次体检最多解析最近 ${REMOTE_DEEP_LIMIT} 个包）`),
        );
        continue;
      }
      if ((entry.sizeBytes ?? 0) > budget) {
        files.push(shallowEntry(entry, "只列了文件信息（本次体检的远程读取预算已用完）"));
        continue;
      }
    }
    const inspected = await inspectEntry(target, entry);
    if (kind === "remote") {
      budget -= inspected.sizeBytes;
      deepCount += 1;
    }
    files.push(inspected);
  }
  files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));

  return {
    ...base,
    ok: true,
    files,
    totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
    restorableCount: files.filter((file) => file.restorableHere).length,
    unparsedCount: files.filter((file) => !file.parsed).length,
  };
}

/** 体检 / 导出 / 删除 / 恢复共用的来源标识：跟界面上那两张卡片一一对应。 */
export type BackupSourceKind = "local" | "remote";

export type BackupSourceResolution =
  | { ok: true; target: BackupTarget; destination: BackupDestination }
  | { ok: false; code: "NO_REMOTE_TARGET"; error: string };

/**
 * `source` → 真正的存储目标。
 *
 * 这里必须是**唯一**的路径解析处：体检扫出来的文件名，稍后要能拿回来做
 * 导出 / 删除 / 恢复。如果体检用默认目录、恢复用配置目录，用户就会对着
 * 一个刚看到的包点恢复，然后收到「文件不存在」。
 */
export async function resolveBackupSource(kind: BackupSourceKind): Promise<BackupSourceResolution> {
  const config = await loadAutoBackupConfig();
  if (kind === "local") {
    // 配置指向本地时，本地来源就是配置里的路径（可能是自定义目录）；
    // 配置指向远程时，本地来源退回默认目录，用来显示早期遗留的包。
    const localPath = config.destination === "local" ? config.path : "";
    return {
      ok: true,
      destination: "local",
      target: createBackupTarget({
        destination: "local",
        path: localPath || defaultAutoBackupDir(),
        remote: DEFAULT_REMOTE_BACKUP_SETTINGS,
      }),
    };
  }
  if (config.destination === "local") {
    return {
      ok: false,
      code: "NO_REMOTE_TARGET",
      error: "自动备份目标设成了本地目录，没有远程位置可操作。",
    };
  }
  return {
    ok: true,
    destination: config.destination,
    target: createBackupTarget({
      destination: config.destination,
      path: config.path,
      remote: config.remote,
    }),
  };
}

/**
 * 扫描范围：
 *   - `all`（默认）：本地 + 当前配置的远程目标
 *   - `local` / `remote`：只扫一边
 *
 * 配置是本地目标时，不会凭空多出一个「远程来源」——没有配置就没有可扫的东西，
 * 直接返回空数组比返回一个报错卡片更诚实。
 */
export async function inspectBackupSources(
  scope: BackupInspectScope = "all",
): Promise<BackupInspectResult> {
  const engine = isSqliteFileDatabase() ? "sqlite" : "postgresql";

  const wantsLocal = scope === "all" || scope === "local";
  const wantsRemote = scope === "all" || scope === "remote";

  const sources: BackupInspectionSource[] = [];
  if (wantsLocal) {
    const resolved = await resolveBackupSource("local");
    if (resolved.ok) {
      sources.push(await inspectTarget(resolved.target, "local", "local"));
    }
  }
  if (wantsRemote) {
    const resolved = await resolveBackupSource("remote");
    if (resolved.ok) {
      sources.push(await inspectTarget(resolved.target, "remote", resolved.destination));
    }
  }

  return { engine, scope, sources };
}
