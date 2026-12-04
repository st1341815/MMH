/**
 * [FORK] 证据闸门：把模型的每一条输出拿回 OCR 原文里去对账。
 *
 * 为什么需要它：OCR 只解决了「字不认识」的问题，没解决「模型编数」的问题。
 * 实测中模型会做这些事——金额取整到好看的数（38.5→40）、把"月供"当消费、
 * 把合计行当交易、给没有卡尾的记录编一个卡尾。这些字段全都"看起来像真的"，
 * 靠 schema 校验和置信度都抓不到，只有回到原文找锚点才能抓。
 *
 * 三层判定：
 *   1. 金额锚定 —— 模型报的金额必须在某一行里出现过（允许形近字，允许 near-miss）
 *   2. 原文锚定 —— rawText 至少有一段能在原文里找到（防止整条编造）
 *   3. 辅证 —— 卡尾 / 日期 / 收支方向，作为软信号
 *
 * **重要边界**：用户在同一条消息里口述的信息（"昨天的招行 38.5"）本来就不
 * 在截图里。闸门必须知道这些事实来自用户而不是图像，否则会把正确结果判成
 * 幻觉。所有"缺失"类理由都会先查一遍 hintText。
 */

import type { OcrResult } from "../ocr/client";
import type { ParsedItem } from "./parser";
import type { GateConfig } from "./gate-config";
import {
  accountTails,
  amountLiterals,
  dateLiterals,
  editDistanceWithin,
  fixConfusableDigits,
  hasAmountToken,
  hasDateToken,
  lineSimilarity,
  normalizeText,
} from "../ocr/facts";

export type GateReason =
  /** 金额在原文里完全找不到 —— 硬信号，钱数最可能是编的 */
  | "amount_not_found"
  /** 原文有一个差一两位的数字 —— 大概率是 OCR 认错或模型抄错 */
  | "amount_near_miss"
  /** rawText 一段都没能在原文里找到 —— 整条记录可能是编的 */
  | "raw_text_mismatch"
  /** 模型给了卡尾，原文里却没有 —— 硬信号 */
  | "account_tail_mismatch"
  /** 日期不在原文也不在用户口述里 —— 模型自己推的 */
  | "date_inferred"
  /** 收支方向在原文里找不到依据 */
  | "type_unverified"
  /** 命中的那一行 OCR 置信度偏低 */
  | "low_confidence"
  /** 模型没给 rawText，无从校验 */
  | "no_anchor";

export type GateVerdict = "pass" | "warn" | "reject";

export type MatchedRow = {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  conf: number;
  row: number;
};

export type ItemGate = {
  index: number;
  verdict: GateVerdict;
  reasons: GateReason[];
  /** 若不受 mode 降级影响，本条本来会被拒绝 */
  wouldReject: boolean;
  /** 金额命中的原文行，供前端标红 / 局部重读定位 */
  amountRow?: MatchedRow;
  /** near-miss 时原文里那些长得像的数字，给用户看"原文是 38.53" */
  amountCandidates?: number[];
  /** rawText 里在原文中找不到的片段（最多 2 段） */
  unmatchedRawText?: string[];
  /** 已做过局部重读 */
  rechecked?: boolean;
  /** 局部重读改写了金额（此时 amountRow 指向重读结果） */
  amountCorrected?: number;
};

export type CoverageReport = {
  /** 原文里"像一笔交易"的行数（同时有日期和金额） */
  candidateRows: number;
  /** 模型给出的条数 */
  extracted: number;
  /** 疑似被漏掉的原文行（最多 5 条） */
  missingRows: string[];
  /** 候选行多于提取条数（+ 允许的 slack） */
  suspectIncomplete: boolean;
};

export type GateReport = {
  /** 闸门是否实际执行（off / 无 OCR 时为 false） */
  applied: boolean;
  mode: GateConfig["mode"];
  items: ItemGate[];
  rejectCount: number;
  warnCount: number;
  coverage: CoverageReport;
  /** 生成这份结果时的模型与耗时，随导入回传给审计表 */
  modelName?: string;
  latencyMs?: number;
};

export type GateContext = {
  /** 用户本轮附加的文字说明。这里出现的事实视为"用户口述"，不算幻觉。 */
  hintText?: string;
};

const HARD_REASONS: ReadonlySet<GateReason> = new Set<GateReason>([
  "amount_not_found",
  "raw_text_mismatch",
  "account_tail_mismatch",
]);

const INCOME_PATTERN = /收入|收款|转入|入账|到账|退款|退回|返现|报销|refund|credit|deposit|receive/i;
const EXPENSE_PATTERN = /消费|支出|付款|支付|扣款|转出|还款|缴费|purchase|payment|debit|withdraw/i;

/**
 * 相对日期词。用户说「昨天的招行那笔」时，日期是**从用户的话推出来的**，
 * 截图里当然没有——这是正确行为，不是幻觉。所以 hintText 里出现这类词时
 * 不再报 date_inferred。
 */
const RELATIVE_DATE_PATTERN =
  /今天|今日|昨天|昨日|前天|前日|上周|本周|这周|上星期|本星期|这星期|周[一二三四五六日天1-7]|星期\s*[一二三四五六日天1-7]/;

/** 纯日期样片段：既是数字又是中文，但信息量只等于一个日期，不能用来证明整条 rawText */
const DATE_LIKE_SEGMENT =
  /^\d{2,4}[-/.年]\d{1,2}([-/.月]\d{1,2}日?)?$|^\d{1,2}月\d{1,2}日?$|^\d{1,2}[-/]\d{1,2}$/;

/** 表头/汇总/卡信息行：这些行有金额但不是交易，覆盖检查要排除 */
const NON_TRANSACTION_PATTERN =
  /余额|合计|小计|总计|总额|本期|应还|最低还款|额度|可用|积分|账单日|还款日|卡号|尾号|摘要|金额合计|汇总/i;

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 行的比对形态：半角、去空白、去千分位逗号、数字上下文形近字修正 */
function rowKey(text: string): string {
  return fixConfusableDigits(normalizeText(text)).replace(/,/g, "");
}

/**
 * 判断某个金额字面是否作为独立数字出现在这一行。
 * 用边界断言而不是 includes：否则 38 会命中 138.50，234.50 会命中 1234.50。
 */
function literalHitsRow(literal: string, rowText: string): boolean {
  const lit = literal.replace(/,/g, "");
  if (!lit) return false;
  const re = new RegExp(`(^|[^0-9])${escapeRegExp(lit)}(?![0-9])`);
  return re.test(rowKey(rowText));
}

function toMatchedRow(line: { text: string; x: number; y: number; w: number; h: number; conf: number; row: number }): MatchedRow {
  return { text: line.text, x: line.x, y: line.y, w: line.w, h: line.h, conf: line.conf, row: line.row };
}

/** 在一堆 OCR 行里按金额找锚点 */
function findAmountRow(
  amount: number,
  lines: OcrResult["lines"],
  cfg: GateConfig,
): { row?: MatchedRow; near?: { row: MatchedRow; values: number[] } } {
  const literals = amountLiterals(amount);
  if (literals.length === 0) return {};

  // 第一轮：精确字面（含形近字修正）
  const exact = lines.filter((l) => literals.some((lit) => literalHitsRow(lit, l.text)));
  if (exact.length > 0) {
    // 多行命中时优先置信度高、文本更短（更可能是纯金额单元格）的那行
    const best = [...exact].sort((a, b) => b.conf - a.conf || a.text.length - b.text.length)[0];
    return { row: toMatchedRow(best) };
  }

  // 第二轮：near-miss —— 原文有差 1~2 位的数字
  if (cfg.maxAmountEditDistance <= 0) return {};
  const target = literals
    .map((lit) => lit.replace(/,/g, ""))
    .sort((a, b) => b.length - a.length)[0];
  if (!target) return {};

  for (const line of lines) {
    const key = rowKey(line.text);
    const tokens = key.match(/\d+(?:\.\d+)?/g) ?? [];
    const hits = tokens.filter(
      (t) =>
        t.length >= Math.max(2, target.length - cfg.maxAmountEditDistance) &&
        Math.abs(t.length - target.length) <= cfg.maxAmountEditDistance &&
        editDistanceWithin(t, target, cfg.maxAmountEditDistance),
    );
    if (hits.length > 0) {
      const values = [...new Set(hits.map((h) => Number(h)).filter((n) => Number.isFinite(n)))];
      return { near: { row: toMatchedRow(line), values } };
    }
  }
  return {};
}

/** rawText 能不能在原文里找到落点 */
function checkRawText(
  rawText: string | undefined,
  ocr: OcrResult,
  cfg: GateConfig,
): { ok: boolean; unmatched: string[] } {
  const raw = (rawText ?? "").trim();
  if (!raw) return { ok: false, unmatched: [] };

  const fullKey = rowKey(ocr.text);
  // 按标点/空白切片，只拿够长的段去做锚定；太短的段满屏都能命中
  const segments = raw
    .split(/[\s|,;:、，。；：\-—/\\()]+/)
    .map((s) => rowKey(s))
    .filter((s) => s.length >= cfg.minAnchorChars);
  const all = segments.length > 0 ? segments : [rowKey(raw)].filter((s) => s.length >= Math.min(3, cfg.minAnchorChars));
  if (all.length === 0) return { ok: false, unmatched: [] };

  // 关键：日期段不算"实质内容"。否则模型只要把日期抄对，商户名写成什么都能过。
  const substantive = all.filter((s) => !DATE_LIKE_SEGMENT.test(s));
  const probes = substantive.length > 0 ? substantive : all;

  const unmatched: string[] = [];
  let hits = 0;
  for (const probe of probes) {
    const inText = fullKey.includes(probe);
    const inLine =
      !inText && ocr.lines.some((l) => lineSimilarity(probe, l.text) >= cfg.minLineSimilarity);
    if (inText || inLine) hits += 1;
    else if (unmatched.length < 2) unmatched.push(probe);
  }
  return { ok: hits > 0, unmatched };
}

/** 这个事实是否由用户口述过（在 hintText 里出现） */
function mentionedByUser(value: string | undefined, hintKey: string): boolean {
  const v = (value ?? "").trim();
  if (!v || !hintKey) return false;
  const key = rowKey(v);
  if (!key) return false;
  if (hintKey.includes(key) || key.includes(hintKey)) return true;
  // 用户和模型的措辞常对不上（"招行那笔" vs "招行消费"）：退到字符覆盖率。
  // 门槛 0.6 且要求至少 3 个不同字符——纯金额（"66.66" 只有 2 个字符）不会
  // 被这条宽松规则误豁免。
  const chars = [...new Set(key.replace(/[^\p{L}\p{N}]/gu, ""))];
  if (chars.length < 3) return false;
  const hit = chars.filter((c) => hintKey.includes(c)).length;
  return hit / chars.length >= 0.6;
}

/** 单条 item 的判定（route 在局部重读后会再调一次） */
export function gateOneItem(
  item: ParsedItem,
  index: number,
  ocr: OcrResult,
  cfg: GateConfig,
  context: GateContext = {},
): ItemGate {
  const reasons: GateReason[] = [];
  const hintKey = rowKey(context.hintText ?? "");
  const gate: ItemGate = { index, verdict: "pass", reasons, wouldReject: false };

  // ── 1. 金额锚定 ──
  if (Number.isFinite(item.amount) && item.amount !== 0) {
    const hit = findAmountRow(item.amount, ocr.lines, cfg);
    if (hit.row) {
      gate.amountRow = hit.row;
      if (hit.row.conf < cfg.minLineConfidence) reasons.push("low_confidence");
    } else if (hit.near) {
      gate.amountRow = hit.near.row;
      gate.amountCandidates = hit.near.values;
      // 用户自己报了同一个数，就不算幻觉
      const userSaidIt = amountLiterals(item.amount).some((lit) => mentionedByUser(lit, hintKey));
      if (!userSaidIt) reasons.push("amount_near_miss");
    } else {
      const userSaidIt = amountLiterals(item.amount).some((lit) => mentionedByUser(lit, hintKey));
      if (!userSaidIt) reasons.push("amount_not_found");
    }
  } else if (item.amount === 0) {
    // 0 元交易几乎总是解析错误
    reasons.push("amount_not_found");
  }

  // ── 2. rawText 锚定 ──
  const rawCheck = checkRawText(item.rawText, ocr, cfg);
  if (!rawCheck.ok) {
    const userSaidIt = mentionedByUser(item.rawText, hintKey);
    if (userSaidIt) {
      // 用户口述的内容，无需在图像里找
    } else if (!item.rawText?.trim()) {
      reasons.push("no_anchor");
    } else {
      reasons.push("raw_text_mismatch");
      if (rawCheck.unmatched.length > 0) gate.unmatchedRawText = rawCheck.unmatched;
    }
  }

  // ── 3. 卡尾 ──
  // 只有原文里**本来就出现了 4 位尾号**时，"对不上"才算硬信号。
  // 截图常常只截了明细表、压根没有卡号位置，这时的 account 是从用户选中的
  // 账户继承来的——把这种记成幻觉会天天误报，闸门一旦天天喊狼来了就会被无视。
  const tails = [
    ...accountTails(item.account),
    ...accountTails(item.fromAccount),
    ...accountTails(item.toAccount),
  ];
  if (tails.length > 0) {
    // 必须**逐行**抽尾号：整段文本去掉空白后，上一行结尾的金额会和下一行开头的
    // 日期粘成 "38.5308" 这种假 4 位数（实测踩过）。
    const ocrTails = [
      ...new Set(
        ocr.lines.flatMap((l) => rowKey(l.text).match(/(?<!\d)\d{4}(?!\d)/g) ?? []),
      ),
    ].filter((t) => !/^(19|20)\d{2}$/.test(t));
    const declaredByUser = tails.some((t) => mentionedByUser(t, hintKey));
    if (!declaredByUser && ocrTails.length > 0 && !tails.some((t) => ocrTails.includes(t))) {
      reasons.push("account_tail_mismatch");
    }
  }

  // ── 4. 日期 ──
  if (item.date) {
    const fullKey = rowKey(ocr.text);
    const inOcr = dateLiterals(item.date).some((d) => fullKey.includes(rowKey(d)));
    const inHint = mentionedByUser(item.date, hintKey) || dateLiterals(item.date).some((d) => mentionedByUser(d, hintKey));
    const relativeInHint = RELATIVE_DATE_PATTERN.test(context.hintText ?? "");
    if (!inOcr && !inHint && !relativeInHint) reasons.push("date_inferred");
  }

  // ── 5. 收支方向 ──
  // 只在原文给了**相反**证据时才判（写着"消费"却记成收入），不做"缺证据"判定：
  // 银行明细里往往只有商户名，没有"消费/支出"字样，按缺证据判会全线告警。
  const fullText = ocr.text;
  const hintText = context.hintText ?? "";
  const hasIncomeWord = INCOME_PATTERN.test(fullText) || INCOME_PATTERN.test(hintText);
  const hasExpenseWord = EXPENSE_PATTERN.test(fullText) || EXPENSE_PATTERN.test(hintText);
  if (item.type === "income" && hasExpenseWord && !hasIncomeWord) reasons.push("type_unverified");
  if (item.type === "expense" && hasIncomeWord && !hasExpenseWord) reasons.push("type_unverified");

  const hard = reasons.some((r) => HARD_REASONS.has(r));
  gate.wouldReject = hard;
  gate.verdict = hard ? "reject" : reasons.length > 0 ? "warn" : "pass";
  return gate;
}

/** 覆盖检查：原文里还有多少"像交易"的行没被提取 */
export function checkCoverage(ocr: OcrResult, gates: ItemGate[], items: ParsedItem[], cfg: GateConfig): CoverageReport {
  const anchored = new Set<number>();
  for (const g of gates) if (g.amountRow) anchored.add(g.amountRow.row);

  const candidates = ocr.lines.filter(
    (l) => hasDateToken(l.text) && hasAmountToken(l.text) && !NON_TRANSACTION_PATTERN.test(l.text),
  );

  const missingRows = candidates
    .filter((l) => !anchored.has(l.row))
    .map((l) => l.text.trim())
    .filter((t) => t.length > 0)
    .slice(0, 5);

  const suspectIncomplete = candidates.length > items.length + cfg.coverageSlack;
  return { candidateRows: candidates.length, extracted: items.length, missingRows, suspectIncomplete };
}

/** 对整批条目跑闸门 */
export function runEvidenceGate(
  items: ParsedItem[],
  ocr: OcrResult | null,
  cfg: GateConfig,
  context: GateContext = {},
): GateReport {
  const base: GateReport = {
    applied: false,
    mode: cfg.mode,
    items: [],
    rejectCount: 0,
    warnCount: 0,
    coverage: { candidateRows: 0, extracted: items.length, missingRows: [], suspectIncomplete: false },
  };
  if (cfg.mode === "off" || !ocr || ocr.lines.length === 0) {
    // 没有行级数据就没法锚定；此时不假装"通过"，而是标记 applied=false，
    // 让调用方和审计知道这次没有证据可依。
    return base;
  }

  const gates = items.map((item, idx) => gateOneItem(item, idx, ocr, cfg, context));
  return finalizeGateReport(gates, items, ocr, cfg);
}

/** 把逐条判定收拢成报告（重读后复判也走这里） */
export function finalizeGateReport(
  gates: ItemGate[],
  items: ParsedItem[],
  ocr: OcrResult,
  cfg: GateConfig,
): GateReport {
  let rejectCount = 0;
  let warnCount = 0;
  for (const g of gates) {
    if (g.verdict === "reject") rejectCount += 1;
    else if (g.verdict === "warn") warnCount += 1;
  }
  return {
    applied: true,
    mode: cfg.mode,
    items: gates,
    rejectCount,
    warnCount,
    coverage: checkCoverage(ocr, gates, items, cfg),
  };
}

/**
 * 按 mode 决定是否真的拦。
 * warn 模式下 reject 一律降级为 warn —— 但 wouldReject 保留，
 * 这样前端照样把"本来会被拦"的条目标红，用户先适应再收紧。
 */
export function applyGateMode(gates: ItemGate[], mode: GateConfig["mode"]): ItemGate[] {
  if (mode !== "warn") return gates;
  return gates.map((g) => (g.verdict === "reject" ? { ...g, verdict: "warn" as const } : g));
}

/** 哪些条目值得局部重读：金额可疑，且能定位到大致行（找得到金额行，或能按 rawText 定位） */
export function pickRecheckTargets(gates: ItemGate[], cfg: GateConfig): ItemGate[] {
  return gates
    .filter(
      (g) =>
        !g.rechecked &&
        (
          // 找到了行但对不上 / 那行置信度低 → 值得放大重读
          (g.amountRow !== undefined &&
            (g.reasons.includes("amount_near_miss") || g.reasons.includes("low_confidence"))) ||
          // 完全没找到金额 → 更该重读，靠 rawText 定位裁剪
          g.reasons.includes("amount_not_found")
        ),
    )
    .slice(0, Math.max(0, cfg.maxRechecks));
}
