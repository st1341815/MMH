-- [FORK] AI 识别证据审计表。
--
-- 只新增表，不改任何已有列，老库可直接执行。
-- 幂等写法：IF NOT EXISTS 让重复执行（docker-entrypoint 重跑 migrate deploy）安全。
CREATE TABLE IF NOT EXISTS "AiIngestEvidence" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "householdId" TEXT,
    "stage" TEXT NOT NULL,
    "gateMode" TEXT NOT NULL DEFAULT 'warn',
    "verdict" TEXT NOT NULL,
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    "rejectCount" INTEGER NOT NULL DEFAULT 0,
    "warnCount" INTEGER NOT NULL DEFAULT 0,
    "blocked" BOOLEAN NOT NULL DEFAULT false,
    "candidateRows" INTEGER,
    "extractedRows" INTEGER,
    "items" TEXT,
    "importedCount" INTEGER,
    "overrodeWarnings" BOOLEAN NOT NULL DEFAULT false,
    "modelName" TEXT,
    "latencyMs" INTEGER,

    CONSTRAINT "AiIngestEvidence_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "AiIngestEvidence_createdAt_idx"
    ON "AiIngestEvidence"("createdAt");

CREATE INDEX IF NOT EXISTS "AiIngestEvidence_householdId_createdAt_idx"
    ON "AiIngestEvidence"("householdId", "createdAt");

CREATE INDEX IF NOT EXISTS "AiIngestEvidence_verdict_idx"
    ON "AiIngestEvidence"("verdict");
