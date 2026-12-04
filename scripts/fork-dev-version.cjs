#!/usr/bin/env node

/**
 * fork dev 版本号维护：<上游版本>-dev.<N>
 *
 * 为什么不用 `-fork.<sha>` 或 `0.1.93+sha`：
 *   - 语义上要说清「这是哪个上游版本 + 我们又叠了第几版」，sha 表达不了迭代次数；
 *   - semver 预发布段（`-dev.1`）能被 npm / Docker tag / 应用内版本比较正确识别，
 *     且天然排在正式版 `0.1.93` 之前，不会被误判成「比上游新」；
 *   - 上游升到 0.1.94 时，N 归零重来（0.1.94-dev.1），版本线永远跟着上游走。
 *
 * 用法：
 *   node scripts/fork-dev-version.cjs                 # 干跑：只打印下一个版本号
 *   node scripts/fork-dev-version.cjs --write         # 写进 package.json + package-lock.json
 *   node scripts/fork-dev-version.cjs --base 0.1.94 --write   # 合并新上游后重置为 0.1.94-dev.1
 *   node scripts/fork-dev-version.cjs --set 0.1.93-dev.7 --write  # 显式指定
 *
 * 只改版本号，不动 mmhReleaseNotes / mmhFnosManifestChangelog —— 那两段是给
 * 上游正式发布链路用的文案，fork dev 线不产 FPK/SPK，改了只会让下次合并更痛。
 */

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { write: false, base: "", set: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--write") options.write = true;
    else if (arg === "--base") options.base = argv[++index] ?? "";
    else if (arg === "--set") options.set = argv[++index] ?? "";
    else if (arg === "--help" || arg === "-h") {
      console.log("用法: node scripts/fork-dev-version.cjs [--write] [--base X.Y.Z] [--set X.Y.Z-dev.N]");
      process.exit(0);
    } else fail(`未知参数：${arg}`);
  }
  return options;
}

/** `0.1.93-dev.4` -> { base: "0.1.93", dev: 4, prerelease: true } */
function parseVersion(version) {
  const match = /^(\d+\.\d+\.\d+)(?:-dev\.(\d+))?$/.exec(String(version || "").trim());
  if (!match) return null;
  return { base: match[1], dev: match[2] === undefined ? 0 : Number(match[2]), prerelease: match[2] !== undefined };
}

function nextVersion(current, options) {
  if (options.set) {
    const parsed = parseVersion(options.set);
    if (!parsed || !parsed.prerelease) fail(`--set 必须是 <X.Y.Z>-dev.<N> 形式，收到：${options.set}`);
    return options.set;
  }

  const parsed = parseVersion(current);
  if (!parsed) fail(`当前 package.json version 无法解析：${current}（期望 0.1.93 或 0.1.93-dev.N）`);

  // --base：合并新上游后重置迭代序号。基版本没变时允许，变了才归 1。
  if (options.base) {
    const base = parseVersion(options.base);
    if (!base || base.prerelease) fail(`--base 必须是 <X.Y.Z> 形式，收到：${options.base}`);
    return `${options.base}-dev.1`;
  }

  return `${parsed.base}-dev.${parsed.dev + 1}`;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
}

function writeVersion(version) {
  const pkgPath = path.join(root, "package.json");
  const pkg = readJson("package.json");
  const previous = pkg.version;
  pkg.version = version;

  // 保留 2 空格缩进与结尾换行：package.json 是被 diff 反复读的文件，
  // 整体重排会让每次版本变更都变成一条几百行的假改动。
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  const lockPath = path.join(root, "package-lock.json");
  const lock = readJson("package-lock.json");
  lock.version = version;
  if (lock.packages && lock.packages[""]) lock.packages[""].version = version;
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);

  // 写回后立刻回读：package-lock 是 480 KB 的机器生成文件，
  // 任何一次「解析 → 序列化」都可能悄悄改掉别处的格式，回读能当场发现。
  const verify = readJson("package-lock.json");
  if (verify.version !== version || verify.packages?.[""]?.version !== version) {
    fail("package-lock.json 回读校验失败：version 没写进去");
  }

  return previous;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const current = readJson("package.json").version;
  const target = nextVersion(current, options);

  if (!options.write) {
    console.log(`${current} → ${target}（干跑；加 --write 落盘）`);
    return;
  }

  const previous = writeVersion(target);
  console.log(`✓ ${previous} → ${target}`);
  console.log("  已同步 package.json 与 package-lock.json");
  console.log(`  镜像 tag / 应用内版本将显示 ${target}`);
}

main();
