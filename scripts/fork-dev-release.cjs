#!/usr/bin/env node

/**
 * fork dev 版发布：一条命令 = 一个 tag + 一个 GitHub Release（prerelease）。
 *
 * 用法：
 *   GITHUB_TOKEN=ghp_xxx node scripts/fork-dev-release.cjs --slug expense-breakdown
 *   GITHUB_TOKEN=ghp_xxx node scripts/fork-dev-release.cjs --slug expense-breakdown --apply
 *
 * 约定（2026-12-02 定）：
 *   - 一个改动 = 一个 commit = 一条 release，不合并发布；
 *   - tag 形如 dev-<YYYYMMDD>-<slug>，slug 用英文短横线小写，描述这次改动；
 *   - Release 标记 prerelease，正文自动带上提交、镜像 tag、CI run、文件清单；
 *   - 默认干跑只打印，加 --apply 才真正建 tag 与 Release。
 *
 * 前置：提交必须已经 push 到 origin/dev —— CI 只在 push 时构建，
 * 没推上去的提交不可能有镜像，release 里那句镜像地址就成了假的。
 */

const { execFileSync } = require("node:child_process");

const GIT_TIMEOUT = 60_000;

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", timeout: GIT_TIMEOUT }).trim();
}

function parseArgs(argv) {
  const options = { slug: "", sha: "", apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") options.apply = true;
    else if (arg === "--slug") options.slug = argv[++index] ?? "";
    else if (arg === "--sha") options.sha = argv[++index] ?? "";
    else if (arg === "--help" || arg === "-h") {
      console.log("用法: node scripts/fork-dev-release.cjs --slug <kebab-slug> [--sha <sha>] [--apply]");
      process.exit(0);
    } else fail(`未知参数：${arg}`);
  }
  return options;
}

function repoFromRemote() {
  const url = git("remote", "get-url", "origin");
  const match = /github\.com[:/]([^/]+)\/([^/.]+)(?:\.git)?$/.exec(url);
  if (!match) fail(`无法从 origin 解析 GitHub 仓库：${url}`);
  return { owner: match[1], repo: match[2] };
}

function todayStamp(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

async function github(pathname, token, init) {
  const response = await fetch(`https://api.github.com${pathname}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) fail(`GitHub API ${response.status} ${pathname}\n${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : null;
}

function readNumstat(sha) {
  return git("show", "--numstat", "--format=", sha)
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [added, removed, file] = line.split("\t");
      return { file, added, removed };
    });
}

function readReleaseBody(sha, context) {
  const { date, short, version, run, imagePrefix } = context;
  const numstat = readNumstat(sha);
  const added = numstat.reduce((sum, item) => sum + (Number(item.added) || 0), 0);
  const removed = numstat.reduce((sum, item) => sum + (Number(item.removed) || 0), 0);
  const subject = git("log", "-1", "--format=%s", sha);
  const body = git("log", "-1", "--format=%b", sha);

  // 镜像 tag 就是 package.json 的版本（0.1.93-dev.1，见 scripts/fork-dev-version.cjs）。
  // build-image.yml 同时会推 sha-<short>，提交维度仍可追溯。
  const imageTag = version;
  const imageLine = run ? `\`${imagePrefix}:${imageTag}\`` : "未构建（该提交未触发 CI）";
  const ciLine = run
    ? `[run #${run.id}](${run.html_url}) ${run.conclusion ?? run.status}`
    : "未触发构建";

  const fileTable = numstat
    .map((item) => `| \`${item.file}\` | +${item.added} | -${item.removed} |`)
    .join("\n");

  return {
    subject,
    text: `dev 构建 · 提交 [\`${short}\`](https://github.com/${context.owner}/${context.repo}/commit/${sha}) · ${date}

| 项 | 值 |
|---|---|
| 镜像 | ${imageLine} |
| CI | ${ciLine} |
| 改动 | ${numstat.length} 个文件，+${added} / -${removed} |

## 具体改动

${body || "(无详细正文)"}

## 涉及文件

| 文件 | 新增 | 删除 |
|---|---|---|
${fileTable}
`,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.slug) fail("必须指定 --slug（英文小写短横线，例如 expense-breakdown）");
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(options.slug)) {
    fail(`slug 只能用小写字母/数字/短横线：${options.slug}`);
  }

  const token = process.env.GITHUB_TOKEN?.trim();
  if (!token) fail("缺少 GITHUB_TOKEN 环境变量");

  const { owner, repo } = repoFromRemote();
  const sha = options.sha ? git("rev-parse", options.sha) : git("rev-parse", "HEAD");
  const short = sha.slice(0, 7);

  // 没推上去的提交不会有 CI 构建，release 里就不能写镜像地址。
  const remoteHead = git("rev-parse", `origin/dev`).trim();
  const isPushed = git("branch", "-r", "--contains", sha).includes("origin/dev");
  if (!isPushed && !options.sha) {
    fail(`当前 HEAD ${short} 还没推到 origin/dev（origin/dev 指向 ${remoteHead.slice(0, 7)}），先 push 再发版`);
  }

  const date = git("log", "-1", "--format=%ad", "--date=short", sha);
  const version = JSON.parse(git("show", `${sha}:package.json`)).version;
  const stamp = todayStamp(new Date(date));
  const tag = `dev-${stamp}-${options.slug}`;

  const runs = await github(
    `/repos/${owner}/${repo}/actions/runs?branch=dev&per_page=100`,
    token,
  );
  const run = (runs.workflow_runs ?? []).find((item) => item.head_sha === sha) ?? null;

  const { subject, text } = readReleaseBody(sha, {
    date,
    short,
    version,
    run,
    imagePrefix: `ghcr.io/${owner.toLowerCase()}/mmh`,
    owner,
    repo,
  });

  const existing = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/ref/tags/${tag}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (existing.ok) fail(`tag ${tag} 已存在，换个 --slug 或先删掉旧 release`);

  console.log(`仓库    ${owner}/${repo}`);
  console.log(`提交    ${short}  ${date}`);
  console.log(`tag     ${tag}`);
  console.log("─────────────");
  console.log(text);

  if (!options.apply) {
    console.log("（干跑：加 --apply 才会真正创建 tag 与 Release）");
    return;
  }

  const release = await github(`/repos/${owner}/${repo}/releases`, token, {
    method: "POST",
    body: JSON.stringify({
      tag_name: tag,
      target_commitish: sha,
      name: `dev · ${subject}`,
      body: text,
      prerelease: true,
      draft: false,
    }),
  });
  console.log(`✓ 已创建 ${release.html_url}`);
}

main().catch((error) => fail(error?.stack ?? String(error)));
