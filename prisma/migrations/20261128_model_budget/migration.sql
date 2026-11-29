CREATE TABLE "ModelBudgetControl" (
  "id" TEXT PRIMARY KEY,
  "enabledFromDay" TEXT NOT NULL,
  "haltedReason" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "ModelBudgetDay" (
  "id" TEXT PRIMARY KEY,
  "budgetId" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "accountedMicros" INTEGER NOT NULL DEFAULT 0 CHECK ("accountedMicros" >= 0),
  UNIQUE ("budgetId", "day")
);
CREATE TABLE "ModelBudgetReservation" (
  "id" TEXT PRIMARY KEY,
  "budgetId" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "agentId" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "priceVersion" TEXT NOT NULL,
  "reservedMicros" INTEGER NOT NULL CHECK ("reservedMicros" > 0),
  "accountedMicros" INTEGER CHECK ("accountedMicros" >= 0),
  "inputTokens" INTEGER,
  "outputTokens" INTEGER,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "settledAt" TIMESTAMP(3)
);
CREATE INDEX "ModelBudgetReservation_budgetId_status_idx" ON "ModelBudgetReservation" ("budgetId", "status");
CREATE INDEX "ModelBudgetReservation_budgetId_day_idx" ON "ModelBudgetReservation" ("budgetId", "day");
-- Earlier calls were not comprehensively metered. Start a fresh, full allowance
-- next NY calendar day instead of silently granting another $20 on rollout day.
INSERT INTO "ModelBudgetControl" ("id", "enabledFromDay") VALUES
('glass', ((CURRENT_TIMESTAMP AT TIME ZONE 'America/New_York')::date + 1)::text);

ALTER TABLE "Job" ADD COLUMN "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX "Job_status_availableAt_idx" ON "Job" ("status", "availableAt");
