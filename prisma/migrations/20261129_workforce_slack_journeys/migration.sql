-- AlterTable
ALTER TABLE "WorkforceEvent" ADD COLUMN     "snapshot" TEXT NOT NULL DEFAULT '{}';

-- AlterTable
ALTER TABLE "SlackEvent" ADD COLUMN     "messageTs" TEXT;

-- CreateTable
CREATE TABLE "WorkforceSlackSubscription" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "nextSendAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkforceSlackSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkforceSlackThread" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "rootTs" TEXT,
    "questionRevision" INTEGER,
    "questionTs" TEXT,

    CONSTRAINT "WorkforceSlackThread_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkforceSlackDelivery" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMP(3),
    "slackTs" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkforceSlackDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkforceSlackReceipt" (
    "eventId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "response" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkforceSlackReceipt_pkey" PRIMARY KEY ("eventId")
);

-- CreateTable
CREATE TABLE "WorkforceJourney" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "stage" TEXT NOT NULL DEFAULT 'created',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "memberId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "verification" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkforceJourney_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkforceEnrollment" (
    "journeyId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "effectiveDay" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "oopCents" INTEGER NOT NULL DEFAULT 0,
    "correctionEvidence" TEXT,

    CONSTRAINT "WorkforceEnrollment_pkey" PRIMARY KEY ("journeyId")
);

-- CreateTable
CREATE TABLE "WorkforceServiceCase" (
    "journeyId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "transcript" TEXT NOT NULL,
    "investigation" TEXT,
    "resolvedClaimId" TEXT,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "WorkforceServiceCase_pkey" PRIMARY KEY ("journeyId")
);

-- CreateTable
CREATE TABLE "WorkforceClaim" (
    "id" TEXT NOT NULL,
    "journeyId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "outcome" TEXT NOT NULL,
    "enrollmentVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkforceClaim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkforceLedgerEntry" (
    "id" TEXT NOT NULL,
    "claimId" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,

    CONSTRAINT "WorkforceLedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkforceSlackSubscription_scope_channelId_userId_key" ON "WorkforceSlackSubscription"("scope", "channelId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkforceSlackThread_subscriptionId_itemId_key" ON "WorkforceSlackThread"("subscriptionId", "itemId");

-- CreateIndex
CREATE INDEX "WorkforceSlackDelivery_status_availableAt_idx" ON "WorkforceSlackDelivery"("status", "availableAt");

-- CreateIndex
CREATE UNIQUE INDEX "WorkforceSlackDelivery_eventId_threadId_key" ON "WorkforceSlackDelivery"("eventId", "threadId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkforceJourney_itemId_key" ON "WorkforceJourney"("itemId");

-- CreateIndex
CREATE INDEX "WorkforceJourney_scope_day_idx" ON "WorkforceJourney"("scope", "day");

-- CreateIndex
CREATE UNIQUE INDEX "WorkforceClaim_journeyId_attempt_key" ON "WorkforceClaim"("journeyId", "attempt");

-- CreateIndex
CREATE UNIQUE INDEX "WorkforceLedgerEntry_claimId_account_key" ON "WorkforceLedgerEntry"("claimId", "account");

-- AddForeignKey
ALTER TABLE "WorkforceSlackThread" ADD CONSTRAINT "WorkforceSlackThread_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "WorkforceSlackSubscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkforceSlackThread" ADD CONSTRAINT "WorkforceSlackThread_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "WorkforceItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkforceSlackDelivery" ADD CONSTRAINT "WorkforceSlackDelivery_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "WorkforceEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkforceSlackDelivery" ADD CONSTRAINT "WorkforceSlackDelivery_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "WorkforceSlackThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkforceJourney" ADD CONSTRAINT "WorkforceJourney_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "WorkforceItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkforceEnrollment" ADD CONSTRAINT "WorkforceEnrollment_journeyId_fkey" FOREIGN KEY ("journeyId") REFERENCES "WorkforceJourney"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkforceServiceCase" ADD CONSTRAINT "WorkforceServiceCase_journeyId_fkey" FOREIGN KEY ("journeyId") REFERENCES "WorkforceJourney"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkforceClaim" ADD CONSTRAINT "WorkforceClaim_journeyId_fkey" FOREIGN KEY ("journeyId") REFERENCES "WorkforceJourney"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkforceLedgerEntry" ADD CONSTRAINT "WorkforceLedgerEntry_claimId_fkey" FOREIGN KEY ("claimId") REFERENCES "WorkforceClaim"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "SlackEvent" ADD COLUMN "replyTs" TEXT, ADD COLUMN "deliveryError" TEXT, ADD COLUMN "responseLeaseUntil" TIMESTAMP(3), ADD COLUMN "responseLeaseToken" TEXT;
