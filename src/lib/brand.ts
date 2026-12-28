/**
 * 品牌显示名（2026-12-27 改名：MMH → ONE记账）。
 *
 * 只放**展示文案**。包名 `mmh`、`mmhAppIdentity.id`、`mmh_*` cookie、prisma schema、
 * API 路径、Docker 项目名、GHCR 镜像名这些**标识**一律不动——改了会丢用户 session、
 * 断数据库连接、和上游 fork 同步冲突。
 *
 * 想再改品牌名，只动这里。
 */
export const BRAND_NAME = "ONE记账";

/** 副标题（顶栏 / 登录页的小字）。 */
export const BRAND_TAGLINE = "Family Finance";
