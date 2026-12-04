import { runEvidenceGate, pickRecheckTargets } from "@/lib/ai/evidence";
import { recheckGates } from "@/lib/ai/recheck";
import { getGateConfig } from "@/lib/ai/gate-config";
import { ocrImageDataUrl, getOcrConfig } from "@/lib/ocr/client";
import type { ParsedItem } from "@/lib/ai/parser";
import { readFileSync } from "node:fs";

/**
 * 真实链路冒烟：整图 OCR → 闸门 → 局部重读。
 *
 * 单测（verify-ocr-gate.ts）锁的是判定口径，这个脚本锁的是**管道通不通**：
 * 坐标能不能落回原图、/ocr/region 能不能真的把可疑行读得更清楚。
 *
 * 跑法：MMH_OCR_SERVICE_URL=http://127.0.0.1:8009 npx tsx scripts/verify-ocr-gate-live.ts <图片路径>
 * 没有 OCR 服务时直接跳过（exit 0），不阻塞 CI。
 */

async function main() {
  const cfgOcr = getOcrConfig();
  if (!cfgOcr.enabled) {
    console.log("跳过：未配置 MMH_OCR_SERVICE_URL");
    return 0;
  }
  const imagePath = process.argv[2];
  if (!imagePath) {
    console.log("跳过：未提供图片路径");
    return 0;
  }
  const ext = imagePath.split(".").pop()?.toLowerCase() ?? "png";
  const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png";
  const dataUrl = `data:${mime};base64,${readFileSync(imagePath).toString("base64")}`;

  const ocr = await ocrImageDataUrl(dataUrl);
  if (!ocr) {
    console.log("✗ 整图 OCR 失败");
    return 1;
  }
  console.log(`整图 OCR：${ocr.lines.length} 行 / ${ocr.elapsedMs}ms`);
  if (ocr.lines.length === 0) {
    console.log("✗ 没有行级坐标，闸门无法工作");
    return 1;
  }

  // 挑一行带数字的做靶子，故意把金额写成原文没有的值，模拟"模型编数"
  const target = ocr.lines.find((l) => /\d/.test(l.text));
  if (!target) {
    console.log("跳过：图里没有带数字的行");
    return 0;
  }
  const fakeAmount = 987654.32;
  const item: ParsedItem = {
    rawText: target.text,
    type: "expense",
    amount: fakeAmount,
  };

  const cfg = getGateConfig();
  const report = runEvidenceGate([item], ocr, cfg, {});
  const gate = report.items[0];
  console.log(`闸门：verdict=${gate.verdict} reasons=${JSON.stringify(gate.reasons)}`);
  if (!gate.reasons.includes("amount_not_found")) {
    console.log("✗ 编造的金额没有被抓到");
    return 1;
  }

  const targets = pickRecheckTargets(report.items, cfg);
  console.log(`重读目标：${targets.length} 条`);
  if (targets.length === 0) {
    console.log("✗ 编造金额的条目没有被列入重读目标");
    return 1;
  }

  const outcomes = await recheckGates({ gates: targets, items: [item], ocr, imageDataUrl: dataUrl, cfg });
  if (outcomes.length === 0) {
    console.log("✗ 重读没有返回结果");
    return 1;
  }
  const o = outcomes[0];
  console.log(`重读：${o.elapsedMs}ms rereadText=${JSON.stringify(o.rereadText ?? "")}`);
  console.log(`重读候选金额：${JSON.stringify(o.candidates ?? [])} amountCorrected=${o.gate.amountCorrected}`);
  if (!o.rereadText && !o.gate.rechecked) {
    console.log("✗ 重读既没拿到文本也没打标记");
    return 1;
  }
  console.log(`✓ 管道通畅（整图 ${ocr.elapsedMs}ms + 重读 ${o.elapsedMs}ms）`);
  return 0;
}

main().then((code) => process.exit(code)).catch((e) => {
  console.error(e);
  process.exit(1);
});
