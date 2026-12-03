/**
 * 「导出 / 删除 / 恢复」的入口校验：客户端传上来的只能是**裸文件名**。
 *
 * 体检页拿到的是备份位置里的一份文件清单，动作按钮会把 `{ source, name }` 交回服务端。
 * 这条链路最怕的是名字被拿来做路径：本地目录目标上 `../../.env` 就是读任意文件，
 * 远程目标上 `../` 也可能撞到别的对象。所以校验必须在读/删之前完成，且与
 * 「不存在的目标」无关——这个脚本只测前一道门，不需要数据库或存储。
 *
 * 覆盖：
 *   1. source 只能是 local / remote；
 *   2. 名字含 `/`、`\`、`..`、NUL 一律拒绝；
 *   3. 扩展名不是 .mmh-backup / .mmhbackup 一律拒绝；
 *   4. 合法裸名不会被这些规则误伤（`isPlainBackupFileName` 直接验）。
 *
 * 用法：`npm run check:backup-entry`（已接入 npm run check:backup）。
 */
import assert from "node:assert/strict";

async function main() {
  // 校验逻辑本身不碰数据库，但 import 链会经 auto-backup 摸到 Prisma client 的
  // 模块初始化，没 DATABASE_URL 就直接抛。占位值能初始化即可，不会发出 SQL。
  process.env.DATABASE_URL ||= "postgresql://mmh:mmh@127.0.0.1:5432/mmh_check";
  const { isPlainBackupFileName, resolveBackupEntry } = await import("@/lib/server/backup-entry");

  const badSources = ["", "both", "LOCAL", "remote ", ".."];
  for (const source of badSources) {
    const result = await resolveBackupEntry(source, "mmh-backup-x.mmh-backup");
    assert.equal(result.ok, false, `source=${JSON.stringify(source)} 必须被拒绝`);
    if (!result.ok) assert.equal(result.code, "INVALID_SOURCE");
  }

  const badNames = [
    "",
    "   ",
    "../secrets.mmh-backup",
    "..",
    ".",
    "./a.mmh-backup",
    "sub/a.mmh-backup",
    "sub\\a.mmh-backup",
    "/etc/passwd.mmh-backup",
    "a\u0000.mmh-backup",
  ];
  for (const name of badNames) {
    assert.equal(isPlainBackupFileName(name), false, `${JSON.stringify(name)} 不是裸文件名`);
    const result = await resolveBackupEntry("local", name);
    assert.equal(result.ok, false, `${JSON.stringify(name)} 必须被拒绝`);
    if (!result.ok) assert.equal(result.code, "INVALID_FILE_NAME");
  }

  const wrongExtension = ["notes.txt", "mmh-backup-x.zip", "x.mmh-backup.exe"];
  for (const name of wrongExtension) {
    const result = await resolveBackupEntry("remote", name);
    assert.equal(result.ok, false, `${name} 不是备份包，必须被拒绝`);
    if (!result.ok) assert.equal(result.code, "INVALID_FILE_TYPE");
  }

  // 合法的裸名要过第一道门（后续会因「当前没配远程目标」之类失败，那是另一回事）。
  for (const name of ["mmh-backup-2026-01-01.mmh-backup", "备份 2026.01.01.mmhbackup"]) {
    assert.equal(isPlainBackupFileName(name), true, `${name} 应当被认作裸文件名`);
  }

  console.log("[backup-entry] OK：source / 文件名 / 扩展名三道门都挡住了穿越与误操作");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
