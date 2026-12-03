/**
 * `Content-Disposition: attachment` 的中文安全写法。
 *
 * 备份包文件名带账簿名（中文），直接塞进 header 会被 Next/undici 拒（非 ASCII
 * 不能出现在 header 里）。RFC 6266 的解法是给两次：`filename=` 是纯 ASCII 兜底，
 * `filename*=UTF-8''…` 是真正的名字，现代浏览器都取后者。
 *
 * 抽成模块是因为「生成新包导出」和「下载体检里已有的包」要用同一套规则——
 * 两边不一致的话，同一个包会以两个不同的文件名落到下载目录里。
 */
export function encodeRfc5987Value(value: string) {
  return encodeURIComponent(value).replace(/['()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function asciiHeaderFileName(fileName: string) {
  const fallback = fileName
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]+/g, "-")
    .replace(/["\\;]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (fallback && /[A-Za-z0-9]/.test(fallback)) return fallback;
  return "mmh-backup.mmh-backup";
}

export function attachmentDisposition(fileName: string) {
  return `attachment; filename="${asciiHeaderFileName(fileName)}"; filename*=UTF-8''${encodeRfc5987Value(fileName)}`;
}
