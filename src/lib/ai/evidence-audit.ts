/**
 * [FORK] 证据审计落库。
 *
 * 为什么单独一个文件而不是塞进 route：chat（识别阶段）和 import（入库阶段）
 * 都要写，两处的数据形态不同但字段完全一样，重复写两遍必然一边先腐化。
 *
 * 审计永远是"尽力而为"：写失败只 warn，绝不阻断识别或入库。
 * 记账系统的第一优先级是用户的钱记进去，第二才是可追溯。
 */
import { prisma } from "@/lib/db/prisma";

export type EvidenceAuditStage = "chat" | "import" | "unverified";

export type EvidenceAuditInput = {
  stage: "chat" | "import";
  householdId: string | null;
  gateMode?: string;
  /** 整批最严判定；没有证据数据时传 "unverified" */
  verdict: "pass" | "warn" | "reject" | "unverified";
  itemCount: number;
  rejectCount?: number;
  warnCount?: number;
  blocked?: boolean;
  /** 原文疑似交易行数（OCR 覆盖检查），null 表示无法判断 */
  candidateRows?: number | null;
  extractedRows?: number | null;
  /** 逐条 ItemGate，会被裁剪后存 JSON */
  items?: unknown;
  importedCount?: number | null;
  overrodeWarnings?: boolean;
  modelName?: string | null;
  latencyMs?: number | null;
};

const MAX_ITEMS_JSON = 20_000;

export async function recordIngestEvidence(input: EvidenceAuditInput): Promise<void> {
  try {
    await prisma.aiIngestEvidence.create({
      data: {
        householdId: input.householdId,
        stage: input.stage,
        gateMode: input.gateMode ?? "off",
        verdict: input.verdict,
        itemCount: input.itemCount,
        rejectCount: input.rejectCount ?? 0,
        warnCount: input.warnCount ?? 0,
        blocked: input.blocked ?? false,
        candidateRows: input.candidateRows ?? null,
        extractedRows: input.extractedRows ?? input.itemCount,
        items: input.items == null ? null : JSON.stringify(input.items).slice(0, MAX_ITEMS_JSON),
        importedCount: input.importedCount ?? null,
        overrodeWarnings: input.overrodeWarnings ?? false,
        modelName: input.modelName ?? null,
        latencyMs: input.latencyMs ?? null,
      },
    });
  } catch (error) {
    console.warn("[evidence-audit] 写入失败（不影响主流程）", error);
  }
}

/** 把 ItemGate[] 归一化成审计可读的最小字段，避免把整行 OCR 文本塞进库里 */
export function slimGatesForAudit(gates: unknown[]): unknown[] {
  return gates.map((raw) => {
    const g = (raw ?? {}) as Record<string, unknown>;
    return {
      index: g.index,
      verdict: g.verdict,
      reasons: g.reasons,
      rechecked: g.rechecked ?? false,
      amountCandidates: g.amountCandidates,
      amountCorrected: g.amountCorrected,
      unmatchedRawText: g.unmatchedRawText,
      note: g.note,
    };
  });
}
