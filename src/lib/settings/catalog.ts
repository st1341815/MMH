import rawCatalog from "../../../shared/settings/catalog.json";
import { isFeatureToggleKey, type FeatureToggleState } from "../feature-toggles-shared";
import { matchesPinyinInitials } from "../pinyin-initials";

export type SettingsSurface = "web" | "android";

export type SettingsCatalogItem = {
  id: string;
  label: string;
  description: string;
  icon: string;
  surfaces: SettingsSurface[];
  webHref?: string;
  androidRoute?: string;
  preferenceKeys?: string[];
  apiRefs?: string[];
};

type SettingsCatalogGroup = {
  id: string;
  label: string;
  description: string;
  items: SettingsCatalogItem[];
};

export type SettingsCatalog = {
  schemaVersion: number;
  id: string;
  title: string;
  description: string;
  groups: SettingsCatalogGroup[];
};

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

const settingsCatalog = rawCatalog as SettingsCatalog;

// Settings catalog entries hidden by default: they do not appear on the
// settings home or the sidebar nav unless explicitly revealed, while their
// direct URLs remain accessible. Remove an id from this set to restore the
// entry unconditionally.
//
// [FORK] 「支持与反馈」组（意见建议 / 赞助支持）已整组从 catalog.json 删除，
// 这里目前没有需要默认隐藏的条目；机制保留，留给后续要「条件才显示」的入口。
const HIDDEN_SETTINGS_ITEM_IDS = new Set<string>();

function isItemHidden(itemId: string, revealedIds: Set<string>): boolean {
  return HIDDEN_SETTINGS_ITEM_IDS.has(itemId) && !revealedIds.has(itemId);
}

/**
 * Build the settings catalog for a surface, optionally revealing currently
 * hidden items by their id. The reveal list is decided by the caller
 * (typically a server-side visibility check), keeping this module free of
 * database access.
 */
export function getSettingsCatalogForSurface(surface: SettingsSurface, revealHiddenIds?: string[]): SettingsCatalog {
  const revealed = new Set(revealHiddenIds ?? []);
  return {
    ...settingsCatalog,
    groups: settingsCatalog.groups
      .map((group) => ({
        ...group,
        items: group.items.filter(
          (item) => !isItemHidden(item.id, revealed) && item.surfaces.includes(surface),
        ),
      }))
      .filter((group) => group.items.length > 0),
  };
}

export function getSettingsItemsForSurface(surface: SettingsSurface, revealHiddenIds?: string[]) {
  return getSettingsCatalogForSurface(surface, revealHiddenIds).groups.flatMap((group) => group.items);
}

/**
 * 去掉「功能开关已关闭」的设置目录条目（2026-12-27 二次改）。
 *
 * 这四条的 catalog id 与功能开关 key 同名（ai / mcp / fund-api / stock-api），
 * 关掉后整个条目不再出现在设置首页、设置左侧导航与齿轮下拉里——用户要求
 * 「页面也进行隐藏，不再显示关联页面和按钮」。
 *
 * 开关本身不在这里：它在「设置 → 个性化设置 → 功能开关」分组里，永远列着。
 */
export function omitDisabledFeatureItems<T extends { id: string }>(
  items: T[],
  toggles: FeatureToggleState,
): T[] {
  return items.filter((item) => !(isFeatureToggleKey(item.id) && !toggles[item.id]));
}

/** 分组版：逐组过滤条目，空组一并丢掉。 */
export function omitDisabledFeatureGroups<G extends { items: Array<{ id: string }> }>(
  groups: G[],
  toggles: FeatureToggleState,
): G[] {
  return groups
    .map((group) => ({ ...group, items: omitDisabledFeatureItems(group.items, toggles) }))
    .filter((group) => group.items.length > 0);
}

/**
 * 匹配一个设置条目和自由文本查询。 Only the entry name is
 * matched: descriptions and group headings are deliberately ignored, so a
 * word like "优先级" that only appears in a description finds nothing.
 * Multiple whitespace-separated tokens must all appear in the label (AND
 * semantics); each token may also match through its pinyin initials
 * ("sjk" → 数据库). Empty queries match everything.
 */
export function matchesSettingsSearch(query: string, ...fields: (string | undefined)[]): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = fields.filter((field): field is string => Boolean(field)).map((field) => field.toLowerCase());
  return tokens.every(
    (token) =>
      haystack.some((field) => field.includes(token)) ||
      fields.some((field) => (field ? matchesPinyinInitials(field, token) : false)),
  );
}

/**
 * Strip items that are hidden and not explicitly revealed, keeping every
 * surface. Used by API paths that return the whole catalog without a surface
 * filter, so a hidden entry can never leak to a client through them.
 */
export function getSettingsCatalogWithoutHiddenItems(revealHiddenIds?: string[]): SettingsCatalog {
  const revealed = new Set(revealHiddenIds ?? []);
  return {
    ...settingsCatalog,
    groups: settingsCatalog.groups
      .map((group) => ({
        ...group,
        items: group.items.filter((item) => !isItemHidden(item.id, revealed)),
      }))
      .filter((group) => group.items.length > 0),
  };
}


// ── Basic-data nav merge ─────────────────────────────────────────────────────
// On web, the four master-data entries below collapse into a single
// "基本资料" (basic data) entry in the settings left nav and the settings
// home. The four pages stay reachable through their direct URLs and the
// sub-tabs rendered on each basic-data page.
const BASIC_DATA_SECONDARY_IDS = new Set(["family-members", "counterparties", "institutions", "tags"]);
const BASIC_DATA_PRIMARY_HREF = "/settings/family-members";

const BASIC_DATA_NAV_PATHS = new Set([
  "/settings/family-members",
  "/settings/counterparties",
  "/settings/institutions",
  "/settings/tags",
]);

/** True when the path is one of the four basic-data sub-pages. */
export function isBasicDataSettingsPath(pathname: string): boolean {
  return BASIC_DATA_NAV_PATHS.has(pathname);
}

/**
 * Collapse the family-members / counterparties / institutions / tags catalog
 * entries into one "basic-data" entry pointing at /settings/family-members.
 * Idempotent: applying it to an already-merged list returns the list as-is.
 */
export function mergeBasicDataNavItems(items: SettingsCatalogItem[]): SettingsCatalogItem[] {
  const out: SettingsCatalogItem[] = [];
  for (const item of items) {
    if (!BASIC_DATA_SECONDARY_IDS.has(item.id)) {
      out.push(item);
      continue;
    }
    if (item.id === "institutions") {
      out.push({
        ...item,
        id: "basic-data",
        icon: "database",
        webHref: BASIC_DATA_PRIMARY_HREF,
      });
    }
    // The other basic-data entries are dropped on purpose; their pages remain
    // reachable via the merged entry and its sub-tabs.
  }
  return out;
}

const BASIC_DATA_SEARCH_ORDER = ["family-members", "counterparties", "institutions", "tags"];

/**
 * The four basic-data pages collapse into one "基本资料" entry outside search.
 * Search expands that entry again so 家庭成员 / 往来对象 / 机构 / 标签 can each
 * be found and opened directly by their own name.
 */
export function getBasicDataSearchItems(t: TranslateFn): SettingsCatalogItem[] {
  const group = settingsCatalog.groups.find((candidate) => candidate.id === "master-data");
  const byId = new Map((group?.items ?? []).map((item) => [item.id, item]));
  return BASIC_DATA_SEARCH_ORDER.flatMap((id) => {
    const item = byId.get(id);
    if (!item || !item.surfaces.includes("web") || !item.webHref) return [];
    return [localizeSettingsItem(t, item)];
  });
}

// ── Web localization ─────────────────────────────────────────────────────────
// The shared catalog JSON keeps human-readable Chinese labels so Android and
// the /api/v1/settings/catalog contract stay stable. Web rendering maps each
// catalog id to an i18n key and falls back to the raw label when a key is
// missing. Every key referenced here exists in all three catalogs (zh-CN,
// en-US, ja-JP) in src/lib/i18n-core.ts.

const SETTINGS_TITLE_KEY = "settings.catalogTitle";

const SETTINGS_GROUP_LABEL_KEYS: Record<string, string> = {
  profile: "settings.group.profile",
  "master-data": "settings.group.masterData",
  automation: "settings.group.automation",
  display: "settings.group.display",
  system: "settings.group.system",
};

const SETTINGS_GROUP_DESCRIPTION_KEYS: Record<string, string> = {
  profile: "settings.group.profile.desc",
  "master-data": "settings.group.masterData.desc",
  automation: "settings.group.automation.desc",
  display: "settings.group.display.desc",
  system: "settings.group.system.desc",
};

const SETTINGS_ITEM_LABEL_KEYS: Record<string, string> = {
  ledgers: "settings.ledgers",
  users: "settings.users",
  accounts: "settings.accounts",
  institutions: "settings.institutions",
  counterparties: "settings.counterparties",
  "family-members": "settings.familyMembers",
  "basic-data": "settings.basicDataSubmenu",
  categories: "settings.categories",
  tags: "settings.tags",
  email: "settings.emailAccounts",
  ai: "settings.aiModels",
  api: "settings.externalApi",
  mcp: "settings.mcp",
  "fund-api": "settings.fundApi",
  "stock-api": "settings.stockApi",
  "scheduled-tasks": "settings.scheduledTasks",
  display: "settings.display",
  database: "settings.database",
  "backup-inspect": "settings.backupInspect",
  // [FORK] 操作日志
  "operation-logs": "settings.operationLogs",
  "system-update": "settings.systemUpdate",
  // [FORK] 手机网关
  gateway: "settings.gateway",
};

const SETTINGS_ITEM_DESCRIPTION_KEYS: Record<string, string> = {
  server: "settings.item.server.desc",
  ledgers: "settings.item.ledgers.desc",
  users: "settings.item.users.desc",
  accounts: "settings.item.accounts.desc",
  institutions: "settings.item.institutions.desc",
  counterparties: "settings.item.counterparties.desc",
  "family-members": "settings.item.family-members.desc",
  "basic-data": "settings.basicDataSubmenu.desc",
  categories: "settings.item.categories.desc",
  tags: "settings.item.tags.desc",
  email: "settings.item.email.desc",
  ai: "settings.item.ai.desc",
  api: "settings.item.api.desc",
  mcp: "settings.item.mcp.desc",
  "fund-api": "settings.item.fund-api.desc",
  "stock-api": "settings.item.stock-api.desc",
  "scheduled-tasks": "settings.item.scheduled-tasks.desc",
  display: "settings.item.display.desc",
  "color-scheme": "settings.item.color-scheme.desc",
  database: "settings.item.database.desc",
  "backup-inspect": "settings.item.backup-inspect.desc",
  // [FORK] 操作日志
  "operation-logs": "settings.item.operation-logs.desc",
  "system-update": "settings.item.system-update.desc",
  // [FORK] 手机网关
  gateway: "settings.item.gateway.desc",
};

function localize(t: TranslateFn, key: string | undefined, fallback: string): string {
  return key ? t(key) : fallback;
}

export function localizeSettingsItem(t: TranslateFn, item: SettingsCatalogItem): SettingsCatalogItem {
  return {
    ...item,
    label: localize(t, SETTINGS_ITEM_LABEL_KEYS[item.id], item.label),
    description: localize(t, SETTINGS_ITEM_DESCRIPTION_KEYS[item.id], item.description),
  };
}

function localizeSettingsGroup(t: TranslateFn, group: SettingsCatalogGroup): SettingsCatalogGroup {
  return {
    ...group,
    label: localize(t, SETTINGS_GROUP_LABEL_KEYS[group.id], group.label),
    description: localize(t, SETTINGS_GROUP_DESCRIPTION_KEYS[group.id], group.description),
    items: group.items.map((item) => localizeSettingsItem(t, item)),
  };
}

export function localizeSettingsCatalog(t: TranslateFn, surface: SettingsSurface, revealHiddenIds?: string[]) {
  const catalog = getSettingsCatalogForSurface(surface, revealHiddenIds);
  // Fold the four basic-data entries into one before localizing so the
  // merged entry gets its own label/description keys ("基本资料").
  const displayCatalog: SettingsCatalog = {
    ...catalog,
    groups: catalog.groups.map((group) =>
      group.id === "master-data" ? { ...group, items: mergeBasicDataNavItems(group.items) } : group,
    ),
  };
  return {
    ...displayCatalog,
    title: localize(t, SETTINGS_TITLE_KEY, displayCatalog.title),
    groups: displayCatalog.groups.map((group) => localizeSettingsGroup(t, group)),
  };
}
