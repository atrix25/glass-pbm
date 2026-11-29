CREATE TABLE "SlackEvent" (
    "eventId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "channelType" TEXT NOT NULL DEFAULT 'channel',
    "userId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "threadTs" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "replyText" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    CONSTRAINT "SlackEvent_pkey" PRIMARY KEY ("eventId")
);

CREATE INDEX "SlackEvent_channelId_threadTs_createdAt_idx"
    ON "SlackEvent"("channelId", "threadTs", "createdAt");
CREATE INDEX "SlackEvent_status_createdAt_idx"
    ON "SlackEvent"("status", "createdAt");
