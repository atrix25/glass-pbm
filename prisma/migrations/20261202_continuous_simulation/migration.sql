CREATE TABLE "SimulationEnvironment" (
 "id" TEXT PRIMARY KEY, "scope" TEXT NOT NULL UNIQUE, "version" INTEGER NOT NULL DEFAULT 1,
 "enabled" BOOLEAN NOT NULL DEFAULT false, "claimsPerMinute" INTEGER NOT NULL DEFAULT 10,
 "contactsPerMinute" INTEGER NOT NULL DEFAULT 1, "cursor" TIMESTAMP(3), "heartbeatAt" TIMESTAMP(3),
 "seedThrough" INTEGER NOT NULL DEFAULT 0, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "SimulationRecord" (
 "id" TEXT PRIMARY KEY, "environmentId" TEXT NOT NULL REFERENCES "SimulationEnvironment"("id") ON DELETE CASCADE,
 "kind" TEXT NOT NULL, "parentId" TEXT, "memberId" TEXT, "employerId" TEXT, "status" TEXT NOT NULL,
 "provenance" TEXT NOT NULL, "occurredAt" TIMESTAMP(3) NOT NULL, "dueAt" TIMESTAMP(3),
 "revision" INTEGER NOT NULL DEFAULT 0, "data" TEXT NOT NULL,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "SimulationRecord_environmentId_kind_occurredAt_idx" ON "SimulationRecord"("environmentId","kind","occurredAt");
CREATE INDEX "SimulationRecord_environmentId_parentId_idx" ON "SimulationRecord"("environmentId","parentId");
CREATE INDEX "SimulationRecord_environmentId_memberId_kind_idx" ON "SimulationRecord"("environmentId","memberId","kind");
CREATE INDEX "SimulationRecord_environmentId_status_dueAt_idx" ON "SimulationRecord"("environmentId","status","dueAt");
CREATE TABLE "SimulationEvent" (
 "id" SERIAL PRIMARY KEY, "environmentId" TEXT NOT NULL REFERENCES "SimulationEnvironment"("id") ON DELETE CASCADE,
 "entityId" TEXT NOT NULL, "kind" TEXT NOT NULL, "actor" TEXT NOT NULL,
 "occurredAt" TIMESTAMP(3) NOT NULL, "data" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "SimulationEvent_environmentId_id_idx" ON "SimulationEvent"("environmentId","id");
CREATE INDEX "SimulationEvent_environmentId_entityId_id_idx" ON "SimulationEvent"("environmentId","entityId","id");
CREATE TABLE "SimulationTask" (
 "id" TEXT PRIMARY KEY, "environmentId" TEXT NOT NULL REFERENCES "SimulationEnvironment"("id") ON DELETE CASCADE,
 "entityId" TEXT NOT NULL, "action" TEXT NOT NULL, "lane" TEXT NOT NULL DEFAULT 'business',
 "status" TEXT NOT NULL DEFAULT 'pending', "dueAt" TIMESTAMP(3) NOT NULL, "attempts" INTEGER NOT NULL DEFAULT 0,
 "leaseUntil" TIMESTAMP(3), "leaseToken" TEXT, "error" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "SimulationTask_environmentId_lane_status_dueAt_idx" ON "SimulationTask"("environmentId","lane","status","dueAt");
