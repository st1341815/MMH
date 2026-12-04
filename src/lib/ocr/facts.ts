/**
 * [FORK] 本地事实层：把 OCR 原文和模型输出都归一化成"可比"的形态。
 *
 * 这一层不调模型、不做业务判断，只解决两个脏活：
 *
 * 1. **形近字**。实测手机截屏的 PP-OCR 会把 `CDG4GY37` 认成 `5GI4Gl37`、
 *    `/vol00/` 认成 `/volo0/`。如果锚定用字面完全相等，正确的结果也会被
 *    判成"原文里没有"，闸门就没法用了。所以在**数字上下文**里做一次修正
 *    （只在前后两个字符内有数字时替换，否则 "Dov" 会被改成 "0ov"）。
 *
 * 2. **写法变体**。金额有 `1234.5` / `1,234.50` / `¥1234.50` / `1234.50元`，
 *    日期有 `2026-02-03` / `2月3日` / `02-03`。锚定要认全部写法，否则误报。
 */

/** 数字上下文里的形近字映射。只在 adjacentDigits 为真时生效。 */
const CONFUSABLE_TO_DIGIT: Record<string, string> = {
  O: "0",
  o: "0",
  D: "0",
  Q: "0",
  l: "1",
  I: "1",
  i: "1",
  "|": "1",
  "!": "1",
  S: "5",
  s: "5",
  B: "8",
  Z: "2",
  z: "2",
  G: "6",
  b: "6",
};

const FULLWIDTH_OFFSET = 0xfee0;

/** 全角转半角（数字、字母、常见标点） */
function toHalfWidth(input: string): string {
  let out = "";
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x3000) {
      out += " ";
    } else if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - FULLWIDTH_OFFSET);
    } else if (ch === "¥" || ch === "￥") {
      out += "¥";
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * 归一化：全角转半角、去空白、统一小写、统一标点。
 * 只用于**比对**，绝不能拿去落库或给用户看。
 */
export function normalizeText(input: string): string {
  if (!input) return "";
  return toHalfWidth(input)
    .replace(/\s+/g, "")
    .replace(/[，,]/g, ",")
    .replace(/[。．]/g, ".")
    .replace(/[（(]/g, "(")
    .replace(/[）)]/g, ")")
    .replace(/[：:]/g, ":")
    .toLowerCase();
}

function isDigitish(ch: string): boolean {
  return /[0-9]/.test(ch) || Object.prototype.hasOwnProperty.call(CONFUSABLE_TO_DIGIT, ch);
}

/**
 * 修正数字上下文里的形近字。判定规则：字符左右各 2 个位置内存在真实数字，
 * 才认为是"这里本该是数字"。否则保持原样（避免 "O" 被当成 "0"）。
 */
export function fixConfusableDigits(input: string): string {
  if (!input) return "";
  const chars = [...input];
  const out = chars.map((ch, idx) => {
    const mapped = CONFUSABLE_TO_DIGIT[ch];
    if (!mapped) return ch;
    let digitNearby = false;
    for (let d = 1; d <= 2 && !digitNearby; d += 1) {
      const left = chars[idx - d];
      const right = chars[idx + d];
      if (left && /[0-9]/.test(left)) digitNearby = true;
      if (right && /[0-9]/.test(right)) digitNearby = true;
    }
    // 连续两个可疑字符（如 "lO"）互相不能作证，必须真有数字邻居
    if (!digitNearby && idx > 0 && idx + 1 < chars.length) {
      const prev = chars[idx - 1];
      const next = chars[idx + 1];
      if (isDigitish(prev) && !CONFUSABLE_TO_DIGIT[prev] && isDigitish(next) && !CONFUSABLE_TO_DIGIT[next]) {
        digitNearby = true;
      }
    }
    return digitNearby ? mapped : ch;
  });
  return out.join("");
}

/** 比对用的强归一化：normalizeText + 数字上下文形近字修正 */
export function normalizeForAnchor(input: string): string {
  return fixConfusableDigits(normalizeText(input));
}

/**
 * 金额的候选字面写法。模型报 1234.5、原文写 1,234.50 也要能对上。
 * 负数一并给出（退款/冲正是在原文里带负号或括号的）。
 */
export function amountLiterals(amount: number): string[] {
  if (!Number.isFinite(amount)) return [];
  const abs = Math.abs(amount);
  const fixed2 = abs.toFixed(2);
  const fixed1 = abs.toFixed(1);
  const plain = Number.isInteger(abs) ? String(abs) : String(abs);
  const withComma = fixed2.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const base = new Set<string>([fixed2, fixed1, plain, withComma, abs.toFixed(0)]);
  const out: string[] = [];
  for (const v of base) {
    if (!v) continue;
    out.push(v);
    // 去掉末尾的 .0 / .00 再试一次（原文常写 "38" 而不是 "38.00"）
    if (v.endsWith(".00")) out.push(v.slice(0, -3));
    if (v.endsWith(".0")) out.push(v.slice(0, -2));
  }
  // 金额是负数时也要能匹配原文的 "-38.50" 与 "(38.50)"
  if (amount < 0) {
    for (const v of [...out]) out.push(`-${v}`, `(${v})`);
  }
  return [...new Set(out.filter((v) => v.length > 0 && v !== "-"))];
}

/** 抽出一段文本里所有的数字串（已做形近字修正），用于 near-miss 比对 */
export function digitsIn(input: string): string[] {
  const fixed = fixConfusableDigits(normalizeText(input));
  const matches = fixed.match(/\d+(?:\.\d+)?/g) ?? [];
  return matches.filter((m) => m.length > 0);
}

/** 编辑距离 ≤ max 的判定（只用于短数字串，避免 O(n²) 爆炸） */
export function editDistanceWithin(a: string, b: string, max: number): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > max) return false;
  if (max <= 0) return false;
  let i = 0;
  let j = 0;
  let diff = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    diff += 1;
    if (diff > max) return false;
    // 长度不同就跳过长串那一位（近似 Levenshtein）
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  diff += Math.abs(a.length - i) + Math.abs(b.length - j);
  return diff <= max;
}

/** 日期的候选写法。item.date 是 YYYY-MM-DD（本地事实层约定）。 */
export function dateLiterals(ymd?: string): string[] {
  if (!ymd) return [];
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return [ymd.trim()].filter(Boolean);
  const [, y, mo, d] = m;
  const moNum = String(Number(mo));
  const dNum = String(Number(d));
  return [
    `${y}-${mo}-${d}`,
    `${y}/${mo}/${d}`,
    `${y}.${mo}.${d}`,
    `${y}年${moNum}月${dNum}日`,
    `${moNum}月${dNum}日`,
    `${mo}-${d}`,
    `${mo}/${d}`,
  ];
}

/** 从账户标签里抠 4 位卡尾（"尾号3833信用卡" / "****3833" / "招行3833"） */
export function accountTails(label?: string): string[] {
  const text = (label ?? "").trim();
  if (!text) return [];
  const tails = new Set<string>();
  const patterns = [/尾号\s*(\d{4})/, /\*{2,}\s*(\d{4})/, /(?:^|[^\d])(\d{4})(?:$|[^\d])/];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]) tails.add(m[1]);
  }
  return [...tails];
}

/** 一行文本像不像一笔交易（覆盖检查用）：有日期样或金额样 */
export function hasDateToken(text: string): boolean {
  const t = normalizeText(text);
  return /\d{4}[-/.年]\d{1,2}/.test(t) || /\d{1,2}月\d{1,2}日/.test(t) || /\d{1,2}[-/]\d{1,2}(?:[^\d]|$)/.test(t);
}

export function hasAmountToken(text: string): boolean {
  const t = normalizeText(text);
  // 带货币符号或两位小数的数字，或者单独的三位以上数字
  return /[¥$]\s*\d/.test(t) || /\d+\.\d{2}(?:[^\d]|$)/.test(t) || /\d{3,}/.test(t);
}

/** 双字符 bigram 相似度，用于 rawText ↔ OCR 行的兜底比对 */
export function lineSimilarity(a: string, b: string): number {
  const x = normalizeForAnchor(a);
  const y = normalizeForAnchor(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return Math.min(x.length, y.length) / Math.max(x.length, y.length);
  const bigrams = (s: string) => {
    const set = new Set<string>();
    for (let i = 0; i + 1 < s.length; i += 1) set.add(s.slice(i, i + 2));
    return set;
  };
  const bx = bigrams(x);
  const by = bigrams(y);
  if (bx.size === 0 || by.size === 0) return 0;
  let hit = 0;
  for (const g of bx) if (by.has(g)) hit += 1;
  return (2 * hit) / (bx.size + by.size);
}
