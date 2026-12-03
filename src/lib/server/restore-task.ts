/**
 * 恢复任务：一次恢复 = 一个后台任务 + 一个可轮询的进度。
 *
 * 这里放的是「恢复怎么跑」本身——解包、判断包类型、整库快照换文件 / 逐行导入、
 * 进度与最终状态。它原先长在 `/api/v1/settings/backup` 的 POST 里，但随着
 * 「备份包体检」页加上「从某个备份位置直接恢复」，同一套流程多了一个入口：
 * 浏览器上传（mode=restore）和直接从本地/远程备份目录取包（restore-entry）。
 * 两条路必须跑同一份代码，否则线上会出现「上传能恢复、目录里恢复不行」这种
 * 只差一行守卫的裂口——就像之前 PG 部署拿到 sqlite 快照那次。
 *
 * 路由层只负责鉴权、取字节、写临时文件，然后调 startRestoreTask()。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { INSTALLATION_ID_SETTING_KEY } from "@/lib/server/installation-id";
import { getSystemSetting, setSystemSetting } from "@/lib/server/system-setting";
import {
  decryptBackupBytes,
  decryptBackupPackage,
  ensureSqliteRestoreCompatibilitySchema,
  restoreHouseholdBackup,
  type RestoreHouseholdBackupProgress,
} from "@/lib/server/backup";
import { decodeBackupPackage } from "@/lib/server/backup-package";
import { resetDefaultFundQueryApiRepair } from "@/lib/fund/queryApiDefaults";
import {
  alignRestoredSnapshotHousehold,
  captureSnapshotLoginUser,
  isSqliteFileDatabase,
  reinstateSnapshotLoginUser,
  restoreSqliteSnapshotBuffer,
} from "@/lib/server/sqlite-snapshot";

const RESTORE_TASK_TTL_MS = 60 * 60 * 1000;

type RestoreTaskState = "queued" | "running" | "success" | "error";

export type RestoreFallbackAdmin = {
  name: string;
  role: string;
  isSystem: boolean;
  email?: string | null;
  passwordHash?: string | null;
} | null;

export type RestoreTask = {
  id: string;
  householdId: string;
  userId: string;
  status: RestoreTaskState;
  progress: RestoreHouseholdBackupProgress;
  summary?: {
    householdName: string;
    counts: { transactions: number };
  };
  error?: string;
  createdAt: number;
  updatedAt: number;
};

export type RestoreTaskView = {
  id: string;
  status: RestoreTaskState;
  progress: RestoreHouseholdBackupProgress;
  summary?: {
    householdName: string;
    counts: { transactions: number };
  };
  error?: string;
  createdAt: number;
  updatedAt: number;
};

/** 恢复的入口：浏览器上传的包，还是备份位置上的包。只影响进度文案。 */
export type RestoreOrigin = "upload" | "storage";

declare global {
  var __mmhRestoreTasks: Map<string, RestoreTask> | undefined;
  var __mmhActiveRestoreHouseholds: Set<string> | undefined;
}

const restoreTasks = (globalThis.__mmhRestoreTasks ??= new Map<string, RestoreTask>());
const activeRestoreHouseholds = (globalThis.__mmhActiveRestoreHouseholds ??= new Set<string>());

function restoreProgress(
  progress: RestoreHouseholdBackupProgress,
): RestoreHouseholdBackupProgress {
  return {
    stage: progress.stage,
    percent: Math.max(0, Math.min(100, Math.round(progress.percent))),
    label: progress.label,
    detail: progress.detail,
  };
}

function updateRestoreTask(task: RestoreTask, patch: Partial<Omit<RestoreTask, "id" | "createdAt">>) {
  Object.assign(task, patch, { updatedAt: Date.now() });
}

export function cleanupRestoreTasks() {
  const cutoff = Date.now() - RESTORE_TASK_TTL_MS;
  for (const [id, task] of restoreTasks) {
    if (task.updatedAt < cutoff && task.status !== "running" && task.status !== "queued") {
      restoreTasks.delete(id);
    }
  }
}

/**
 * 系统备份可能包含多本账簿，一次恢复会改写不止当前这一本，所以这里是全站互斥。
 * 第二个恢复请求直接拒绝，避免两个任务交替删写同一批表。
 */
export function isRestoreRunning() {
  return activeRestoreHouseholds.size > 0;
}

export function getRestoreTask(id: string) {
  return restoreTasks.get(id);
}

export function publicRestoreTask(task: RestoreTask): RestoreTaskView {
  return {
    id: task.id,
    status: task.status,
    progress: task.progress,
    summary: task.summary,
    error: task.error,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

export function restoreFailureMessage(error: unknown) {
  if (error instanceof SyntaxError) {
    return "The selected file is not a valid MMH backup. Choose a .mmh-backup or .mmhbackup file.";
  }
  return error instanceof Error ? error.message : "Restore failed.";
}

async function runRestoreTask(
  task: RestoreTask,
  uploadedFilePath: string,
  passphrase: string,
  fallbackAdmin: RestoreFallbackAdmin,
  origin: RestoreOrigin,
) {
  let uploadedBytes: Buffer | null = null;
  let rawPayload: unknown = null;
  let payload: unknown = null;
  let packagePassphrase = passphrase;

  try {
    updateRestoreTask(task, {
      status: "running",
      progress: restoreProgress({
        stage: "preparing",
        percent: 36,
        label: "Reading backup",
        detail:
          origin === "storage"
            ? "The package was read from the backup location; unpacking it"
            : "The backup file is uploaded; reading the package",
      }),
    });

    // 读取与解包都走 backup-package.ts：gzip 包按魔数识别，老的明文包照原样解析。
    uploadedBytes = await fs.promises.readFile(uploadedFilePath);
    rawPayload = decodeBackupPackage(uploadedBytes);
    uploadedBytes = null;

    const rawObject = rawPayload as Record<string, unknown> | null;
    const packageType = String(rawObject?.packageType ?? "");
    const scopeObject = (rawObject?.scope as Record<string, unknown> | undefined) ?? {};
    const scopeName = String(scopeObject.householdName ?? "current book");
    // 账簿备份（哪怕容器是整库快照）恢复后仍用本机的账号登录；系统还原才是整机克隆，
    // 用户与配置全部来自备份机。
    const replacesAccounts = scopeObject.backupScope !== "household";

    if (packageType === "encrypted-sqlite-backup" || packageType === "sqlite-backup") {
      // 整库快照的恢复方式是「替换磁盘上的 SQLite 文件」：restoreSqliteSnapshotBuffer()
      // 会对 sqliteDatabasePath() 做 path.dirname() + mkdirSync()。PostgreSQL 部署下
      // DATABASE_URL 是 postgresql:// 连接串而不是文件路径，于是它去
      // mkdir("postgresql:/user:pw@host:5432")，报 EACCES 或在应用目录下留下垃圾目录树 ——
      // 用户看到的是一句和备份毫无关系的错误。
      //
      // 导出侧（handleExport 的 `if (isSqliteFileDatabase() && snapshotCoversEverything)`）
      // 早就有这个守卫，恢复侧漏了。补上，并把「该怎么办」写进错误里。
      if (!isSqliteFileDatabase()) {
        throw new Error(
          "This backup is a whole-database SQLite snapshot and cannot be restored onto a PostgreSQL deployment. "
            + "Restore a per-household backup (.mmh-backup) instead, or load the snapshot into PostgreSQL with pg_restore.",
        );
      }

      updateRestoreTask(task, {
        progress: restoreProgress({
          stage: "preparing",
          percent: 44,
          label: "Preparing database backup",
          detail: "Validating and unpacking the database snapshot",
        }),
      });

      const bytes = await decryptBackupBytes(rawPayload, { passphrase: packagePassphrase });
      rawPayload = null;
      packagePassphrase = "";

      // The snapshot carries the exporter's installation id; keeping the local
      // one is what stops two deployments from being registered as one ledger
      // inventory after a restore onto different hardware.
      const localInstallationId = await getSystemSetting(INSTALLATION_ID_SETTING_KEY);

      // 账簿恢复：换文件会把本机用户整张表换成导出方的，先把当前登录用户留一份。
      const loginUser = replacesAccounts ? null : await captureSnapshotLoginUser(task.userId);

      const result = await restoreSqliteSnapshotBuffer(bytes, (progress) => {
        updateRestoreTask(task, { progress: restoreProgress(progress) });
      });

      // The snapshot carries the schema of the system that created it. An
      // older backup (for example from 0.1.31) lacks columns added by newer
      // releases, so backfill the live schema in-process right after the file
      // swap; otherwise the running app queries fail until the next restart.
      await ensureSqliteRestoreCompatibilitySchema();

      // 整包进来之后再处理归属：快照里的 householdId 属于导出方，同机恢复时相同
      // （零成本），跨机/跨账簿恢复时整表改写成本账簿的 id。
      updateRestoreTask(task, {
        progress: restoreProgress({
          stage: "restoring",
          percent: 92,
          label: "Attributing snapshot",
          detail: "Moving the snapshot's rows into the current ledger",
        }),
      });
      const alignment = await alignRestoredSnapshotHousehold(task.householdId);

      // 成员整个来自快照；本机登录用户补回去，会话与密码都不用重来。
      const loginUserState = loginUser
        ? await reinstateSnapshotLoginUser(loginUser, task.householdId)
        : null;

      if (localInstallationId) {
        await setSystemSetting(INSTALLATION_ID_SETTING_KEY, localInstallationId);
      }
      if (alignment.renamed) {
        console.info("恢复整库快照：账簿 id 已改写", {
          from: alignment.from,
          to: alignment.to,
          tables: alignment.tables,
        });
      }

      updateRestoreTask(task, {
        status: "success",
        summary: {
          householdName: scopeName,
          counts: { transactions: result.transactionCount },
        },
        progress: restoreProgress({
          stage: "done",
          percent: 100,
          label: "Restore complete",
          detail: loginUserState === "skipped"
            ? "Data has been restored; the local account could not be kept, sign in with an account from the backup"
            : replacesAccounts
              ? "Data and accounts have been restored from the backup machine; the page will refresh"
              : "Data and members have been restored; your local account still works. The page will refresh",
        }),
      });
      return;
    }

    updateRestoreTask(task, {
      progress: restoreProgress({
        stage: "preparing",
        percent: 42,
        label: "Preparing backup",
        detail: "Validating and unpacking the backup content",
      }),
    });

    payload = await decryptBackupPackage(rawPayload, { passphrase: packagePassphrase });
    rawPayload = null;
    packagePassphrase = "";

    const summary = await restoreHouseholdBackup(payload, {
      householdId: task.householdId,
      fallbackAdmin,
      onProgress: (progress) => {
        updateRestoreTask(task, { progress: restoreProgress(progress) });
      },
    });
    payload = null;
    // 备份是按行原样导出的（含 isActive），从升级前的备份恢复会把已下线的净值源写回
    // active；重置一次，下一次取净值时重新做默认源修复。
    resetDefaultFundQueryApiRepair();

    updateRestoreTask(task, {
      status: "success",
      summary,
      progress: restoreProgress({
        stage: "done",
        percent: 100,
        label: "Restore complete",
        detail: "Data has been restored; the page will refresh",
      }),
    });
  } catch (error) {
    console.error("Backup restore failed", error);
    const message = restoreFailureMessage(error);
    updateRestoreTask(task, {
      status: "error",
      error: message,
      progress: restoreProgress({
        stage: "done",
        percent: task.progress.percent,
        label: "Restore failed",
        detail: message,
      }),
    });
  } finally {
    uploadedBytes = null;
    rawPayload = null;
    payload = null;
    packagePassphrase = "";
    await fs.promises.unlink(uploadedFilePath).catch(() => undefined);
    activeRestoreHouseholds.delete(task.householdId);
  }
}

/**
 * 创建一个后台恢复任务并立刻返回可轮询的视图。
 *
 * 调用方必须先把要恢复的包落到 `filePath`（上传流 / 从备份位置读出的字节），
 * 并且已经做过鉴权与敏感操作校验——这里不碰 cookie，也不查用户。
 */
export function startRestoreTask(input: {
  householdId: string;
  userId: string;
  packagePath: string;
  passphrase: string;
  fallbackAdmin: RestoreFallbackAdmin;
  origin: RestoreOrigin;
}): RestoreTaskView {
  const task: RestoreTask = {
    id: crypto.randomUUID(),
    householdId: input.householdId,
    userId: input.userId,
    status: "queued",
    progress: restoreProgress({
      stage: "preparing",
      percent: 35,
      label: "Waiting to restore",
      detail:
        input.origin === "storage"
          ? "The package was read from the backup location; the restore task is queued"
          : "The backup file is uploaded; the restore task is queued",
    }),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  restoreTasks.set(task.id, task);
  activeRestoreHouseholds.add(input.householdId);
  void runRestoreTask(
    task,
    input.packagePath,
    input.passphrase.trim(),
    input.fallbackAdmin,
    input.origin,
  );
  return publicRestoreTask(task);
}

export function restoreUploadTempDir() {
  const dataDir = process.env.MMH_DATA_DIR || path.join(process.cwd(), "data");
  return path.join(dataDir, "tmp");
}

async function reserveTempPath(suffix: string) {
  const tempDir = restoreUploadTempDir();
  await fs.promises.mkdir(tempDir, { recursive: true });
  return path.join(tempDir, `restore-${suffix}-${crypto.randomUUID()}.mmhbackup`);
}

/** 浏览器上传的包：流式落盘，不把整个文件读进内存。 */
export async function writeRestoreUploadToTemp(file: File) {
  const tempPath = await reserveTempPath("upload");
  try {
    await pipeline(
      Readable.fromWeb(file.stream() as Parameters<typeof Readable.fromWeb>[0]),
      fs.createWriteStream(tempPath),
    );
  } catch (error) {
    await fs.promises.unlink(tempPath).catch(() => undefined);
    throw error;
  }
  return tempPath;
}

/** 从备份位置读出的包：字节已经在内存里（体检/导出同款读取路径），直接落盘。 */
export async function writeRestoreBytesToTemp(bytes: Buffer) {
  const tempPath = await reserveTempPath("storage");
  try {
    await fs.promises.writeFile(tempPath, bytes);
  } catch (error) {
    await fs.promises.unlink(tempPath).catch(() => undefined);
    throw error;
  }
  return tempPath;
}
