/**
 * 「胶囊」二级菜单项样式（2026-12-28 用户要求）。
 *
 * 全站二级菜单统一成胶囊模式，视觉基线对齐「收支记录」（`/?view=allcash`）
 * 页头那条账号胶囊：`inline-flex h-7 items-center rounded-full border
 * border-slate-200 bg-white px-2.5 text-xs text-slate-600` + hover 淡蓝。
 * 这里只多补一个「当前项」态（实心蓝胶囊）——页签条必须能看出自己在哪一项，
 * 而账号胶囊那条是全部可点的普通链接，不需要选中态。
 *
 * 用在：报表 / 资金统计的页签条（ReportSelector）、投资页（概览 / 统计）、
 * 账户页（资产 / 信用卡）。要改胶囊长什么样，改这一处即可。
 */
export function capsuleNavItemClass(active: boolean) {
  const base =
    "inline-flex h-7 shrink-0 items-center rounded-full border px-2.5 text-xs whitespace-nowrap transition-colors";
  return active
    ? `${base} border-blue-600 bg-blue-600 font-medium text-white shadow-sm hover:bg-blue-700`
    : `${base} border-slate-200 bg-white text-slate-600 hover:border-blue-200 hover:bg-blue-50 hover:text-blue-700`;
}
