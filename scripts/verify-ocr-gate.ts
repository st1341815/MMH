import { runEvidenceGate, applyGateMode, gateOneItem } from "@/lib/ai/evidence";
import { getGateConfig, type GateConfig } from "@/lib/ai/gate-config";
import type { OcrResult } from "@/lib/ocr/client";
import type { ParsedItem } from "@/lib/ai/parser";

/**
 * 守卫证据闸门的判定口径。
 *
 * 这些用例全部来自真实踩过的坑，不是构造出来的：
 *   1. 模型把 38.53 取整成 38.5（最常见的"凭常识补全"）→ 必须能被 near-miss 抓到
 *   2. 模型编一个原文里没有的金额 → 硬拒绝
 *   3. 模型编 rawText → 硬拒绝
 *   4. 用户在同一条消息里口述了金额/日期 → 绝对不能判成幻觉（误报比漏报更致命，
 *      用户会觉得 AI 变笨了，然后把闸门关掉）
 *   5. 表头/合计行不能被当成交易参与覆盖检查
 *
 * 跑法：npx tsx scripts/verify-ocr-gate.ts
 */

const ocr: OcrResult = {
  text: [
    "招商银行信用卡 交易明细",
    "交易日期 交易时间 商户名称 交易金额",
    "08月13日 12:04 星巴克咖啡(国贸店) 38.53",
    "08月13日 19:22 美团外卖 -45.80",
    "08月14日 09:10 中国石化加油站 -300.00",
    "本期应还合计 384.33",
  ].join("\n"),
  boxes: 6,
  rows: 6,
  elapsedMs: 1,
  lines: [
    { text: "招商银行信用卡 交易明细", x: 0, y: 0, w: 900, h: 40, conf: 0.99, row: 0 },
    { text: "交易日期 交易时间 商户名称 交易金额", x: 0, y: 50, w: 900, h: 40, conf: 0.98, row: 1 },
    { text: "08月13日 12:04 星巴克咖啡(国贸店) 38.53", x: 0, y: 100, w: 900, h: 40, conf: 0.97, row: 2 },
    { text: "08月13日 19:22 美团外卖 -45.80", x: 0, y: 150, w: 900, h: 40, conf: 0.96, row: 3 },
    { text: "08月14日 09:10 中国石化加油站 -300.00", x: 0, y: 200, w: 900, h: 40, conf: 0.95, row: 4 },
    { text: "本期应还合计 384.33", x: 0, y: 250, w: 900, h: 40, conf: 0.94, row: 5 },
  ],
  mode: "text",
};

const cfg: GateConfig = { ...getGateConfig(), mode: "warn" };

function mkItem(over: Partial<ParsedItem>): ParsedItem {
  return {
    rawText: "08月13日 星巴克咖啡(国贸店) 38.53",
    type: "expense",
    date: "2026-08-13",
    amount: 38.53,
    account: "招商银行信用卡(1234)",
    ...over,
  };
}

let failed = 0;
function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

console.log("\n[1] 金额能锚定的正常条目 → pass");
{
  const g = gateOneItem(mkItem({}), 0, ocr, cfg, {});
  check("verdict=pass", g.verdict === "pass", JSON.stringify(g.reasons));
  check("命中原文行", g.amountRow?.text.includes("38.53") === true, g.amountRow?.text);
}

console.log("\n[2] 模型把 38.53 取整成 38.5 → near-miss（不硬拒绝，但标红）");
{
  const g = gateOneItem(mkItem({ amount: 38.5, rawText: "08月13日 星巴克咖啡(国贸店) 38.5" }), 0, ocr, cfg, {});
  check("verdict != pass", g.verdict !== "pass", JSON.stringify(g.reasons));
  check("reason=amount_near_miss", g.reasons.includes("amount_near_miss"), JSON.stringify(g.reasons));
  check("给出原文候选值", (g.amountCandidates ?? []).length > 0, JSON.stringify(g.amountCandidates));
  check("不是硬拒绝", g.wouldReject === false, `wouldReject=${g.wouldReject}`);
}

console.log("\n[3] 模型编了一个原文没有的金额（888.88）→ 硬拒绝");
{
  const g = gateOneItem(mkItem({ amount: 888.88, rawText: "08月13日 星巴克咖啡(国贸店) 888.88" }), 0, ocr, cfg, {});
  check("reason=amount_not_found", g.reasons.includes("amount_not_found"), JSON.stringify(g.reasons));
  check("wouldReject=true", g.wouldReject === true);
  check("enforce 下 verdict=reject", applyGateMode([g], "enforce")[0].verdict === "reject");
  check("warn 下降级为 warn", applyGateMode([g], "warn")[0].verdict === "warn");
}

console.log("\n[4] 模型编造 rawText（金额对但描述凭空）→ raw_text_mismatch");
{
  const g = gateOneItem(
    mkItem({ amount: 45.8, rawText: "08月13日 肯德基宅急送(朝阳大悦城) 45.80" }),
    0,
    ocr,
    cfg,
    {},
  );
  check("reason=raw_text_mismatch", g.reasons.includes("raw_text_mismatch"), JSON.stringify(g.reasons));
  check("wouldReject=true", g.wouldReject === true, JSON.stringify(g.reasons));
}

console.log("\n[5] 用户口述的金额/日期不在截图里 → 不能判成幻觉");
{
  // 用户在消息里说「昨天招行那笔 66.66 记一下」，截图里没有 66.66
  const g = gateOneItem(
    mkItem({ amount: 66.66, date: "2026-08-15", rawText: "招行消费 66.66" }),
    0,
    ocr,
    cfg,
    { hintText: "昨天招行那笔 66.66 记一下" },
  );
  check("不含 amount_not_found", !g.reasons.includes("amount_not_found"), JSON.stringify(g.reasons));
  check("不含 raw_text_mismatch", !g.reasons.includes("raw_text_mismatch"), JSON.stringify(g.reasons));
  check("不含 date_inferred", !g.reasons.includes("date_inferred"), JSON.stringify(g.reasons));
  check("verdict != reject", g.verdict !== "reject", JSON.stringify(g.reasons));
}

console.log("\n[6] 日期由模型推测 → date_inferred（软信号）");
{
  const g = gateOneItem(mkItem({ date: "2026-07-01" }), 0, ocr, cfg, {});
  check("reason=date_inferred", g.reasons.includes("date_inferred"), JSON.stringify(g.reasons));
  check("仍是 warn 不是 reject", g.verdict === "warn", JSON.stringify(g.reasons));
}

console.log("\n[7] 原文有卡尾、模型给的尾号对不上 → account_tail_mismatch（硬信号）");
{
  // 只有原文里本来就有尾号位时才算硬信号；见 [7b]
  const withTail: OcrResult = {
    ...ocr,
    lines: [
      ...ocr.lines,
      { text: "卡号后四位 3833 本期账单", x: 0, y: 300, w: 900, h: 40, conf: 0.99, row: 6 },
    ],
  };
  const g = gateOneItem(mkItem({ account: "招商银行信用卡(9999)" }), 0, withTail, cfg, {});
  check("reason=account_tail_mismatch", g.reasons.includes("account_tail_mismatch"), JSON.stringify(g.reasons));
}

console.log("\n[7b] 原文压根没有卡号位 → 不能判成幻觉（account 来自用户选中的账户）");
{
  const g = gateOneItem(mkItem({ account: "招商银行信用卡(9999)" }), 0, ocr, cfg, {});
  check("不含 account_tail_mismatch", !g.reasons.includes("account_tail_mismatch"), JSON.stringify(g.reasons));
}

console.log("\n[8] 覆盖检查：原文 3 行交易，只提取 1 条 → 告警");
{
  const report = runEvidenceGate([mkItem({})], ocr, cfg, {});
  check("applied=true", report.applied === true);
  check("candidateRows=3", report.coverage.candidateRows === 3, String(report.coverage.candidateRows));
  check("suspectIncomplete=true", report.coverage.suspectIncomplete === true);
  check("列出漏掉的行", report.coverage.missingRows.length > 0, JSON.stringify(report.coverage.missingRows));
}

console.log("\n[9] 覆盖检查：3 条都提取了 → 不告警");
{
  const items = [
    mkItem({}),
    mkItem({ amount: 45.8, rawText: "08月13日 19:22 美团外卖 -45.80" }),
    mkItem({ amount: 300, rawText: "08月14日 09:10 中国石化加油站 -300.00" }),
  ];
  const report = runEvidenceGate(items, ocr, cfg, {});
  check("suspectIncomplete=false", report.coverage.suspectIncomplete === false, JSON.stringify(report.coverage));
}

console.log("\n[10] mode=off → 完全不动");
{
  const report = runEvidenceGate([mkItem({ amount: 888.88 })], ocr, { ...cfg, mode: "off" }, {});
  check("applied=false", report.applied === false);
  check("rejectCount=0", report.rejectCount === 0);
}

console.log("\n[11] 没有 OCR 结果（纯文本路径）→ 闸门不参与");
{
  const report = runEvidenceGate([mkItem({ amount: 888.88 })], null, cfg, {});
  check("applied=false", report.applied === false);
  check("rejectCount=0", report.rejectCount === 0);
}

console.log(failed === 0 ? "\n全部通过 ✓\n" : `\n${failed} 项失败 ✗\n`);
process.exit(failed === 0 ? 0 : 1);
