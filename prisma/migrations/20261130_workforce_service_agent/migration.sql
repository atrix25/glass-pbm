CREATE TABLE "WorkforceServiceSession" (
 "id" TEXT PRIMARY KEY, "scope" TEXT NOT NULL, "contactId" TEXT NOT NULL, "day" TEXT NOT NULL,
 "itemId" TEXT NOT NULL UNIQUE REFERENCES "WorkforceItem"("id") ON DELETE CASCADE,
 "notify" BOOLEAN NOT NULL DEFAULT false, "scenario" TEXT NOT NULL, "facts" TEXT NOT NULL, "transcript" TEXT NOT NULL,
 "receipts" TEXT NOT NULL DEFAULT '[]', "runs" TEXT NOT NULL DEFAULT '[]',
 "status" TEXT NOT NULL DEFAULT 'queued', "phase" TEXT NOT NULL DEFAULT 'plan', "turn" INTEGER NOT NULL DEFAULT 0,
 "plan" TEXT, "outcome" TEXT NOT NULL DEFAULT 'open', "error" TEXT,
 "leaseToken" TEXT, "leaseUntil" TIMESTAMP, "createdAt" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE ("scope","contactId")
);
CREATE INDEX "WorkforceServiceSession_scope_day_status_idx" ON "WorkforceServiceSession"("scope","day","status");
