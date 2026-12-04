/**
 * [FORK] 局部重读：把闸门判为"可疑"的那几行裁出来放大再 OCR 一次。
 *
 * 为什么需要它：整图 OCR 的检测长边被限在 1280（超过就等比缩放），手机截图
 * 里表体的数字只有 10px 高，缩完就 6~7px，`0`/`O`、`8`/`B` 全糊在一起。
 * 实测同一张图的 `归档到` 一行整图认成 `归档列`，把这一行单独裁出来重读
 * 0.7 秒就 100% 认对——不是模型不行，是分辨率不够。
 *
 * 关键取舍：**重读只用来验证，不用来自动改账**。
 * 金额是用户的钱，AI 发现"原文其实是 38.53、模型写了 38.5"时只能标出来让人看，
 * 不能自己改——否则就从"漏读"变成"篡改"了，性质更坏。
 */

import type { OcrResult } from "../ocr/client";
import { ocrRegionDataUrl } from "../ocr/client";
import type { ParsedItem } from "./parser";
import type { GateConfig } from "./gate-config";
import type { ItemGate, MatchedRow } from "./evidence";
import { amountLiterals, digitsIn, fixConfusableDigits, lineSimilarity, normalizeText } from "../ocr/facts";

export type RecheckOutcome = {
  index: number;
  /** 更新后的判定（rechecked=true，可能剔除了金额疑点） */
  gate: ItemGate;
  /** 局部重读拿到的原文，供审计与前端展示 */
  rereadText?: string;
  /** 重读证实了原金额 */
  confirmed: boolean;
  /** 重读里读到的候选金额（用户可比对） */
  candidates?: number[];
  elapsedMs: number;
};

/** 哪些数字有资格当"金额候选"：有小数，或者至少 2~3 位 */
function amountishTokens(text: string): number[] {
  const tokens = digitsIn(text);
  const out: number[] = [];
  for (const t of tokens) {
    const hasDecimal = t.includes(".");
    const digitsOnly = t.replace(".", "");
    if (!hasDecimal && digitsOnly.length < 2) continue;
    if (!hasDecimal && digitsOnly.length >= 5) continue; // 像订单号/卡号，不像金额
    const n = Number(t);
    if (Number.isFinite(n) && n > 0) out.push(n);
  }
  return [...new Set(out)];
}

/** 定位要裁剪的行：优先金额锚点行，退回到与 rawText 最像的行 */
function locateRow(gate: ItemGate, item: ParsedItem, ocr: OcrResult, minSimilarity: number): MatchedRow | null {
  if (gate.amountRow) return gate.amountRow;

  const raw = normalizeText(item.rawText ?? "");
  if (!raw) return null;
  let best: { row: MatchedRow; score: number } | null = null;
  for (const line of ocr.lines) {
    const score = lineSimilarity(raw, line.text);
    if (!best || score > best.score) {
      best = {
        row: { text: line.text, x: line.x, y: line.y, w: line.w, h: line.h, conf: line.conf, row: line.row },
        score,
      };
    }
  }
  if (!best || best.score < Math.min(minSimilarity, 0.35)) return null;
  return best.row;
}

/**
 * 裁剪框：以目标行为中心，纵向扩到 2 行高、横向左右各留 10%。
 * 纵向放宽是因为宽表换行时"摘要"和"金额"会拆成上下两行；
 * 横向收紧是为了避免把相邻列（余额）一起裁进来干扰。
 */
function buildCropBox(row: MatchedRow): { x: number; y: number; w: number; h: number } {
  const padX = Math.max(8, Math.round(row.w * 0.1));
  const padY = Math.max(6, Math.round(row.h * 0.5));
  return {
    x: Math.max(0, row.x - padX),
    y: Math.max(0, row.y - padY),
    w: Math.max(16, row.w + padX * 2),
    h: Math.max(16, row.h + padY * 2),
  };
}

/**
 * 对单条可疑记录做局部重读并复判。
 *
 * 返回值里的 gate 已经合并了重读结论：
 *   - 重读证实了金额 → 剔除 amount_near_miss，verdict 可能回到 pass
 *   - 重读仍找不到 → 保留原判，但打上 rechecked 防止反复重读
 */
export async function recheckGateItem(params: {
  gate: ItemGate;
  item: ParsedItem;
  ocr: OcrResult;
  imageDataUrl: string;
  cfg: GateConfig;
  signal?: AbortSignal;
}): Promise<RecheckOutcome | null> {
  const { gate, item, ocr, imageDataUrl, cfg, signal } = params;
  if (cfg.maxRechecks <= 0) return null;
  if (gate.rechecked) return null;

  const row = locateRow(gate, item, ocr, cfg.minLineSimilarity);
  if (!row) return null;

  const startedAt = Date.now();
  const region = await ocrRegionDataUrl(imageDataUrl, buildCropBox(row), {
    pad: 0.6,
    timeoutMs: cfg.recheckTimeoutMs,
    signal,
  });
  const elapsedMs = Date.now() - startedAt;
  if (!region) {
    // 重读失败也要标记，避免下一轮又白跑一次
    return { index: gate.index, gate: { ...gate, rechecked: true }, confirmed: false, elapsedMs };
  }

  const rereadText = region.lines.map((l) => l.text).join(" ").trim() || region.text.trim();
  const literals = amountLiterals(item.amount);
  const fixedReread = fixConfusableDigits(normalizeText(rereadText)).replace(/,/g, "");
  const confirmed = literals.some((lit) => {
    const l = lit.replace(/,/g, "");
    if (!l) return false;
    return new RegExp(`(^|[^0-9])${l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9])`).test(fixedReread);
  });

  const candidates = amountishTokens(rereadText).filter((n) => !literals.some((lit) => Number(lit.replace(/,/g, "")) === n));
  const reasons = gate.reasons.filter((r) => {
    if (confirmed && (r === "amount_not_found" || r === "amount_near_miss" || r === "low_confidence")) return false;
    return true;
  });

  const hard = reasons.some((r) => r === "amount_not_found" || r === "raw_text_mismatch" || r === "account_tail_mismatch");
  const nextGate: ItemGate = {
    ...gate,
    reasons,
    rechecked: true,
    wouldReject: hard,
    verdict: hard ? "reject" : reasons.length > 0 ? "warn" : "pass",
    amountCandidates: confirmed ? gate.amountCandidates : candidates.length > 0 ? candidates.slice(0, 3) : gate.amountCandidates,
    // 重读读到的第一顺位候选，仅用于展示"原文疑似 ¥xx"，绝不自动改账
    amountCorrected: confirmed ? undefined : candidates[0],
  };

  return {
    index: gate.index,
    gate: nextGate,
    rereadText,
    confirmed,
    candidates: confirmed ? undefined : candidates.slice(0, 3),
    elapsedMs,
  };
}

/** 串行重读一批目标（OCR 服务单进程，并发只会互相排队） */
export async function recheckGates(params: {
  gates: ItemGate[];
  items: ParsedItem[];
  ocr: OcrResult;
  imageDataUrl: string;
  cfg: GateConfig;
  signal?: AbortSignal;
}): Promise<RecheckOutcome[]> {
  const { gates, items, ocr, imageDataUrl, cfg, signal } = params;
  // 筛选与排序由调用方（pickRecheckTargets）负责，这里只按给定顺序串行执行。
  const limited = gates.slice(0, Math.max(0, cfg.maxRechecks));
  const out: RecheckOutcome[] = [];
  for (const gate of limited) {
    const item = items[gate.index];
    if (!item) continue;
    const result = await recheckGateItem({ gate, item, ocr, imageDataUrl, cfg, signal });
    if (result) out.push(result);
  }
  return out;
}
