CREATE TABLE "WorkforceControl" (
 "id" TEXT PRIMARY KEY, "enabled" BOOLEAN NOT NULL DEFAULT false,
 "claimsPerDay" INTEGER NOT NULL DEFAULT 120, "lastDay" TEXT,
 "heartbeatAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "WorkforceItem" (
 "id" TEXT PRIMARY KEY, "scope" TEXT NOT NULL, "dedupeKey" TEXT NOT NULL UNIQUE,
 "kind" TEXT NOT NULL, "capability" TEXT NOT NULL, "title" TEXT NOT NULL,
 "description" TEXT NOT NULL, "owner" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'queued',
 "priority" INTEGER NOT NULL DEFAULT 2, "question" TEXT, "answer" TEXT,
 "evidence" TEXT NOT NULL DEFAULT '[]', "revision" INTEGER NOT NULL DEFAULT 0,
 "leaseUntil" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "WorkforceItem_scope_status_priority_idx" ON "WorkforceItem"("scope","status","priority");
CREATE TABLE "WorkforceEvent" (
 "id" TEXT PRIMARY KEY, "itemId" TEXT NOT NULL REFERENCES "WorkforceItem"("id") ON DELETE CASCADE,
 "actor" TEXT NOT NULL, "message" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "WorkforceEvent_itemId_createdAt_idx" ON "WorkforceEvent"("itemId","createdAt");
CREATE TABLE "WorkforceDay" (
 "id" TEXT PRIMARY KEY, "scope" TEXT NOT NULL, "day" TEXT NOT NULL, "summary" TEXT NOT NULL,
 "events" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE("scope","day")
);
CREATE TABLE "WorkforceMember" ("id" TEXT PRIMARY KEY, "scope" TEXT NOT NULL, "state" TEXT NOT NULL);
CREATE INDEX "WorkforceMember_scope_idx" ON "WorkforceMember"("scope");
