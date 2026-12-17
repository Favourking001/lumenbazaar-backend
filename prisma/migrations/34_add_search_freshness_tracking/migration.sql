-- Add freshness tracking fields to SearchDocument for enforcing maximum search result staleness

ALTER TABLE "SearchDocument" ADD COLUMN "sourceRevision" TEXT;
ALTER TABLE "SearchDocument" ADD COLUMN "completionTime" TIMESTAMP(3);

-- Add index for staleness queries
CREATE INDEX "SearchDocument_completionTime_idx" ON "SearchDocument"("completionTime");
